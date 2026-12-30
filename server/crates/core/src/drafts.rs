//! Drafts: the caller's unsent messages, kept on the server so they follow the person between
//! devices and can be listed in one place. A Draft belongs to one compose box (a channel, a thread
//! or a direct message). Saving over a newer version is refused so two tabs never silently
//! overwrite each other; sending (or emptying the box) ends the box's input session (`generation`), and a save that
//! belongs to an ended session, however late it arrives, does not bring the Draft back.

use penfii_contracts::{Draft, DraftItem};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::restricted::{self, Body};

const KINDS: &[&str] = &["CHANNEL_COMPOSE", "THREAD_COMPOSE", "DM_COMPOSE"];
const PREVIEW_CHARS: usize = 140;

fn text_of(payload: &Value) -> Result<&str, CoreError> {
    payload
        .as_str()
        .or_else(|| payload.get("body").and_then(Value::as_str))
        .ok_or_else(|| CoreError::Internal("draft payload is not Markdown".into()))
}

async fn validate_body(
    conn: &mut PgConnection,
    actor: Uuid,
    existing: Option<(Body, &str)>,
    body: &str,
) -> Result<String, CoreError> {
    if body.trim().is_empty() {
        return Err(CoreError::validation(
            "an empty draft is not stored; delete it instead",
        ));
    }
    if body.len() > 200_000 {
        return Err(CoreError::validation("the draft is too large"));
    }
    let body = restricted::restore(conn, actor, existing, body).await?;
    Ok(crate::mdbody::check(
        &body,
        crate::mdbody::Rules {
            max_bytes: 200_000,
            allow_blank: false,
        },
    )?
    .text)
}

