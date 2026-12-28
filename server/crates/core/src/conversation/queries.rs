//! What is read of conversations and Channels; the commands on them are in the module above.

use super::reads;
use super::recovery;
use super::{channel_from, conversation_from, load_channel, standing};
use crate::access::{self, ConvAccess};
use crate::error::CoreError;
use chrono::{DateTime, Utc};
use penfii_contracts::{ChannelMember, Conversation, ConversationChange};
use sqlx::PgPool;
use uuid::Uuid;

/// A private channel of a Project as its admin sees it in the management list: enough to find it and
/// run its people, never what was said in it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedChannel {
    pub id: Uuid,
    pub name: String,
    pub description: Option<String>,
    /// Active members of the Workspace in the channel.
    pub member_count: i64,
    /// Managers who can act (the guard of the last manager counts the same ones).
    pub manager_count: i64,
    pub allow_member_invites: bool,
    pub archived: bool,
    /// Whether the admin is in the channel themself, that is, can read it.
    pub is_member: bool,
}

/// The private channels of a Project, for the Project's admin, whether or not they can read them
/// (FEA-049). Archived ones are included and marked (their lifecycle commands are run from here, for a channel the
/// admin cannot read); one in the trash is not listed, it is in the Workspace trash.
pub async fn project_private_channels(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<ManagedChannel>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    crate::project_role::require_project_admin(&mut conn, project_id, actor_id).await?;
    let rows = sqlx::query_as::<_, (Uuid, String, Option<String>, i64, i64, bool, bool, bool)>(&format!(
        "SELECT ch.id, ch.name, ch.description,
                (SELECT count(*) FROM penfii.channel_members cm
                 JOIN penfii.workspace_members wm
                   ON wm.workspace_id = c.workspace_id AND wm.user_id = cm.user_id AND wm.state = 'ACTIVE'
                 WHERE cm.channel_id = ch.id
                   AND penfii.in_share_scope(ch.project_id, ch.team_id, cm.user_id)),
                (SELECT count(*) FROM {m} x WHERE x.channel_id = ch.id),
                ch.allow_member_invites, ch.archived_at IS NOT NULL,
                EXISTS (SELECT 1 FROM penfii.channel_members cm
                        WHERE cm.channel_id = ch.id AND cm.user_id = $2
                          AND penfii.in_share_scope(ch.project_id, ch.team_id, cm.user_id))
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         WHERE ch.project_id = $1 AND ch.visibility = 'PRIVATE' AND ch.trashed_at IS NULL
         ORDER BY ch.archived_at IS NOT NULL, ch.name, ch.id",
        m = recovery::ACTIVE_CHANNEL_MANAGERS
    ))
    .bind(project_id)
    .bind(actor_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                name,
                description,
                member_count,
                manager_count,
                allow_member_invites,
                archived,
                is_member,
            )| {
                ManagedChannel {
                    id,
                    name,
                    description,
                    member_count,
                    manager_count,
                    allow_member_invites,
                    archived,
                    is_member,
                }
            },
        )
        .collect())
}

