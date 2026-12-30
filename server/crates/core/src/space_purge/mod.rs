//! Permanent deletion of Projects and channels that are in the trash (PFI-170) and the automatic clean-up of the trash
//! (PFI-195).
//!
//! **Who.** A person may delete a Project for good only when they administer the Project *and* are an owner or admin of the
//! Workspace; a channel only when they manage the channel and are an owner or admin of the Workspace. Each role alone is
//! refused: a Workspace admin who does not administer a Project never learns that it is in the trash (the trash is for the
//! people who may restore it), and a Project admin who is not a Workspace admin sees the item, with the reason it is not
//! theirs to delete. The recent sign-in is asked by the HTTP layer (`RecentActor`) and MCP has no tool for it
//! (`mcp::web_only`); the automatic clean-up is a system job that runs because the Workspace's owners and admins turned it
//! on (`workspace_trash_settings`), and it asks nobody.
//!
//! **What goes.** Everything that belongs to the Project and to nothing else: its channels and their messages, its Tickets
//! with their comments, history and attachments, its Sprints, Milestones, labels, workflow, rules, saved views, pins and
//! the placements of other Projects' Tickets on its boards, the Docs shared with that Project alone, and every personal
//! reference to any of it (favorites, later, subscriptions, recent visits, drafts, inbox entries). **What stays:** Docs that
//! are shared beyond the Project (they lose their place under it), Tickets that were moved to another Project, the other
//! Projects' own Tickets and files (only a link to the deleted work goes), a file that something else still names, and the
//! audit log. The Project's ticket prefix is retired for good (`retired_project_prefixes`).
//!
//! **How.** One transaction: the gate of the Workspace's permissions (shared), the Project's exclusive write lock and row
//! lock together with the locks of the other Projects that lose rows with it (`lock_all`), then the checks, then the
//! deletes, then the audit entry and the events. Each of those other Projects gives up one change number (its
//! `change_floor`), so whoever follows its changes reads it again and no number is used twice. A restore, an archive or another purge of
//! the same item waits on the row lock and then finds what the winner left (a restored Project is no longer in the trash and
//! the purge is refused; a purged one is gone and the restore says so). Nothing is half deleted: a failure rolls everything
//! back and the item stays in the trash. The files' objects are removed after the commit by the storage consumer, from the
//! `storage.file_delete` events written in the same transaction. The write guard of the Project (migration 0009) lets the
//! deleting transaction through for the one Project it names (migration 0010); the others are named one after the other.
//!
//! A table that holds a foreign key into what is deleted and is not handled below makes the final `DELETE` fail, and the
//! whole purge is rolled back: it can never leave a dangling row. A test (`space_purge::every_table_below_a_project_is_handled`)
//! fails when a migration adds such a table without a decision here.

mod delete;
mod impact;
mod purge;
mod sweep;

pub use impact::impact;
pub(crate) use purge::erase_restored;
pub use purge::purge;
pub use sweep::{SpaceSweep, set_trash_settings, spawn_space_sweeper, sweep, trash_settings};

use std::collections::BTreeSet;

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::project_role;
use crate::space_lifecycle::{self, Marks};

/// Who deletes: a person, whose roles were checked, or the clean-up job under the Workspace's setting.
#[derive(Debug, Clone, Copy)]
pub enum Who {
    Person(Uuid),
    System {
        retention_days: i32,
    },
    /// An operator applies an earlier deletion again to a database restored from a backup.
    Operator,
}

impl Who {
    fn actor(self) -> Option<Uuid> {
        match self {
            Self::Person(actor) => Some(actor),
            Self::System { .. } | Self::Operator => None,
        }
    }
}

/// What the confirmation shows and the deletion checks: the roles, in the words the answers use.
#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    /// The person may not even know that the item is in the trash.
    Unknown,
    WorkspaceAdminRequired,
    ChannelManagerRequired,
}

