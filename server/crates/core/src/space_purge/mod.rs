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
//! **How.** One transaction: the gate of the Workspace's permissions (shared), the Project's exclusive write lock, the row
//! lock, then the checks, then the deletes, then the audit entry and the events. A restore, an archive or another purge of
//! the same item waits on the row lock and then finds what the winner left (a restored Project is no longer in the trash and
//! the purge is refused; a purged one is gone and the restore says so). Nothing is half deleted: a failure rolls everything
//! back and the item stays in the trash. The files' objects are removed after the commit by the storage consumer, from the
//! `storage.file_delete` events written in the same transaction. The write guard of the Project (migration 0009) lets the
//! deleting transaction through for the one Project it names (migration 0010).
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