/// The conversation a compose box belongs to, and the thread root for a thread box. The caller
/// must be able to read the conversation, otherwise it looks like it does not exist.
async fn context(
    conn: &mut PgConnection,
    actor_id: Uuid,
    kind: &str,
    context_id: Uuid,
) -> Result<(Uuid, Uuid, Option<Uuid>, &'static str), CoreError> {
    if !KINDS.contains(&kind) {
        return Err(CoreError::validation("unknown draft context"));
    }
    let (conversation_id, thread) = if kind == "THREAD_COMPOSE" {
        let id: Uuid = sqlx::query_scalar(
            "SELECT conversation_id FROM penfii.messages WHERE id=$1 AND thread_root_id IS NULL",
        )
        .bind(context_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
        (id, Some(context_id))
    } else {
        (context_id, None)
    };
    let access = access::load_conversation(conn, actor_id, conversation_id)
        .await?
        .filter(|a| a.can_write())
        .ok_or(CoreError::NotFound)?;
    // A channel box and a direct-message box are the same thing to the client; the conversation
    // decides which of the two names is stored.
    let canonical = match (kind, access.kind.as_str()) {
        ("THREAD_COMPOSE", _) => "THREAD_COMPOSE",
        (_, "DM") => "DM_COMPOSE",
        _ => "CHANNEL_COMPOSE",
    };
    Ok((access.workspace_id, conversation_id, thread, canonical))
}

async fn draft_from(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &sqlx::postgres::PgRow,
) -> Result<Draft, CoreError> {
    let id = row.try_get("id")?;
    let version = row.try_get("version")?;
    let stored: Value = row.try_get("payload")?;
    let body = restricted::viewer_text(
        conn,
        actor,
        Body::new("draft", id, version),
        text_of(&stored)?,
    )
    .await?;
    let payload = if let Value::Object(mut fields) = stored {
        fields.insert("schemaVersion".into(), 2.into());
        fields.insert("body".into(), body.into());
        Value::Object(fields)
    } else {
        json!({"schemaVersion": 2, "body": body})
    };
    Ok(Draft {
        id,
        context_kind: row.try_get("context_kind")?,
        context_id: row.try_get("context_id")?,
        generation: row.try_get("generation")?,
        version,
        consumed_version: row.try_get("consumed_version")?,
        state: row.try_get("state")?,
        payload,
        updated_at: row.try_get("updated_at")?,
    })
}

const COLUMNS: &str = "id,context_kind,context_id,generation,version,consumed_version,state,payload_schema_version,payload,updated_at";

/// Saves the caller's Draft of a compose box.
///
/// An input session has a `generation`: a UUID the client makes when the box goes from empty to typed, and that is
/// time-ordered (UUIDv7), so a later session sorts after an earlier one. The stored row keeps the newest generation it has
/// seen, and whether that session is still open (`ACTIVE`) or over (`SENT`: sent or discarded). That makes the order of
/// requests irrelevant:
///  - a save of a session that is over, or older than the stored one, is refused (`draft_closed`) and changes nothing: a save
///    that was still on its way when the message was sent cannot bring the text back, whether it is the first save of the
///    session (no version yet) or a later one, and whichever tab or reload it comes from;
///  - a save of the stored session is checked against `expected_version` as before (`draft_conflict`);
///  - a save of a newer session starts over from it (the person is typing here now).
///
/// A closed session is not deleted: the row stays, empty, as the memory of it (one row per box, as before).
pub async fn save_draft(
    pool: &PgPool,
    actor_id: Uuid,
    kind: &str,
    context_id: Uuid,
    generation: Uuid,
    expected_version: Option<i64>,
    body: String,
) -> Result<(Draft, bool), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace_id, _, _, kind) = context(&mut tx, actor_id, kind, context_id).await?;
    let select = format!(
        "SELECT {COLUMNS} FROM penfii.drafts WHERE user_id=$1 AND workspace_id=$2 AND context_kind=$3 AND context_id=$4 FOR UPDATE"
    );
    let mut existing = None;
    for _ in 0..2 {
        existing = sqlx::query(&select)
            .bind(actor_id)
            .bind(workspace_id)
            .bind(kind)
            .bind(context_id)
            .fetch_optional(&mut *tx)
            .await?;
        if existing.is_some() {
            break;
        }
        // Nothing to lock yet: two first saves of one box race on the unique key. The one that loses finds the other's row
        // on the second read and is judged against it.
        let clean = validate_body(&mut tx, actor_id, None, &body).await?;
        let inserted = sqlx::query(&format!(
            "INSERT INTO penfii.drafts(id,user_id,workspace_id,context_kind,context_id,generation,payload_schema_version,payload)
             VALUES($1,$2,$3,$4,$5,$6,2,to_jsonb($7::text))
             ON CONFLICT (user_id,workspace_id,context_kind,context_id) DO NOTHING RETURNING {COLUMNS}"
        ))
        .bind(Uuid::new_v4())
        .bind(actor_id)
        .bind(workspace_id)
        .bind(kind)
        .bind(context_id)
        .bind(generation)
        .bind(&clean)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(row) = inserted {
            let draft = draft_from(&mut tx, actor_id, &row).await?;
            tx.commit().await?;
            return Ok((draft, true));
        }
    }
    let row = existing
        .ok_or_else(|| CoreError::Internal("draft row neither found nor created".into()))?;
    let stored: Uuid = row.try_get("generation")?;
    let state: String = row.try_get("state")?;
    let current: i64 = row.try_get("version")?;
    let id: Uuid = row.try_get("id")?;
    if generation < stored || (generation == stored && state != "ACTIVE") {
        return Err(CoreError::conflict_extra(
            "draft_closed",
            "this input session is over; a newer one starts a new draft",
            serde_json::from_value(json!({"currentGeneration":stored})).unwrap_or_default(),
        ));
    }
    if generation == stored && expected_version.is_some_and(|v| v != current) {
        return Err(CoreError::conflict_extra(
            "draft_conflict",
            "this draft changed elsewhere",
            serde_json::from_value(json!({"currentVersion":current,"currentGeneration":stored}))
                .unwrap_or_default(),
        ));
    }
    let previous: Value = row.try_get("payload")?;
    let edit = if generation == stored && expected_version.is_some() {
        Some((Body::new("draft", id, current), text_of(&previous)?))
    } else {
        None
    };
    let clean = validate_body(&mut tx, actor_id, edit, &body).await?;
    let created = state != "ACTIVE";
    let updated = sqlx::query(&format!(
        "UPDATE penfii.drafts SET generation=$2,payload=CASE WHEN generation=$2 AND jsonb_typeof(payload)='object' AND payload ? 'body' THEN jsonb_set(payload,'{{body}}',to_jsonb($3::text)) ELSE to_jsonb($3::text) END,payload_schema_version=2,version=version+1,state='ACTIVE',updated_at=now() WHERE id=$1 RETURNING {COLUMNS}"
    ))
    .bind(id)
    .bind(generation)
    .bind(&clean)
    .fetch_one(&mut *tx)
    .await?;
    let draft = draft_from(&mut tx, actor_id, &updated).await?;
    tx.commit().await?;
    Ok((draft, created))
}

