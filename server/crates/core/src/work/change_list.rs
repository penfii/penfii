//! The Tickets that changed in a Project since a position, for a reader that polls (PFI-343, MCP `project_changes_list`).

use std::collections::{BTreeSet, HashSet};

use serde::Serialize;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::board::ticket_changes_visible_in;
use super::changes::project_changes_in;
use crate::error::CoreError;
use crate::project_role::{channels_allowed, require_project_role, workspace_project_roles};

/// One change of a Ticket the reader may see; the Ticket itself says how it is now.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedChange {
    pub change_seq: i64,
    pub ticket_id: Uuid,
    pub ticket_revision_no: i64,
    pub kind: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChangeList {
    pub items: Vec<ListedChange>,
    /// Where the next read goes on. It passes over the changes that were left out, of which nothing else is said.
    pub next_after: i64,
    pub head: i64,
    pub has_more: bool,
    /// See [`project_access_version`].
    pub project_access_version: String,
}

/// The changes after `after`, oldest first; `limit` counts the entries looked at, not the ones shown. Without `after`
/// only the position to start from. The role, the changes, who may see them and the access version are of one moment.
pub async fn project_change_list(
    pool: &PgPool,
    user_id: Uuid,
    project_id: Uuid,
    after: Option<i64>,
    limit: Option<i64>,
) -> Result<ProjectChangeList, CoreError> {
    let limit = crate::paging::require_limit(limit, 50, 200, "limit must be between 1 and 200")?;
    if after.is_some_and(|after| after < 0) {
        return Err(CoreError::validation("after is invalid"));
    }
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    // Nothing comes after the greatest number: without a position there is only the head to tell.
    let from = after.unwrap_or(i64::MAX);
    let feed = project_changes_in(&mut conn, project_id, from, limit).await?;
    let asked: Vec<(Uuid, &str)> = feed
        .changes
        .iter()
        .map(|change| (change.ticket_id, change.change_kind.as_str()))
        .collect();
    // Also the check of the Project role, so it comes before anything is said about the position.
    let visible = ticket_changes_visible_in(&mut conn, project_id, &asked, user_id).await?;
    if after.is_some_and(|after| !feed.knows(after)) {
        return Err(CoreError::conflict(
            "resync_required",
            "the changes after this position are not known here; read the Project again and follow from the newest position",
        ));
    }
    let project_access_version = project_access_version(&mut conn, project_id, user_id).await?;
    let next_after = match feed.changes.last() {
        Some(last) if feed.truncated => last.change_seq,
        _ => feed.head,
    };
    Ok(ProjectChangeList {
        next_after,
        head: feed.head,
        has_more: feed.truncated,
        project_access_version,
        items: feed
            .changes
            .into_iter()
            .zip(visible)
            .filter(|(_, visible)| *visible)
            .map(|(change, _)| ListedChange {
                change_seq: change.change_seq,
                ticket_id: change.ticket_id,
                ticket_revision_no: change.ticket_revision_no,
                kind: change.change_kind,
            })
            .collect(),
    })
}

/// An opaque value that differs when the person may see other Tickets here than before without an entry in the feed that
/// says so: they left or joined a private channel, a Ticket mirrored here went out of their sight or came back (their role
/// in its Project, its channel, a move), or a backup was restored (the floor). It is made of the ids of the channels that
/// keep this Project's Tickets from them and of the mirrored Tickets they may not see, by the rule of
/// [`ticket_changes_visible_in`]; what they may read is not in it. The caller has checked the role in this Project.
async fn project_access_version(
    conn: &mut PgConnection,
    project_id: Uuid,
    user_id: Uuid,
) -> Result<String, CoreError> {
    // Tickets in any state: the feed also tells about archived ones and those in the trash.
    // Every Ticket has a number from 1; asking for it lets PostgreSQL use the index of the Project's Tickets, which is
    // partial on that column. Without it each poll reads the Tickets of all Projects.
    let own: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT channel_id FROM penfii.tickets WHERE project_id = $1 AND project_sequence >= 0 AND channel_id IS NOT NULL ORDER BY 1",
    )
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    let mirrored: Vec<(Uuid, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT t.id, t.project_id, t.channel_id FROM penfii.ticket_mirrors m JOIN penfii.tickets t ON t.id = m.ticket_id
         WHERE m.project_id = $1",
    )
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut own = BTreeSet::from_iter(own);
    let theirs = mirrored.iter().filter_map(|(_, _, channel)| *channel);
    let channels = Vec::from_iter(
        own.iter()
            .copied()
            .chain(theirs)
            .collect::<BTreeSet<Uuid>>(),
    );
    let allowed = if channels.is_empty() {
        HashSet::new()
    } else {
        channels_allowed(conn, &channels, user_id).await?
    };
    own.retain(|id| !allowed.contains(id));
    // The Tickets themselves: a move to another place that is hidden too, or out of one, is no entry here.
    let mut hidden = BTreeSet::new();
    if !mirrored.is_empty() {
        let (workspace_id, _) = require_project_role(conn, project_id, user_id, false).await?;
        let roles = workspace_project_roles(conn, workspace_id, user_id).await?;
        for (ticket, home, channel) in mirrored {
            if !roles.contains_key(&home) || channel.is_some_and(|id| !allowed.contains(&id)) {
                hidden.insert(ticket);
            }
        }
    }
    Ok(sqlx::query_scalar(
        "SELECT md5(concat_ws(' ', change_floor, $2::uuid[], $3::uuid[])) FROM penfii.projects WHERE id = $1",
    )
    .bind(project_id)
    .bind(Vec::from_iter(own))
    .bind(Vec::from_iter(hidden))
    .fetch_one(&mut *conn)
    .await?)
}
