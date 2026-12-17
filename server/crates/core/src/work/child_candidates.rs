//! Which existing Tickets a person may add as children of an Epic or a Task (PFI-168).
//!
//! The picker asks the server instead of filtering a list in the browser, so that the web app, the HTTP API and the
//! MCP tool apply one rule set and nothing hidden is revealed by a name or a count: every row is a Ticket the person
//! can open and edit now, and a current parent the person cannot open is not named (such a Ticket is not offered).
//!
//! A candidate is a live Ticket of the same Project that is not the parent, not already one of its children, and of
//! the kind the parent takes: a Task under an Epic, a Subtask of the same channel under a Task. Archived and trashed
//! Tickets are not offered. Adding one is an ordinary parent change (`ticket_update` with `parentId`), which checks
//! the same rules again when it is written.

use penfii_contracts::{ChildCandidate, ChildCandidateParent, ChildCandidates, SprintChange};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::tickets::load_live_ticket;
use crate::access;
use crate::error::CoreError;
use crate::project_role::require_ticket_editor;

/// Candidates a request returns at most (the picker shows this many without a query).
pub const MAX_LIMIT: i64 = 20;
const MAX_QUERY_CHARS: usize = 100;

/// `q` as a LIKE pattern that matches it literally.
fn like_escape(q: &str) -> String {
    let mut escaped = String::with_capacity(q.len());
    for c in q.chars() {
        if matches!(c, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// The Tickets `actor` may add as children of `parent_id`, found by key or title (the most recently updated first
/// when there is no query). `limit` is 1 to 20 (20 when absent); `has_more` says another one exists.
pub async fn child_candidates(
    pool: &PgPool,
    actor: Uuid,
    parent_id: Uuid,
    q: Option<&str>,
    limit: Option<i64>,
) -> Result<ChildCandidates, CoreError> {
    let q = q.map(str::trim).filter(|q| !q.is_empty());
    if q.is_some_and(|q| q.chars().count() > MAX_QUERY_CHARS) {
        return Err(CoreError::validation("q must be at most 100 characters"));
    }
    let limit = limit.unwrap_or(MAX_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(CoreError::validation("limit must be between 1 and 20"));
    }
    let mut conn = pool.acquire().await?;
    // A parent that is archived or trashed is not found: nothing can be added to it.
    let parent = load_live_ticket(&mut conn, parent_id, false).await?;
    require_ticket_editor(&mut conn, parent.project_id, parent.channel_id, actor).await?;
    let child_kind = match parent.hierarchy_kind.as_str() {
        "EPIC" => "TASK",
        "TASK" => "SUBTASK",
        _ => {
            return Err(CoreError::validation(
                "only an Epic or a Task takes children",
            ));
        }
    };
    let project_archived: bool =
        sqlx::query_scalar("SELECT archived_at IS NOT NULL FROM penfii.projects WHERE id=$1")
            .bind(parent.project_id)
            .fetch_one(&mut *conn)
            .await?;
    if project_archived {
        return Err(CoreError::project_not_writable("project_archived"));
    }
    let like = q.map(|q| format!("%{}%", like_escape(q)));
    let prefix = q.map(|q| format!("{}%", like_escape(q)));
    // The sprint a Subtask is in is its parent Task's (a Task's own, an Epic's none).
    let parent_sprint: Option<String> = sqlx::query_scalar(
        "SELECT s.name FROM penfii.sprint_assignments a JOIN penfii.sprints s ON s.id=a.sprint_id
         WHERE a.ended_at IS NULL AND a.ticket_id=$1",
    )
    .bind(parent.id)
    .fetch_optional(&mut *conn)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT t.id, t.public_key, t.title, t.hierarchy_kind, ws.name AS status_name, ws.category AS status_category,
                pt.id AS parent_id, pt.public_key AS parent_key, pt.title AS parent_title,
                (SELECT s.name FROM penfii.sprint_assignments a JOIN penfii.sprints s ON s.id=a.sprint_id
                  WHERE a.ended_at IS NULL AND a.ticket_id=t.parent_id) AS current_sprint
         FROM penfii.tickets t
         JOIN penfii.workflow_statuses ws ON ws.id = t.status_id
         LEFT JOIN penfii.tickets pt ON pt.id = t.parent_id
         WHERE t.project_id = $1
           AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
           AND t.hierarchy_kind = $4
           AND t.id <> $3
           AND t.parent_id IS DISTINCT FROM $3
           AND ($4 <> 'SUBTASK' OR t.channel_id IS NOT DISTINCT FROM $5)
           AND ($6::text IS NULL OR t.title ILIKE $6 ESCAPE '\\' OR t.public_key ILIKE $6 ESCAPE '\\')
           AND (t.channel_id IS NULL OR EXISTS (
               SELECT 1
               FROM penfii.channels ch
               JOIN penfii.conversations c ON c.id = ch.id
               JOIN penfii.workspace_members cw
                 ON cw.workspace_id = c.workspace_id AND cw.user_id = $2 AND cw.state = 'ACTIVE'
               LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
               WHERE ch.id = t.channel_id AND c.kind = 'CHANNEL' AND {readable}
           ))
           AND (pt.channel_id IS NULL OR EXISTS (
               SELECT 1
               FROM penfii.channels ch
               JOIN penfii.conversations c ON c.id = ch.id
               JOIN penfii.workspace_members cw
                 ON cw.workspace_id = c.workspace_id AND cw.user_id = $2 AND cw.state = 'ACTIVE'
               LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
               WHERE ch.id = pt.channel_id AND c.kind = 'CHANNEL' AND {readable}
           ))
         ORDER BY
           CASE WHEN $7::text IS NULL THEN 3
                WHEN upper(t.public_key) = upper($8) THEN 0
                WHEN t.public_key ILIKE $7 ESCAPE '\\' THEN 1
                WHEN t.title ILIKE $7 ESCAPE '\\' THEN 2
                ELSE 3 END,
           t.updated_at DESC, t.id
         LIMIT $9",
        readable = access::CHANNEL_READABLE,
    ))
    .bind(parent.project_id)
    .bind(actor)
    .bind(parent.id)
    .bind(child_kind)
    .bind(parent.channel_id)
    .bind(like.as_deref())
    .bind(prefix.as_deref())
    .bind(q.unwrap_or_default())
    .bind(limit + 1)
    .fetch_all(&mut *conn)
    .await?;
    let has_more = rows.len() > limit as usize;
    let mut items = Vec::with_capacity(rows.len().min(limit as usize));
    for row in rows.iter().take(limit as usize) {
        let kind: String = row.try_get("hierarchy_kind")?;
        let current_parent = match row.try_get::<Option<Uuid>, _>("parent_id")? {
            Some(id) => Some(ChildCandidateParent {
                id,
                key: row.try_get("parent_key")?,
                title: row.try_get("parent_title")?,
            }),
            None => None,
        };
        // Only a Subtask changes Sprint with its parent.
        let sprint_change = if kind == "SUBTASK" {
            let from: Option<String> = row.try_get("current_sprint")?;
            (from != parent_sprint).then(|| SprintChange {
                from,
                to: parent_sprint.clone(),
            })
        } else {
            None
        };
        items.push(ChildCandidate {
            id: row.try_get("id")?,
            key: row.try_get("public_key")?,
            title: row.try_get("title")?,
            hierarchy_kind: kind,
            status_name: row.try_get("status_name")?,
            status_category: row.try_get("status_category")?,
            current_parent,
            sprint_change,
        });
    }
    Ok(ChildCandidates { items, has_more })
}