/// Ends an input session: the message was sent or the box was emptied. It works whether or not a save of the session has
/// arrived yet. Saves of this session, and of any older one, that come after it change nothing. Ending a session older than
/// the stored one does nothing (it is over already).
pub async fn close_draft(
    pool: &PgPool,
    actor_id: Uuid,
    kind: &str,
    context_id: Uuid,
    generation: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace_id, _, _, kind) = context(&mut tx, actor_id, kind, context_id).await?;
    end_session(
        &mut tx,
        actor_id,
        workspace_id,
        kind,
        context_id,
        generation,
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Ends the input session `generation` of one box (`close_draft`), inside the caller's transaction: sending a message ends
/// the session it was typed in with the same command. `kind` is the stored (canonical) name of the box.
pub(crate) async fn end_session(
    conn: &mut PgConnection,
    actor_id: Uuid,
    workspace_id: Uuid,
    kind: &str,
    context_id: Uuid,
    generation: Uuid,
) -> Result<(), CoreError> {
    sqlx::query(
        "INSERT INTO penfii.drafts(id,user_id,workspace_id,context_kind,context_id,generation,state,payload_schema_version,payload)
         VALUES($1,$2,$3,$4,$5,$6,'SENT',2,to_jsonb(''::text))
         ON CONFLICT (user_id,workspace_id,context_kind,context_id) DO UPDATE
           SET generation=EXCLUDED.generation,state='SENT',payload_schema_version=2,payload=to_jsonb(''::text),version=penfii.drafts.version+1,updated_at=now()
           WHERE penfii.drafts.generation <= EXCLUDED.generation",
    )
    .bind(Uuid::new_v4())
    .bind(actor_id)
    .bind(workspace_id)
    .bind(kind)
    .bind(context_id)
    .bind(generation)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub async fn load_draft(
    pool: &PgPool,
    actor_id: Uuid,
    kind: &str,
    context_id: Uuid,
) -> Result<Option<Draft>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (workspace_id, _, _, kind) = context(&mut tx, actor_id, kind, context_id).await?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.drafts WHERE user_id=$1 AND workspace_id=$2 AND context_kind=$3 AND context_id=$4 AND state='ACTIVE'"
    ))
    .bind(actor_id)
    .bind(workspace_id)
    .bind(kind)
    .bind(context_id)
    .fetch_optional(&mut *tx)
    .await?;
    let draft = if let Some(row) = row {
        Some(draft_from(&mut tx, actor_id, &row).await?)
    } else {
        None
    };
    tx.commit().await?;
    Ok(draft)
}

