//! What a person has not read, and the latest line of their direct messages: computed here only, for the Space listing
//! and for the small read that refreshes it. The callers decide which conversations the person may see and counts.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use penfii_contracts::{ConversationCount, ConversationCounts};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{CoreError, access};

/// The most conversations one request may ask about.
pub const MAX_COUNTED_CONVERSATIONS: usize = 1000;

/// Messages of others after the read position (thread replies and deleted messages do not count; "mark unread" moves the
/// position back). Each conversation is one index range that starts at the position (`messages_unread_idx`), so what was
/// read costs nothing. A conversation with none has no entry.
pub(crate) async fn counts(
    conn: &mut PgConnection,
    user_id: Uuid,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, i64>, CoreError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT c.id, n.count
         FROM unnest($1::uuid[]) AS c(id)
         LEFT JOIN penfii.conversation_reads r ON r.conversation_id = c.id AND r.user_id = $2
         CROSS JOIN LATERAL (
             SELECT count(*)::bigint AS count
             FROM penfii.messages m
             WHERE m.conversation_id = c.id
               AND m.thread_root_id IS NULL
               AND m.deleted_at IS NULL
               AND m.author_id <> $2
               AND m.stream_seq > COALESCE(r.manual_unread_from_seq - 1, r.read_through_seq, 0)
         ) n
         WHERE n.count > 0",
    )
    .bind(ids)
    .bind(user_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// The one-line preview and time of the latest message of each direct message, as this person may see it. No entry for
/// a conversation with no message or whose latest has no text.
pub(crate) async fn previews(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    workspace_id: Uuid,
    dm_ids: &[Uuid],
) -> Result<HashMap<Uuid, (String, DateTime<Utc>)>, CoreError> {
    let mut preview = HashMap::new();
    if dm_ids.is_empty() {
        return Ok(preview);
    }
    let rows = sqlx::query_as::<_, (Uuid, Uuid, i64, String, DateTime<Utc>)>(
        "SELECT c.id, m.id, m.version, m.body_md, m.created_at
         FROM unnest($1::uuid[]) AS c(id)
         CROSS JOIN LATERAL (
             SELECT id, version, body_md, created_at
             FROM penfii.messages
             WHERE conversation_id = c.id AND thread_root_id IS NULL AND deleted_at IS NULL
             ORDER BY stream_seq DESC
             LIMIT 1
         ) m",
    )
    .bind(dm_ids)
    .fetch_all(&mut **tx)
    .await?;
    let mut latest = Vec::new();
    for (conversation_id, message_id, version, body, at) in rows {
        let body = crate::restricted::viewer_text(
            tx,
            user_id,
            crate::restricted::Body::new("message", message_id, version),
            &body,
        )
        .await?;
        latest.push((conversation_id, body, at));
    }
    // L23: the people, Tickets and Docs the previews name, looked up once for the list.
    let texts: Vec<&str> = latest.iter().map(|(_, body, _)| body.as_str()).collect();
    let labels = crate::message_view::Labels::for_bodies(tx, user_id, workspace_id, &texts).await?;
    for (conversation_id, body, at) in latest {
        let text = crate::organization::clip(&labels.excerpt(&body, usize::MAX), 80);
        if !text.is_empty() {
            preview.insert(conversation_id, (text, at));
        }
    }
    Ok(preview)
}

/// The unread counts (and, for direct messages, the latest line) of the named conversations, as the Space listing would
/// give them. A conversation the person may not read, of another Workspace or unknown is left out without saying which.
pub async fn conversation_counts(
    pool: &PgPool,
    user_id: Uuid,
    workspace_id: Uuid,
    conversation_ids: &[Uuid],
) -> Result<ConversationCounts, CoreError> {
    if conversation_ids.len() > MAX_COUNTED_CONVERSATIONS {
        return Err(CoreError::validation(format!(
            "conversationIds holds at most {MAX_COUNTED_CONVERSATIONS} ids"
        )));
    }
    let mut ids = conversation_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, user_id).await?;
    let channels: Vec<(Uuid, bool)> = sqlx::query_as(&format!(
        "SELECT ch.id, {counted} AND NOT {closed}
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = ANY($1) AND c.workspace_id = $3 AND {readable}",
        counted = access::CHANNEL_COUNTED,
        closed = access::CHANNEL_CLOSED,
        readable = access::CHANNEL_READABLE,
    ))
    .bind(&ids)
    .bind(user_id)
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let dm_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT c.id
         FROM penfii.conversations c
         JOIN penfii.dm_members me ON me.conversation_id = c.id AND me.user_id = $2
         WHERE c.id = ANY($1) AND c.workspace_id = $3 AND c.kind = 'DM'",
    )
    .bind(&ids)
    .bind(user_id)
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let counted: Vec<Uuid> = channels
        .iter()
        .filter(|(_, counted)| *counted)
        .map(|(id, _)| *id)
        .chain(dm_ids.iter().copied())
        .collect();
    let unread = counts(&mut tx, user_id, &counted).await?;
    let mut latest = previews(&mut tx, user_id, workspace_id, &dm_ids).await?;
    tx.commit().await?;
    let items = channels
        .iter()
        .map(|(id, _)| *id)
        .chain(dm_ids.iter().copied())
        .map(|id| {
            let (text, at) = latest.remove(&id).unzip();
            ConversationCount {
                conversation_id: id,
                unread_count: unread.get(&id).copied().unwrap_or(0),
                last_message_preview: text,
                last_message_at: at,
            }
        })
        .collect();
    Ok(ConversationCounts { items })
}