fn refusal_error(refusal: &Refusal) -> CoreError {
    match refusal {
        Refusal::Unknown => CoreError::NotFound,
        Refusal::WorkspaceAdminRequired => CoreError::denied_extra(
            "workspace_admin_required",
            "only a Workspace owner or admin may delete it for good",
            Default::default(),
        ),
        Refusal::ChannelManagerRequired => CoreError::denied_extra(
            "channel_manager_required",
            "only the channel's manager may delete it for good",
            Default::default(),
        ),
    }
}

fn refusal_word(refusal: &Refusal) -> &'static str {
    match refusal {
        Refusal::Unknown => "not_found",
        Refusal::WorkspaceAdminRequired => "workspace_admin_required",
        Refusal::ChannelManagerRequired => "channel_manager_required",
    }
}

/// The Project's state as the purge reads it under the row lock.
struct ProjectRow {
    marks: Marks,
    ticket_prefix: String,
}

impl ProjectRow {
    /// A row with `ticket_prefix` and what [`Marks::of_project`] reads.
    fn read(row: &sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        Ok(ProjectRow {
            ticket_prefix: row.try_get("ticket_prefix")?,
            marks: Marks::of_project(row)?,
        })
    }
}

/// The Project that is deleted, locked, and the other Projects whose rows go with its Tickets, locked with it.
struct Locked {
    project: ProjectRow,
    others: Vec<Uuid>,
}

/// The other Projects that hold something of this Project's Tickets: changes in their feed, Mirrors, pins, links.
async fn other_projects(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<BTreeSet<Uuid>, CoreError> {
    let found: Vec<Uuid> = sqlx::query_scalar(
        "WITH gone AS (SELECT id FROM penfii.tickets WHERE project_id = $1)
         SELECT project_id FROM (
             SELECT c.project_id FROM penfii.project_ticket_changes c JOIN gone ON gone.id = c.ticket_id
             UNION SELECT m.project_id FROM penfii.ticket_mirrors m JOIN gone ON gone.id = m.ticket_id
             UNION SELECT p.project_id FROM penfii.project_pins p JOIN gone ON gone.id = p.ticket_id
             UNION SELECT d.project_id FROM penfii.ticket_dependencies d JOIN gone ON gone.id IN (d.predecessor_id, d.successor_id)
             UNION SELECT w.project_id FROM penfii.dependency_waiver_history w JOIN gone ON gone.id IN (w.predecessor_id, w.successor_id)
         ) held WHERE project_id <> $1",
    )
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(found.into_iter().collect())
}

/// Locks everything a deletion of the Project changes before it changes anything: the Project itself (its writers, then
/// its row) and the other Projects that lose rows with its Tickets, in the order of their ids like a move, then its
/// Tickets. A command on a Mirror holds only the Project it is placed in and then touches rows of the Ticket: locked
/// late, the two could each wait for the other. Something that was being placed while this looked is found when it looks
/// again with the Tickets held; the locks are then given back and taken again with that Project in its place.
/// `None`: the Project is gone, or somebody holds it and `skip_locked` is set.
async fn lock_all(
    conn: &mut PgConnection,
    project_id: Uuid,
    skip_locked: bool,
) -> Result<Option<Locked>, CoreError> {
    let mut others = other_projects(conn, project_id).await?;
    loop {
        // A savepoint: rolling it back gives the locks back.
        let mut attempt = sqlx::Connection::begin(&mut *conn).await?;
        let mut project = None;
        for id in others
            .iter()
            .copied()
            .chain([project_id])
            .collect::<BTreeSet<_>>()
        {
            if id == project_id {
                space_lifecycle::lock_project_writes(&mut attempt, id).await?;
                project = lock_project(&mut attempt, id, skip_locked).await?;
                if project.is_none() {
                    attempt.rollback().await?;
                    return Ok(None);
                }
            } else {
                // As `planning::lock_project`, for a Project that may be gone by now.
                crate::locks::project_shared(&mut attempt, id).await?;
                sqlx::query("SELECT id FROM penfii.projects WHERE id = $1 FOR NO KEY UPDATE")
                    .bind(id)
                    .execute(&mut *attempt)
                    .await?;
            }
        }
        // Whoever still writes a row about one of these Tickets commits first, and nobody starts.
        sqlx::query("SELECT id FROM penfii.tickets WHERE project_id = $1 ORDER BY id FOR UPDATE")
            .bind(project_id)
            .execute(&mut *attempt)
            .await?;
        let found = other_projects(&mut attempt, project_id).await?;
        if found.is_subset(&others) {
            attempt.commit().await?;
            return Ok(project.map(|project| Locked {
                project,
                others: found.into_iter().collect(),
            }));
        }
        attempt.rollback().await?;
        others.extend(found);
    }
}

async fn lock_project(
    conn: &mut PgConnection,
    project_id: Uuid,
    skip_locked: bool,
) -> Result<Option<ProjectRow>, CoreError> {
    let row = sqlx::query(&format!(
        "SELECT workspace_id, name, ticket_prefix, archived_at, archived_by, trashed_at, trashed_by
         FROM penfii.projects WHERE id = $1 FOR UPDATE{}",
        if skip_locked { " SKIP LOCKED" } else { "" }
    ))
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(ProjectRow::read(&row)?))
}

