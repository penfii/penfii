//! What the confirmation of a permanent deletion shows.

use chrono::{DateTime, Utc};
use penfii_contracts::{SpacePurgeCounts, SpacePurgeImpact};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::{ProjectRow, Refusal, channel_blocker, channel_refusal, project_refusal, refusal_word};
use crate::error::CoreError;
use crate::space_lifecycle::{self, Kind, Marks};

/// What a permanent deletion would remove, for the person who is about to confirm it. Counts cover what the person may read;
/// what they may not is named by kind only.
pub async fn impact(
    pool: &PgPool,
    actor: Uuid,
    kind: Kind,
    id: Uuid,
    recently_authenticated: bool,
) -> Result<SpacePurgeImpact, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let window = crate::identity::reauth_window_seconds();
    match kind {
        Kind::Project => {
            let row = lock_project_read(&mut conn, id).await?;
            let Some(trashed_at) = row.marks.trashed_at else {
                return Err(CoreError::NotFound);
            };
            let refusal = project_refusal(&mut conn, actor, id, row.marks.workspace_id).await?;
            if refusal == Some(Refusal::Unknown) {
                return Err(CoreError::NotFound);
            }
            let (counts, restricted) = project_counts(&mut conn, actor, id).await?;
            Ok(SpacePurgeImpact {
                kind: "PROJECT".into(),
                id,
                name: row.marks.name,
                ticket_prefix: Some(row.ticket_prefix),
                trashed_at,
                can_purge: refusal.is_none(),
                refusal: refusal.as_ref().map(|r| refusal_word(r).to_owned()),
                counts,
                restricted,
                reauth_window_seconds: window,
                recently_authenticated,
            })
        }
        Kind::Channel => {
            let marks = space_lifecycle::read_channel(&mut conn, id, false).await?;
            let Some(trashed_at) = marks.trashed_at else {
                return Err(CoreError::NotFound);
            };
            let mut refusal = channel_refusal(&mut conn, actor, id, &marks).await?;
            if refusal == Some(Refusal::Unknown) {
                return Err(CoreError::NotFound);
            }
            if refusal.is_none()
                && let Some(code) = channel_blocker(
                    &mut conn,
                    id,
                    marks.visibility.as_deref().unwrap_or("PUBLIC"),
                )
                .await?
            {
                return Ok(channel_impact(
                    id,
                    &marks,
                    trashed_at,
                    false,
                    Some(code.to_owned()),
                    window,
                    recently_authenticated,
                    channel_counts(&mut conn, id).await?,
                ));
            }
            let counts = channel_counts(&mut conn, id).await?;
            let can = refusal.is_none();
            let word = refusal.take().map(|r| refusal_word(&r).to_owned());
            Ok(channel_impact(
                id,
                &marks,
                trashed_at,
                can,
                word,
                window,
                recently_authenticated,
                counts,
            ))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn channel_impact(
    id: Uuid,
    marks: &Marks,
    trashed_at: DateTime<Utc>,
    can_purge: bool,
    refusal: Option<String>,
    window: i64,
    recent: bool,
    counts: SpacePurgeCounts,
) -> SpacePurgeImpact {
    SpacePurgeImpact {
        kind: "CHANNEL".into(),
        id,
        name: marks.name.clone(),
        ticket_prefix: None,
        trashed_at,
        can_purge,
        refusal,
        counts,
        restricted: Vec::new(),
        reauth_window_seconds: window,
        recently_authenticated: recent,
    }
}

async fn lock_project_read(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<ProjectRow, CoreError> {
    let row = sqlx::query(
        "SELECT workspace_id, name, ticket_prefix, archived_at, archived_by, trashed_at, trashed_by
         FROM penfii.projects WHERE id = $1",
    )
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(ProjectRow::read(&row)?)
}

async fn project_counts(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
) -> Result<(SpacePurgeCounts, Vec<String>), CoreError> {
    let row = sqlx::query(
        "WITH ch AS (
             SELECT c.id, (c.visibility <> 'PRIVATE'
                           OR EXISTS (SELECT 1 FROM penfii.channel_members m WHERE m.channel_id = c.id AND m.user_id = $2)) AS readable
             FROM penfii.channels c WHERE c.project_id = $1)
         SELECT (SELECT count(*) FROM ch WHERE readable) AS channels,
                (SELECT count(*) FROM ch WHERE NOT readable) AS hidden_channels,
                (SELECT count(*) FROM penfii.tickets t WHERE t.project_id = $1
                    AND (t.channel_id IS NULL OR t.channel_id IN (SELECT id FROM ch WHERE readable))) AS tickets,
                (SELECT count(*) FROM penfii.tickets t WHERE t.project_id = $1
                    AND t.channel_id IN (SELECT id FROM ch WHERE NOT readable)) AS hidden_tickets,
                (SELECT count(*) FROM penfii.doc_pages d WHERE d.scope_project_id = $1
                    AND (d.scope_team_id IS NULL OR EXISTS (SELECT 1 FROM penfii.team_members tm WHERE tm.team_id = d.scope_team_id AND tm.user_id = $2))) AS docs,
                (SELECT count(*) FROM penfii.doc_pages d WHERE d.scope_project_id = $1
                    AND d.scope_team_id IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM penfii.team_members tm WHERE tm.team_id = d.scope_team_id AND tm.user_id = $2)) AS hidden_docs,
                (SELECT count(*) FROM penfii.messages m WHERE m.conversation_id IN (SELECT id FROM ch WHERE readable)) AS messages,
                (SELECT count(*) FROM penfii.ticket_attachments a JOIN penfii.tickets t ON t.id = a.ticket_id
                    WHERE t.project_id = $1 AND (t.channel_id IS NULL OR t.channel_id IN (SELECT id FROM ch WHERE readable)))
                + (SELECT count(*) FROM penfii.message_attachments a JOIN penfii.messages m ON m.id = a.message_id
                    WHERE m.conversation_id IN (SELECT id FROM ch WHERE readable)) AS files",
    )
    .bind(project_id)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await?;
    let mut restricted = Vec::new();
    if row.try_get::<i64, _>("hidden_channels")? > 0 {
        restricted.push("CHANNEL".to_owned());
    }
    if row.try_get::<i64, _>("hidden_tickets")? > 0 {
        restricted.push("TICKET".to_owned());
    }
    if row.try_get::<i64, _>("hidden_docs")? > 0 {
        restricted.push("DOC".to_owned());
    }
    Ok((
        SpacePurgeCounts {
            channels: row.try_get("channels")?,
            tickets: row.try_get("tickets")?,
            docs: row.try_get("docs")?,
            messages: row.try_get("messages")?,
            files: row.try_get("files")?,
        },
        restricted,
    ))
}

async fn channel_counts(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<SpacePurgeCounts, CoreError> {
    let row = sqlx::query(
        "SELECT (SELECT count(*) FROM penfii.messages WHERE conversation_id = $1) AS messages,
                (SELECT count(*) FROM penfii.message_attachments a JOIN penfii.messages m ON m.id = a.message_id
                  WHERE m.conversation_id = $1) AS files",
    )
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(SpacePurgeCounts {
        channels: 1,
        tickets: 0,
        docs: 0,
        messages: row.try_get("messages")?,
        files: row.try_get("files")?,
    })
}
