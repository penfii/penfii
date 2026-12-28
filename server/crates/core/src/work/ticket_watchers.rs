//! Who watches a Ticket, and an editor adding or removing them.
//!
//! This is the existing watch (`watch.rs`: one `subscriptions` row per person and Ticket, `AUTO`, `EXPLICIT` or
//! `OPT_OUT`) seen from the Ticket instead of from the person. Nothing here is a second model.
//!
//! - The list holds people who follow it and can read it now. Someone who refused (`OPT_OUT`) is never in it
//!   and nothing says that they refused.
//! - An editor may add a person who can read the Ticket. A refusal is not overwritten, and the answer for a
//!   person who refused, cannot read, or is not active is one and the same, so it tells nothing about them.
//! - An editor may remove another person's `AUTO` or `EXPLICIT` row. The row is deleted, not turned into a
//!   refusal: refusing is that person's own choice (`watch::set`).
//! - Adding someone does not tell them; being listed gives access to nothing.

use serde::Serialize;
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::CoreError;
use crate::events::{self, NewEvent};
use crate::project_role::{channel_allowed, require_project_role, require_ticket_editor};
use crate::visibility;

/// More than this many watchers are not listed (the list is for people, not for a broadcast).
const LIST_LIMIT: i64 = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watcher {
    pub user_id: Uuid,
    pub display_name: String,
    /// `AUTO` (followed after taking part) or `EXPLICIT` (chose to, or was added).
    pub mode: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketWatchers {
    pub ticket_id: Uuid,
    pub watchers: Vec<Watcher>,
    /// The caller's own mode: `AUTO`, `EXPLICIT`, `OPT_OUT` or `NONE`. It is the caller's own choice, so it is theirs to see.
    pub my_mode: String,
    /// The caller may add and remove other people.
    pub can_manage: bool,
}

struct Target {
    workspace_id: Uuid,
    project_id: Uuid,
    channel_id: Option<Uuid>,
    live: bool,
}

async fn target(conn: &mut PgConnection, ticket_id: Uuid) -> Result<Target, CoreError> {
    let row = sqlx::query("SELECT workspace_id,project_id,channel_id,(archived_at IS NULL) AS live FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL")
        .bind(ticket_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
    Ok(Target {
        workspace_id: row.try_get("workspace_id")?,
        project_id: row.try_get("project_id")?,
        channel_id: row.try_get("channel_id")?,
        live: row.try_get("live")?,
    })
}

/// The Ticket's watchers as `actor` may see them. A person who cannot read the Ticket gets `NotFound`.
pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<TicketWatchers, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let ticket = target(&mut conn, ticket_id).await?;
    let (_, role) = require_project_role(&mut conn, ticket.project_id, actor, false).await?;
    if !channel_allowed(&mut conn, ticket.channel_id, actor).await? {
        return Err(CoreError::NotFound);
    }
    let rows = sqlx::query(
        "SELECT s.user_id,u.display_name,s.mode FROM penfii.subscriptions s
         JOIN penfii.users u ON u.id=s.user_id
         WHERE s.target_kind='TICKET' AND s.target_id=$1 AND s.mode IN ('AUTO','EXPLICIT')
         ORDER BY u.display_name,s.user_id LIMIT $2",
    )
    .bind(ticket_id)
    .bind(LIST_LIMIT)
    .fetch_all(&mut *conn)
    .await?;
    let mut watchers = Vec::new();
    for row in rows {
        let user_id: Uuid = row.try_get("user_id")?;
        // Someone who can no longer read the Ticket is not shown as following it.
        if visibility::tickets(&mut conn, user_id, &[ticket_id])
            .await?
            .contains(&ticket_id)
        {
            watchers.push(Watcher {
                user_id,
                display_name: row.try_get("display_name")?,
                mode: row.try_get("mode")?,
            });
        }
    }
    let my_mode: Option<String> = sqlx::query_scalar("SELECT mode FROM penfii.subscriptions WHERE user_id=$1 AND target_kind='TICKET' AND target_id=$2")
        .bind(actor)
        .bind(ticket_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(TicketWatchers {
        ticket_id,
        watchers,
        my_mode: my_mode.unwrap_or_else(|| "NONE".into()),
        can_manage: ticket.live && crate::project_role::can_collaborate(&role),
    })
}

fn not_addable() -> CoreError {
    CoreError::conflict(
        "watcher_not_addable",
        "this person cannot be added as a watcher",
    )
}

async fn record(
    conn: &mut PgConnection,
    ticket: &Target,
    ticket_id: Uuid,
    actor: Uuid,
    user_id: Uuid,
    change: &str,
) -> Result<(), CoreError> {
    events::emit(
        conn,
        NewEvent {
            workspace_id: ticket.workspace_id,
            target_kind: "TICKET",
            target_id: ticket_id,
            target_version: None,
            kind: "ticket.watchers_changed",
            actor_user_id: Some(actor),
            command_id: Uuid::new_v4(),
            facts: json!({"ticketId": ticket_id, "userId": user_id, "change": change}),
            security_context: json!({
                "projectId": ticket.project_id.to_string(),
                "channelId": ticket.channel_id.map(|c| c.to_string()),
            }),
        },
    )
    .await?;
    Ok(())
}

/// Adds `user_id` as an explicit watcher. Adding someone who already follows is a success that changes nothing.
pub async fn add(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
    user_id: Uuid,
) -> Result<TicketWatchers, CoreError> {
    let mut tx = pool.begin().await?;
    let ticket = target(&mut tx, ticket_id).await?;
    require_ticket_editor(&mut tx, ticket.project_id, ticket.channel_id, actor).await?;
    if !ticket.live {
        return Err(CoreError::NotFound);
    }
    // The person must be someone who can read the Ticket now (this includes being an active member).
    if !visibility::tickets(&mut tx, user_id, &[ticket_id])
        .await?
        .contains(&ticket_id)
    {
        return Err(not_addable());
    }
    let existing: Option<String> = sqlx::query_scalar("SELECT mode FROM penfii.subscriptions WHERE user_id=$1 AND target_kind='TICKET' AND target_id=$2 FOR UPDATE")
        .bind(user_id)
        .bind(ticket_id)
        .fetch_optional(&mut *tx)
        .await?;
    match existing.as_deref() {
        Some("OPT_OUT") => return Err(not_addable()),
        Some(_) => {}
        None => {
            sqlx::query("INSERT INTO penfii.subscriptions(user_id,workspace_id,target_kind,target_id,mode,options,initialized_at) VALUES($1,$2,'TICKET',$3,'EXPLICIT',$4,now())")
                .bind(user_id)
                .bind(ticket.workspace_id)
                .bind(ticket_id)
                .bind(json!({"addedBy": actor}))
                .execute(&mut *tx)
                .await?;
            record(&mut tx, &ticket, ticket_id, actor, user_id, "ADDED").await?;
        }
    }
    tx.commit().await?;
    list(pool, actor, ticket_id).await
}

/// Removes another person's `AUTO` or `EXPLICIT` watch. A refusal is left as it is; nothing is said about it.
pub async fn remove(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
    user_id: Uuid,
) -> Result<TicketWatchers, CoreError> {
    let mut tx = pool.begin().await?;
    let ticket = target(&mut tx, ticket_id).await?;
    require_ticket_editor(&mut tx, ticket.project_id, ticket.channel_id, actor).await?;
    if !ticket.live {
        return Err(CoreError::NotFound);
    }
    let removed = sqlx::query("DELETE FROM penfii.subscriptions WHERE user_id=$1 AND target_kind='TICKET' AND target_id=$2 AND mode IN ('AUTO','EXPLICIT')")
        .bind(user_id)
        .bind(ticket_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if removed > 0 {
        record(&mut tx, &ticket, ticket_id, actor, user_id, "REMOVED").await?;
    }
    tx.commit().await?;
    list(pool, actor, ticket_id).await
}