/// The caller's own unsent text of a compose box, whether or not they can still open its conversation (M53): someone
/// removed from a private channel with a message half written gets it back after a reload. Only the text, masked for
/// them as everywhere (a reference they may no longer open reads `[restricted]`); nothing of the conversation, and
/// nothing at all for a box where they have no active draft. A channel box and a direct-message box are one to the
/// client, as in [`save_draft`].
pub async fn kept_text(
    pool: &PgPool,
    actor_id: Uuid,
    kind: &str,
    context_id: Uuid,
) -> Result<Option<String>, CoreError> {
    if !KINDS.contains(&kind) {
        return Err(CoreError::validation("unknown draft context"));
    }
    let kinds: &[&str] = if kind == "THREAD_COMPOSE" {
        &["THREAD_COMPOSE"]
    } else {
        &["CHANNEL_COMPOSE", "DM_COMPOSE"]
    };
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let row = sqlx::query(
        "SELECT id, version, payload FROM penfii.drafts
         WHERE user_id=$1 AND context_kind = ANY($2) AND context_id=$3 AND state='ACTIVE'
         ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(actor_id)
    .bind(kinds)
    .bind(context_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let payload: Value = row.try_get("payload")?;
    let text = restricted::viewer_text(
        &mut tx,
        actor_id,
        Body::new("draft", row.try_get("id")?, row.try_get("version")?),
        text_of(&payload)?,
    )
    .await?;
    tx.commit().await?;
    Ok(Some(text))
}

/// Discards a Draft (from the Drafts list). Like a sent one it stays as the memory of its session, so a save that was
/// still on its way cannot bring it back.
pub async fn delete_draft(pool: &PgPool, actor_id: Uuid, draft_id: Uuid) -> Result<(), CoreError> {
    let closed = sqlx::query(
        "UPDATE penfii.drafts SET state='SENT',payload_schema_version=2,payload=to_jsonb(''::text),version=version+1,updated_at=now()
         WHERE id=$1 AND user_id=$2 AND state='ACTIVE'",
    )
    .bind(draft_id)
    .bind(actor_id)
    .execute(pool)
    .await?;
    if closed.rows_affected() == 0 {
        return Err(CoreError::NotFound);
    }
    Ok(())
}

/// The caller's Drafts in a Workspace, newest first. A Draft in a conversation the caller can no
/// longer write to is left out, and so is everything about it.
pub async fn list_drafts(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
) -> Result<Vec<DraftItem>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor_id).await?;
    let rows = sqlx::query(
        "SELECT id,context_kind,context_id,payload,version,updated_at FROM penfii.drafts
         WHERE user_id=$1 AND workspace_id=$2 AND state='ACTIVE' ORDER BY updated_at DESC, id LIMIT 200",
    )
    .bind(actor_id)
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut items = Vec::new();
    for row in rows {
        let kind: String = row.try_get("context_kind")?;
        let context_id: Uuid = row.try_get("context_id")?;
        let Ok((_, conversation_id, thread, _)) =
            context(&mut tx, actor_id, &kind, context_id).await
        else {
            continue;
        };
        let channel = sqlx::query("SELECT name,project_id FROM penfii.channels WHERE id=$1")
            .bind(conversation_id)
            .fetch_optional(&mut *tx)
            .await?;
        let id = row.try_get("id")?;
        let version = row.try_get("version")?;
        let payload: Value = row.try_get("payload")?;
        let body = restricted::viewer_text(
            &mut tx,
            actor_id,
            Body::new("draft", id, version),
            text_of(&payload)?,
        )
        .await?;
        let ids: Vec<Uuid> = crate::mdderive::derive(&body)
            .mentions
            .into_iter()
            .map(|mention| mention.user_id)
            .collect();
        let names: HashMap<Uuid, String> = if ids.is_empty() {
            HashMap::new()
        } else {
            sqlx::query_as("SELECT id, display_name FROM penfii.users WHERE id = ANY($1)")
                .bind(&ids)
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect()
        };
        let preview: String = crate::mdderive::excerpt_with_mentions(&body, usize::MAX, |id| {
            names.get(&id).map(String::as_str)
        })
        .chars()
        .take(PREVIEW_CHARS)
        .collect();
        items.push(DraftItem {
            id: row.try_get("id")?,
            context_kind: kind,
            context_id,
            conversation_id,
            thread_root_id: thread,
            title: channel
                .as_ref()
                .map(|c| c.try_get::<String, _>("name"))
                .transpose()?,
            project_id: channel
                .as_ref()
                .map(|c| c.try_get::<Option<Uuid>, _>("project_id"))
                .transpose()?
                .flatten(),
            preview,
            updated_at: row.try_get("updated_at")?,
        });
    }
    tx.commit().await?;
    Ok(items)
}