/// The people of a channel, for anyone who can read it. Managers come first.
pub async fn list_channel_members(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
) -> Result<Vec<ChannelMember>, CoreError> {
    let mut tx = pool.begin().await?;
    let st = standing(&mut tx, actor_id, channel_id).await?;
    // The people of a channel are what its Project's admin runs, so they see the list of a private
    // channel they cannot read (names and roles, never messages).
    if !(st.can_read() || (st.project_admin && st.row.visibility == "PRIVATE")) {
        return Err(CoreError::NotFound);
    }
    let access = st.access;
    let rows = sqlx::query_as::<_, (Uuid, String, String, DateTime<Utc>)>(
        "SELECT cm.user_id, u.display_name, cm.role, cm.joined_at
         FROM penfii.channel_members cm
         JOIN penfii.channels ch ON ch.id = cm.channel_id
         JOIN penfii.users u ON u.id = cm.user_id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = $2 AND wm.user_id = cm.user_id AND wm.state = 'ACTIVE'
         WHERE cm.channel_id = $1
           AND (ch.project_id IS NULL OR penfii.in_share_scope(ch.project_id, ch.team_id, cm.user_id))
         ORDER BY (cm.role = 'MANAGER') DESC, cm.joined_at, u.display_name",
    )
    .bind(channel_id)
    .bind(access.workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(rows
        .into_iter()
        .map(|(user_id, display_name, role, joined_at)| ChannelMember {
            user_id,
            display_name,
            role,
            joined_at,
        })
        .collect())
}

pub async fn get_conversation(
    pool: &PgPool,
    user_id: Uuid,
    conversation_id: Uuid,
) -> Result<Conversation, CoreError> {
    let mut tx = pool.begin().await?;
    let access = access::require_read(&mut tx, user_id, conversation_id).await?;
    let channel = if access.kind == "CHANNEL" {
        load_channel(&mut tx, conversation_id, user_id)
            .await?
            .map(channel_from)
    } else {
        None
    };
    let member_ids = if access.kind == "DM" {
        sqlx::query_scalar(
            "SELECT user_id FROM penfii.dm_members WHERE conversation_id = $1 ORDER BY user_id",
        )
        .bind(conversation_id)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    let read = reads::ensure_conversation_read(&mut tx, conversation_id, user_id).await?;
    let conversation = conversation_from(access, channel, member_ids, read);
    tx.commit().await?;
    Ok(conversation)
}

/// Which of these conversations are ones whose unread messages the person's side list counts, as of now: a readable
/// channel they are in (or a public channel of a Project they are in) and a direct conversation of theirs, each in a
/// Workspace they are an active member of. The same rule as the Space listing ([`crate::access::CHANNEL_COUNTED`]), so
/// a socket names to the person only what is theirs, and exactly what a count of theirs can have changed for.
pub async fn counted_unread_for(
    pool: &PgPool,
    user_id: Uuid,
    ids: &[Uuid],
) -> Result<Vec<Uuid>, CoreError> {
    let sql = format!(
        "SELECT ch.id
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = ANY($1)
           AND {readable}
           AND {counted}
         UNION ALL
         SELECT c.id
         FROM penfii.dm_members me
         JOIN penfii.conversations c ON c.id = me.conversation_id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         WHERE me.conversation_id = ANY($1) AND me.user_id = $2",
        readable = crate::access::CHANNEL_READABLE,
        counted = crate::access::CHANNEL_COUNTED,
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(ids)
        .bind(user_id)
        .fetch_all(pool)
        .await?)
}

/// The Workspaces the person is an active member of: what a user socket keeps to drop the notices of any other Workspace
/// before it asks anything.
pub async fn active_workspaces(pool: &PgPool, user_id: Uuid) -> Result<Vec<Uuid>, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.workspace_members WHERE user_id = $1 AND state = 'ACTIVE'",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?)
}

pub async fn readable_head(
    pool: &PgPool,
    user_id: Uuid,
    conversation_id: Uuid,
) -> Result<ConvAccess, CoreError> {
    let mut tx = pool.begin().await?;
    let access = access::require_read(&mut tx, user_id, conversation_id).await?;
    tx.commit().await?;
    Ok(access)
}

pub async fn list_changes(
    pool: &PgPool,
    user_id: Uuid,
    conversation_id: Uuid,
    after_seq: Option<i64>,
    limit: Option<i64>,
) -> Result<Vec<ConversationChange>, CoreError> {
    let limit = crate::paging::require_limit(limit, 50, 100, "limit must be between 1 and 100")?;
    let after_seq = after_seq.unwrap_or(0);
    if after_seq < 0 {
        return Err(CoreError::validation("afterSeq is invalid"));
    }
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let readable = access::require_read(&mut tx, user_id, conversation_id).await?;
    // Changes up to the replay floor are no longer kept: a cursor below it would skip some without saying so. The
    // WebSocket answers `resync_required` for it; this list says the same (0 still means "from the oldest kept change").
    if after_seq > 0 && after_seq < readable.replay_floor_seq {
        return Err(CoreError::conflict(
            "resync_required",
            "the changes after this cursor are no longer kept; read the messages again and follow from the newest changeSeq",
        ));
    }
    let changes = sqlx::query_as::<_, ChangeRow>(
        "SELECT conversation_id, change_seq, message_id, message_version, change_kind, occurred_at
         FROM penfii.conversation_changes
         WHERE conversation_id = $1 AND change_seq > $2
         ORDER BY change_seq ASC
         LIMIT $3",
    )
    .bind(conversation_id)
    .bind(after_seq)
    .bind(limit)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(changes.into_iter().map(change_from).collect())
}

#[derive(sqlx::FromRow)]
struct ChangeRow {
    pub(super) conversation_id: Uuid,
    change_seq: i64,
    message_id: Uuid,
    message_version: Option<i64>,
    change_kind: String,
    occurred_at: DateTime<Utc>,
}

fn change_from(row: ChangeRow) -> ConversationChange {
    ConversationChange {
        conversation_id: row.conversation_id,
        change_seq: row.change_seq,
        message_id: row.message_id,
        message_version: row.message_version,
        change_kind: row.change_kind,
        occurred_at: row.occurred_at,
    }
}