/// The roles a person needs for the Project, checked against the row. `Ok(())` when they may delete it.
async fn project_refusal(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
    workspace_id: Uuid,
) -> Result<Option<Refusal>, CoreError> {
    let workspace_role = access::require_member(conn, workspace_id, actor).await?;
    let (_, role) = project_role::project_role_in_trash(conn, project_id, actor).await?;
    if !role.as_deref().is_some_and(project_role::can_manage) {
        return Ok(Some(Refusal::Unknown));
    }
    if workspace_role != "OWNER" && workspace_role != "ADMIN" {
        return Ok(Some(Refusal::WorkspaceAdminRequired));
    }
    Ok(None)
}

async fn channel_refusal(
    conn: &mut PgConnection,
    actor: Uuid,
    channel_id: Uuid,
    marks: &Marks,
) -> Result<Option<Refusal>, CoreError> {
    let workspace_role = access::require_member(conn, marks.workspace_id, actor).await?;
    let authority = space_lifecycle::channel_authority(conn, actor, channel_id, marks).await?;
    if !authority.runs {
        return Ok(Some(Refusal::Unknown));
    }
    if !authority.manager {
        return Ok(Some(Refusal::ChannelManagerRequired));
    }
    if workspace_role != "OWNER" && workspace_role != "ADMIN" {
        return Ok(Some(Refusal::WorkspaceAdminRequired));
    }
    Ok(None)
}

/// Why a channel cannot be deleted now even by someone who may: a private channel's Tickets are readable only by the channel's
/// people, and without the channel they would be readable by the whole Project. The Project admin deals with those Tickets
/// first (purge, or move them).
async fn channel_blocker(
    conn: &mut PgConnection,
    channel_id: Uuid,
    visibility: &str,
) -> Result<Option<&'static str>, CoreError> {
    if visibility != "PRIVATE" {
        return Ok(None);
    }
    let bound: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.tickets WHERE channel_id = $1 AND purged_at IS NULL)",
    )
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(bound.then_some("has_bound_tickets"))
}

/// [`channel_blocker`] for the Workspace's trash list: the reason a private channel cannot be deleted yet, if there is one.
pub(crate) async fn channel_hold(
    conn: &mut PgConnection,
    channel_id: Uuid,
    visibility: &str,
) -> Result<Option<&'static str>, CoreError> {
    channel_blocker(conn, channel_id, visibility).await
}

fn blocker_error() -> CoreError {
    CoreError::conflict(
        "channel_has_bound_tickets",
        "Tickets made in this private channel are still in the Project; delete or move them first",
    )
}
