//! Archive, unarchive, trash and restore of Projects and channels (PFI-156).
//!
//! A Project and a channel have the same two marks, independent of each other: `archived_at` (read-only, still in every
//! link, out of the default lists) and `trashed_at` (hidden from everybody but the people who may restore it). A move to
//! the trash does not touch `archived_at`, so a restore returns the Project or the channel to the state it had before
//! (live or archived). Nothing below a Project is written by any of the four commands: what a channel, a Ticket or a
//! Doc may do is worked out from the Project's state on every read, so putting the Project back leaves a channel or a
//! Ticket that was archived or trashed by itself as it was. Members, roles, Team links, favorites, later, notification
//! settings, webhooks and the switches of automation rules are not rows these commands write.
//!
//! Who may do what is not new: a Project's admin runs the Project and every channel in it; a channel's manager runs the
//! channel; a Workspace owner or admin runs a public Workspace-wide channel (the people who may change a channel's
//! settings today). A Workspace owner or admin is nothing to a Project they are not an admin of: the recovery that names
//! an admin stays the way to reach one nobody runs.
//!
//! An archived Project takes no writes. That is enforced in the database (migration 0009, `penfii.require_project_writable`
//! on the tables of a Project), which is the one check the web app, the API, MCP, Automation and webhooks all meet; a
//! channel's own state is read with the channel (`access::ConvAccess::read_only_by`). A Project in the trash is read as
//! not found by `project_role` and `penfii.in_share_scope`, so nothing inside it is readable by anyone.
//!
//! Every command answers the same way a repeated one does: a request that finds the state it asks for answers
//! `409 …_already_…`/`…_not_…` and writes no event and no audit entry; a retry with the same idempotency key returns the
//! first answer. Permanent deletion and automatic purge are not here: nothing in this module deletes a row.

use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use penfii_contracts::{
    ArchivedSpace, SpaceArchive, SpaceLifecycle, SpaceLifecycleRequest, SpaceLifecycleState,
    SpaceTrash, TrashedSpace,
};
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::events;
use crate::platform::{self, ChangeNotice, ChangeOf};
use crate::project_role;

/// The four commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Archive,
    Unarchive,
    Trash,
    Restore,
}

impl Action {
    /// The word of the route (`/commands/{word}`) and of MCP's `action`.
    pub fn parse(word: &str) -> Option<Self> {
        match word {
            "archive" => Some(Self::Archive),
            "unarchive" => Some(Self::Unarchive),
            "trash" => Some(Self::Trash),
            "restore-from-trash" | "restore" => Some(Self::Restore),
            _ => None,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Archive => "archive",
            Self::Unarchive => "unarchive",
            Self::Trash => "trash",
            Self::Restore => "restore-from-trash",
        }
    }

    /// The audit action and the event kind, for `project` or `channel`.
    fn code(self, kind: Kind) -> &'static str {
        match (kind, self) {
            (Kind::Project, Self::Archive) => "project.archived",
            (Kind::Project, Self::Unarchive) => "project.unarchived",
            (Kind::Project, Self::Trash) => "project.trashed",
            (Kind::Project, Self::Restore) => "project.restored",
            (Kind::Channel, Self::Archive) => "channel.archived",
            (Kind::Channel, Self::Unarchive) => "channel.unarchived",
            (Kind::Channel, Self::Trash) => "channel.trashed",
            (Kind::Channel, Self::Restore) => "channel.restored",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Project,
    Channel,
}

impl Kind {
    fn target(self) -> &'static str {
        match self {
            Self::Project => "PROJECT",
            Self::Channel => "CHANNEL",
        }
    }

    fn noun(self) -> &'static str {
        match self {
            Self::Project => "Project",
            Self::Channel => "channel",
        }
    }
}

/// The state a Project or channel is in, in the words `expectedState` and the audit entries use.
fn state_word(archived: bool, trashed: bool) -> &'static str {
    if trashed {
        "TRASHED"
    } else if archived {
        "ARCHIVED"
    } else {
        "ACTIVE"
    }
}

/// What the row says before a command.
pub(crate) struct Marks {
    pub(crate) workspace_id: Uuid,
    pub(crate) name: String,
    pub(crate) visibility: Option<String>,
    pub(crate) project_id: Option<Uuid>,
    pub(crate) archived_at: Option<DateTime<Utc>>,
    pub(crate) archived_by: Option<Uuid>,
    pub(crate) trashed_at: Option<DateTime<Utc>>,
    pub(crate) trashed_by: Option<Uuid>,
}

impl Marks {
    /// The marks of a row of `penfii.projects`: `workspace_id`, `name` and the four lifecycle columns.
    pub(crate) fn of_project(row: &PgRow) -> Result<Self, sqlx::Error> {
        Ok(Marks {
            workspace_id: row.try_get("workspace_id")?,
            name: row.try_get("name")?,
            visibility: None,
            project_id: None,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            trashed_at: row.try_get("trashed_at")?,
            trashed_by: row.try_get("trashed_by")?,
        })
    }

    /// The same space with the four lifecycle columns a command returned.
    fn remarked(self, row: &PgRow) -> Result<Self, sqlx::Error> {
        Ok(Marks {
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            trashed_at: row.try_get("trashed_at")?,
            trashed_by: row.try_get("trashed_by")?,
            ..self
        })
    }

    fn state(&self) -> &'static str {
        state_word(self.archived_at.is_some(), self.trashed_at.is_some())
    }

    fn lifecycle(&self, kind: Kind, id: Uuid) -> SpaceLifecycle {
        SpaceLifecycle {
            kind: kind.target().to_owned(),
            id,
            archived_at: self.archived_at,
            archived_by: self.archived_by,
            trashed_at: self.trashed_at,
            trashed_by: self.trashed_by,
        }
    }
}

/// What the state a command finds makes of it: nothing to do, a refusal, or the new marks.
fn transition(kind: Kind, action: Action, marks: &Marks) -> Result<(), CoreError> {
    let (archived, trashed) = (marks.archived_at.is_some(), marks.trashed_at.is_some());
    let project = kind == Kind::Project;
    // The codes are `project_…` and `channel_…`; a fixed table keeps them `&'static str`.
    let code = |project_code: &'static str, channel_code: &'static str| {
        if project { project_code } else { channel_code }
    };
    match action {
        Action::Archive | Action::Unarchive if trashed => Err(CoreError::conflict(
            code("project_trashed", "channel_trashed"),
            format!(
                "the {} is in the trash; restore it before archiving or unarchiving it",
                kind.noun()
            ),
        )),
        Action::Archive if archived => Err(CoreError::conflict(
            code("project_already_archived", "channel_already_archived"),
            format!("the {} is already archived", kind.noun()),
        )),
        Action::Unarchive if !archived => Err(CoreError::conflict(
            code("project_not_archived", "channel_not_archived"),
            format!("the {} is not archived", kind.noun()),
        )),
        Action::Trash if trashed => Err(CoreError::conflict(
            code("project_already_trashed", "channel_already_trashed"),
            format!("the {} is already in the trash", kind.noun()),
        )),
        Action::Restore if !trashed => Err(CoreError::conflict(
            code("project_not_trashed", "channel_not_trashed"),
            format!("the {} is not in the trash", kind.noun()),
        )),
        _ => Ok(()),
    }
}

/// How long a command asks for the exclusive lock of a Project's writes before it gives the attempt up.
const WRITES_LOCK_WAIT: Duration = Duration::from_secs(5);

/// Takes the exclusive lock of the Project's writers (`penfii.project_state_key`, taken shared by the write guard on every
/// write to the Project's content), to the end of the transaction. Writers that are under way finish first; writers
/// that start later see the new state. It asks again after a short pause instead of queuing, like the permission
/// gate of an Automation step, so a writer is never queued behind this request.
pub(crate) async fn lock_project_writes(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<(), CoreError> {
    let started = Instant::now();
    let mut pause = Duration::from_millis(2);
    loop {
        let held = crate::locks::try_project(&mut *conn, project_id).await?;
        if held {
            return Ok(());
        }
        if started.elapsed() >= WRITES_LOCK_WAIT {
            return Err(CoreError::DbUnavailable("project_writes_busy"));
        }
        tokio::time::sleep(pause).await;
        pause = (pause * 2).min(Duration::from_millis(25));
    }
}

/// The Project's marks, for someone who may run its lifecycle commands: Project admins only, and a Project in the
/// trash is known only to the people who may restore it. A Workspace owner or admin has no part in a Project they are
/// not an admin of. `lock` locks the row.
async fn authorize_project(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
    lock: bool,
) -> Result<Marks, CoreError> {
    let marks = sqlx::query(&format!(
        "SELECT workspace_id, name, archived_at, archived_by, trashed_at, trashed_by
         FROM penfii.projects WHERE id = $1{}",
        if lock { " FOR UPDATE" } else { "" }
    ))
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .map(|row| Marks::of_project(&row))
    .transpose()?
    .ok_or(CoreError::NotFound)?;
    let (_, role) = project_role::project_role_in_trash(conn, project_id, actor).await?;
    match role.as_deref() {
        Some(role) if project_role::can_manage(role) => Ok(marks),
        Some(_) if marks.trashed_at.is_none() => {
            Err(CoreError::forbidden("project admin required"))
        }
        _ => Err(CoreError::NotFound),
    }
}

/// A Project command. `idempotency_key` makes a retry return the first answer (after the permission checks, which run
/// again). The notices go to the people whose lists and open pages change; publish them after this returns.
pub async fn project_command(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
    action: Action,
    request: &SpaceLifecycleRequest,
    idempotency_key: Option<&str>,
) -> Result<(SpaceLifecycle, Vec<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    platform::permission_admin_gate(&mut tx, ChangeOf::Project(project_id), Some(actor)).await?;
    // PFI-334: the rights before the wait for the Project's writers. The Workspace's permission lock is held, so
    // someone who may not do this must not be able to make every other permission change wait behind them. They are
    // read again under the row lock. (A Project's admin can still hold the lock while the writers finish, up to
    // `WRITES_LOCK_WAIT`.)
    authorize_project(&mut tx, actor, project_id, false).await?;
    lock_project_writes(&mut tx, project_id).await?;
    let marks = authorize_project(&mut tx, actor, project_id, true).await?;
    let body =
        json!({"id": project_id, "action": action.word(), "expectedState": request.expected_state});
    if let Some(key) = idempotency_key
        && let Some(first) = platform::replay::<SpaceLifecycle>(
            &mut tx,
            marks.workspace_id,
            actor,
            key,
            "project.lifecycle",
            &body,
        )
        .await?
    {
        tx.commit().await?;
        return Ok((first, Vec::new()));
    }
    expect_state(request, &marks)?;
    transition(Kind::Project, action, &marks)?;
    let sql = match action {
        Action::Archive => {
            "UPDATE penfii.projects SET archived_at = now(), archived_by = $2 WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Unarchive => {
            "UPDATE penfii.projects SET archived_at = NULL, archived_by = NULL WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Trash => {
            "UPDATE penfii.projects SET trashed_at = now(), trashed_by = $2 WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Restore => {
            "UPDATE penfii.projects SET trashed_at = NULL, trashed_by = NULL WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
    };
    let row = sqlx::query(sql)
        .bind(project_id)
        .bind(actor)
        .fetch_one(&mut *tx)
        .await?;
    let before_state = marks.state();
    let after = marks.remarked(&row)?;
    let result = after.lifecycle(Kind::Project, project_id);
    record(
        &mut tx,
        Kind::Project,
        action,
        actor,
        project_id,
        &after,
        before_state,
    )
    .await?;
    let notices = project_notices(&mut tx, project_id, after.workspace_id, action).await?;
    if let Some(key) = idempotency_key {
        platform::finish(&mut tx, after.workspace_id, actor, key, 200, &result).await?;
    }
    tx.commit().await?;
    Ok((result, notices))
}

/// The state a person saw when they opened a confirmation, against the state now: a command run on a changed state is
/// refused with `409 state_changed`, so it never does something the person did not see.
fn expect_state(request: &SpaceLifecycleRequest, marks: &Marks) -> Result<(), CoreError> {
    match request.expected_state.as_deref() {
        None => Ok(()),
        Some(expected) if expected == marks.state() => Ok(()),
        Some("ACTIVE" | "ARCHIVED" | "TRASHED") => Err(CoreError::conflict(
            "state_changed",
            "the state changed since it was read; read it again",
        )),
        Some(_) => Err(CoreError::validation(
            "expectedState must be ACTIVE, ARCHIVED or TRASHED",
        )),
    }
}

/// The audit entry and the event of a command that changed something. The state before is given in words: the entry says
/// what the actor changed from and to, without the name of a private channel (a private channel's name is never new
/// information to the people who may read the audit log).
async fn record(
    conn: &mut PgConnection,
    kind: Kind,
    action: Action,
    actor: Uuid,
    id: Uuid,
    after: &Marks,
    before_state: &str,
) -> Result<(), CoreError> {
    let named = kind == Kind::Project || after.visibility.as_deref() != Some("PRIVATE");
    let mut data = json!({
        "from": before_state,
        "to": after.state(),
    });
    if named {
        data["name"] = json!(after.name);
    }
    if let Some(project) = after.project_id {
        data["projectId"] = json!(project);
    }
    if let Some(visibility) = &after.visibility {
        data["visibility"] = json!(visibility);
    }
    crate::audit::audit(
        conn,
        after.workspace_id,
        Some(actor),
        action.code(kind),
        kind.target(),
        id,
        data,
    )
    .await?;
    events::emit_simple(
        conn,
        after.workspace_id,
        kind.target(),
        id,
        action.code(kind),
        Some(actor),
        json!({"from": before_state, "to": after.state()}),
    )
    .await?;
    Ok(())
}

/// Who has to look again after a Project command, as the notices every other change of what a person may open already
/// uses: `Space` for the lists (every active member sees the Project in the list, with its mark), `Access` for the
/// people of the Project and its channels (their open pages and sockets check again), `Project` for an open board.
/// This is the one place a lifecycle write tells anybody; the per-user access version of PFI-137 is one more line here and
/// in [`channel_notices`].
pub(crate) async fn project_notices(
    conn: &mut PgConnection,
    project_id: Uuid,
    workspace_id: Uuid,
    action: Action,
) -> Result<Vec<ChangeNotice>, CoreError> {
    let everyone: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM penfii.workspace_members
         WHERE workspace_id = $1 AND state = 'ACTIVE' ORDER BY user_id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut notices: Vec<ChangeNotice> = everyone
        .iter()
        .map(|user_id| ChangeNotice::Space { user_id: *user_id })
        .collect();
    if matches!(action, Action::Trash | Action::Restore) {
        // The people of the Project, whether or not it is in the trash now, and the members of its channels.
        let people: Vec<Uuid> = sqlx::query_scalar(
            "SELECT wm.user_id FROM penfii.workspace_members wm
             WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE'
               AND (penfii.has_project_role($2, wm.user_id)
                    OR EXISTS (SELECT 1 FROM penfii.channel_members cm
                               JOIN penfii.channels ch ON ch.id = cm.channel_id
                               WHERE ch.project_id = $2 AND cm.user_id = wm.user_id))
             ORDER BY wm.user_id",
        )
        .bind(workspace_id)
        .bind(project_id)
        .fetch_all(&mut *conn)
        .await?;
        notices.extend(
            people
                .into_iter()
                .map(|user_id| ChangeNotice::Access { user_id }),
        );
    }
    notices.push(ChangeNotice::Project {
        project_id,
        change_seq: None,
        write_id: None,
    });
    Ok(notices)
}

/// A channel command. The rules of who may run it are those of the channel's settings (`conversation::standing`).
pub async fn channel_command(
    pool: &PgPool,
    actor: Uuid,
    channel_id: Uuid,
    action: Action,
    request: &SpaceLifecycleRequest,
    idempotency_key: Option<&str>,
) -> Result<(SpaceLifecycle, Vec<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    platform::permission_admin_gate(&mut tx, ChangeOf::Conversation(channel_id), Some(actor))
        .await?;
    // PFI-334: the rights before the row, which a long deletion may hold, and again under its lock.
    let marks = read_channel(&mut tx, channel_id, false).await?;
    channel_authority(&mut tx, actor, channel_id, &marks)
        .await?
        .check(&marks)?;
    let marks = lock_channel(&mut tx, channel_id).await?;
    let authority = channel_authority(&mut tx, actor, channel_id, &marks).await?;
    authority.check(&marks)?;
    let body =
        json!({"id": channel_id, "action": action.word(), "expectedState": request.expected_state});
    if let Some(key) = idempotency_key
        && let Some(first) = platform::replay::<SpaceLifecycle>(
            &mut tx,
            marks.workspace_id,
            actor,
            key,
            "channel.lifecycle",
            &body,
        )
        .await?
    {
        tx.commit().await?;
        return Ok((first, Vec::new()));
    }
    // A channel of a Project that is in the trash is not run on its own: restore the Project first.
    if authority.project_trashed {
        return Err(CoreError::conflict(
            "project_trashed",
            "the Project is in the trash; restore it first",
        ));
    }
    expect_state(request, &marks)?;
    transition(Kind::Channel, action, &marks)?;
    let sql = match action {
        Action::Archive => {
            "UPDATE penfii.channels SET archived_at = now(), archived_by = $2 WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Unarchive => {
            "UPDATE penfii.channels SET archived_at = NULL, archived_by = NULL WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Trash => {
            "UPDATE penfii.channels SET trashed_at = now(), trashed_by = $2 WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
        Action::Restore => {
            "UPDATE penfii.channels SET trashed_at = NULL, trashed_by = NULL WHERE id = $1
             RETURNING archived_at, archived_by, trashed_at, trashed_by"
        }
    };
    let row = sqlx::query(sql)
        .bind(channel_id)
        .bind(actor)
        .fetch_one(&mut *tx)
        .await?;
    let before_state = marks.state();
    let after = marks.remarked(&row)?;
    let result = after.lifecycle(Kind::Channel, channel_id);
    record(
        &mut tx,
        Kind::Channel,
        action,
        actor,
        channel_id,
        &after,
        before_state,
    )
    .await?;
    let notices = channel_notices(&mut tx, channel_id, &after, action).await?;
    if let Some(key) = idempotency_key {
        platform::finish(&mut tx, after.workspace_id, actor, key, 200, &result).await?;
    }
    tx.commit().await?;
    Ok((result, notices))
}

/// Locks the channel row and reads its marks; a channel that does not exist is not found.
pub(crate) async fn lock_channel(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<Marks, CoreError> {
    read_channel(conn, channel_id, true).await
}

pub(crate) async fn read_channel(
    conn: &mut PgConnection,
    channel_id: Uuid,
    lock: bool,
) -> Result<Marks, CoreError> {
    let row = sqlx::query(&format!(
        "SELECT c.workspace_id, ch.name, ch.visibility, ch.project_id,
                ch.archived_at, ch.archived_by, ch.trashed_at, ch.trashed_by
         FROM penfii.channels ch JOIN penfii.conversations c ON c.id = ch.id
         WHERE ch.id = $1{}",
        if lock { " FOR UPDATE OF ch" } else { "" }
    ))
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(Marks {
        workspace_id: row.try_get("workspace_id")?,
        name: row.try_get("name")?,
        visibility: Some(row.try_get("visibility")?),
        project_id: row.try_get("project_id")?,
        archived_at: row.try_get("archived_at")?,
        archived_by: row.try_get("archived_by")?,
        trashed_at: row.try_get("trashed_at")?,
        trashed_by: row.try_get("trashed_by")?,
    })
}

/// What the person is to a channel, for the lifecycle commands and the trash lists.
pub(crate) struct ChannelAuthority {
    /// The person runs the channel: its manager, its Project's admin, or a Workspace owner or admin for a public
    /// Workspace-wide channel.
    pub(crate) runs: bool,
    /// The person is the channel's own manager (a Project's admin or a Workspace admin is not, by that).
    pub(crate) manager: bool,
    /// The person could read the channel if it were not in the trash.
    pub(crate) could_read: bool,
    pub(crate) project_trashed: bool,
}

impl ChannelAuthority {
    /// Someone who does not run the channel and could not read it does not learn that it exists; a channel in the trash is
    /// known only to the people who run it.
    pub(crate) fn check(&self, marks: &Marks) -> Result<(), CoreError> {
        if self.runs {
            return Ok(());
        }
        if self.could_read && marks.trashed_at.is_none() {
            Err(CoreError::forbidden("channel manager required"))
        } else {
            Err(CoreError::NotFound)
        }
    }
}

pub(crate) async fn channel_authority(
    conn: &mut PgConnection,
    actor: Uuid,
    channel_id: Uuid,
    marks: &Marks,
) -> Result<ChannelAuthority, CoreError> {
    let workspace_role = access::require_member(conn, marks.workspace_id, actor).await?;
    let (manager, could_read): (bool, bool) = sqlx::query_as(&format!(
        "SELECT COALESCE({role} = 'MANAGER', false), COALESCE({access}, false)
         FROM penfii.channels ch
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = $1",
        role = access::CHANNEL_ROLE,
        access = access::CHANNEL_ACCESS,
    ))
    .bind(channel_id)
    .bind(actor)
    .fetch_optional(&mut *conn)
    .await?
    // Deleted for good since `marks` was read: the row is not locked yet.
    .ok_or(CoreError::NotFound)?;
    let (project_admin, project_trashed) = match marks.project_id {
        Some(project_id) => {
            let trashed: bool = sqlx::query_scalar(
                "SELECT trashed_at IS NOT NULL FROM penfii.projects WHERE id = $1",
            )
            .bind(project_id)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or(CoreError::NotFound)?;
            let (_, role) = project_role::project_role_in_trash(conn, project_id, actor).await?;
            (
                role.as_deref().is_some_and(project_role::can_manage),
                trashed,
            )
        }
        None => (false, false),
    };
    let workspace_admin = workspace_role == "OWNER" || workspace_role == "ADMIN";
    let global_public = marks.project_id.is_none()
        && marks.visibility.as_deref() != Some("PRIVATE")
        && workspace_admin;
    Ok(ChannelAuthority {
        runs: manager || project_admin || global_public,
        manager,
        could_read,
        project_trashed,
    })
}

/// Who looks again after a channel command: the channel's people, or for a public channel everybody who sees it listed.
pub(crate) async fn channel_notices(
    conn: &mut PgConnection,
    channel_id: Uuid,
    marks: &Marks,
    action: Action,
) -> Result<Vec<ChangeNotice>, CoreError> {
    let private = marks.visibility.as_deref() == Some("PRIVATE");
    let people: Vec<Uuid> = sqlx::query_scalar(
        "SELECT wm.user_id FROM penfii.workspace_members wm
         WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE'
           AND (EXISTS (SELECT 1 FROM penfii.channel_members cm
                        WHERE cm.channel_id = $2 AND cm.user_id = wm.user_id)
                OR ($3::uuid IS NOT NULL AND penfii.has_project_role($3, wm.user_id)
                    AND (NOT $4 OR EXISTS (SELECT 1 FROM penfii.project_user_grants g
                                           WHERE g.project_id = $3 AND g.user_id = wm.user_id
                                             AND g.role IN ('ADMIN', 'OWNER'))))
                OR (NOT $4 AND $3::uuid IS NULL))
         ORDER BY wm.user_id",
    )
    .bind(marks.workspace_id)
    .bind(channel_id)
    .bind(marks.project_id)
    .bind(private)
    .fetch_all(&mut *conn)
    .await?;
    let mut notices = Vec::with_capacity(people.len() * 2);
    for user_id in people {
        notices.push(ChangeNotice::Space { user_id });
        if matches!(action, Action::Trash | Action::Restore) {
            notices.push(ChangeNotice::Access { user_id });
        }
    }
    Ok(notices)
}

/// What a link to a Project shows: its state for a person who may open it, and the trash notice for a person who may
/// restore it. Anyone else gets "not found", like for a Project that does not exist.
pub async fn project_state(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
) -> Result<SpaceLifecycleState, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    project_state_in(&mut conn, actor, project_id).await
}

async fn project_state_in(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
) -> Result<SpaceLifecycleState, CoreError> {
    let row = sqlx::query(
        "SELECT p.name, p.ticket_prefix, p.archived_at, p.archived_by, p.trashed_at, p.trashed_by,
                (SELECT u.display_name FROM penfii.users u WHERE u.id = p.trashed_by) AS trashed_by_name
         FROM penfii.projects p WHERE p.id = $1",
    )
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    let (_, role) = project_role::project_role_in_trash(conn, project_id, actor).await?;
    let trashed_at: Option<DateTime<Utc>> = row.try_get("trashed_at")?;
    let archived_at: Option<DateTime<Utc>> = row.try_get("archived_at")?;
    let can_manage = role.as_deref().is_some_and(project_role::can_manage);
    if trashed_at.is_some() && !can_manage {
        return Err(CoreError::NotFound);
    }
    let name: String = row.try_get("name")?;
    let lifecycle = SpaceLifecycle {
        kind: "PROJECT".into(),
        id: project_id,
        archived_at,
        archived_by: row.try_get("archived_by")?,
        trashed_at,
        trashed_by: row.try_get("trashed_by")?,
    };
    let trashed = match (trashed_at, lifecycle.trashed_by) {
        (Some(at), Some(by)) => Some(TrashedSpace {
            kind: "PROJECT".into(),
            id: project_id,
            name: name.clone(),
            ticket_prefix: Some(row.try_get("ticket_prefix")?),
            visibility: None,
            project_id: None,
            project_name: None,
            trashed_at: at,
            trashed_by: by,
            trashed_by_name: row
                .try_get::<Option<String>, _>("trashed_by_name")?
                .unwrap_or_default(),
            restores_to: restores_to(archived_at.is_some()).into(),
            purge_at: None,
            purge_refusal: None,
            purge_blocked: None,
        }),
        _ => None,
    };
    Ok(SpaceLifecycleState {
        lifecycle,
        name,
        can_restore: trashed.is_some() && can_manage,
        trashed,
    })
}

fn restores_to(archived: bool) -> &'static str {
    if archived { "ARCHIVED" } else { "ACTIVE" }
}

/// The same for a channel.
pub async fn channel_state(
    pool: &PgPool,
    actor: Uuid,
    channel_id: Uuid,
) -> Result<SpaceLifecycleState, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let marks = read_channel(&mut conn, channel_id, false).await?;
    let authority = channel_authority(&mut conn, actor, channel_id, &marks).await?;
    // A channel of a Project in the trash is hidden with it. A link to it tells the people who may restore the Project that
    // the Project is in the trash (the Project's own state, which they may read anyway); anyone else gets "not found",
    // and nobody learns anything of the channel.
    if authority.project_trashed {
        let Some(project_id) = marks.project_id else {
            return Err(CoreError::NotFound);
        };
        return project_state_in(&mut conn, actor, project_id).await;
    }
    // A channel in the trash is for the people who run it; otherwise whoever may read it sees its state.
    if marks.trashed_at.is_some() || !authority.could_read {
        authority.check(&marks)?;
    }
    let lifecycle = marks.lifecycle(Kind::Channel, channel_id);
    let trashed = match (marks.trashed_at, marks.trashed_by) {
        (Some(at), Some(by)) => Some(trashed_channel(&mut conn, channel_id, &marks, at, by).await?),
        _ => None,
    };
    Ok(SpaceLifecycleState {
        lifecycle,
        name: marks.name.clone(),
        can_restore: trashed.is_some() && authority.runs && !authority.project_trashed,
        trashed,
    })
}

async fn trashed_channel(
    conn: &mut PgConnection,
    channel_id: Uuid,
    marks: &Marks,
    at: DateTime<Utc>,
    by: Uuid,
) -> Result<TrashedSpace, CoreError> {
    let (by_name, project_name): (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT (SELECT display_name FROM penfii.users WHERE id = $1),
                (SELECT name FROM penfii.projects WHERE id = $2)",
    )
    .bind(by)
    .bind(marks.project_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(TrashedSpace {
        kind: "CHANNEL".into(),
        id: channel_id,
        name: marks.name.clone(),
        ticket_prefix: None,
        visibility: marks.visibility.clone(),
        project_id: marks.project_id,
        project_name,
        trashed_at: at,
        trashed_by: by,
        trashed_by_name: by_name.unwrap_or_default(),
        restores_to: restores_to(marks.archived_at.is_some()).into(),
        purge_at: None,
        purge_refusal: None,
        purge_blocked: None,
    })
}

/// The Workspace trash: the Projects and channels the person may restore, newest first. A Project is listed to its admins; a
/// channel to the people who run it (its manager, its Project's admin, a Workspace owner or admin for a public
/// Workspace-wide channel). A channel the person cannot run is not listed, whatever its name or visibility, and a channel of
/// a Project that is itself in the trash is left out until the Project is restored.
pub async fn space_trash(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<SpaceTrash, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let workspace_role = access::require_member(&mut conn, workspace_id, actor).await?;
    let workspace_admin = workspace_role == "OWNER" || workspace_role == "ADMIN";
    // The period of the automatic clean-up while it is on; none promises no date.
    let cleanup_days: Option<i32> = sqlx::query_scalar(
        "SELECT space_cleanup_days FROM penfii.workspace_trash_settings
         WHERE workspace_id = $1 AND space_cleanup_enabled",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let purge_at = |trashed_at: DateTime<Utc>| {
        cleanup_days.map(|days| trashed_at + chrono::Duration::days(i64::from(days)))
    };
    let mut items: Vec<TrashedSpace> = Vec::new();
    let projects = sqlx::query(
        "SELECT p.id, p.name, p.ticket_prefix, p.archived_at, p.trashed_at, p.trashed_by,
                (SELECT u.display_name FROM penfii.users u WHERE u.id = p.trashed_by) AS trashed_by_name
         FROM penfii.projects p
         WHERE p.workspace_id = $1 AND p.trashed_at IS NOT NULL
         ORDER BY p.trashed_at DESC, p.id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    for row in projects {
        let id: Uuid = row.try_get("id")?;
        let (_, role) = project_role::project_role_in_trash(&mut conn, id, actor).await?;
        if !role.as_deref().is_some_and(project_role::can_manage) {
            continue;
        }
        let trashed_at: DateTime<Utc> = row.try_get("trashed_at")?;
        items.push(TrashedSpace {
            kind: "PROJECT".into(),
            id,
            name: row.try_get("name")?,
            ticket_prefix: Some(row.try_get("ticket_prefix")?),
            visibility: None,
            project_id: None,
            project_name: None,
            purge_at: purge_at(trashed_at),
            purge_refusal: (!workspace_admin).then(|| "workspace_admin_required".to_owned()),
            purge_blocked: None,
            trashed_at,
            trashed_by: row.try_get("trashed_by")?,
            trashed_by_name: row
                .try_get::<Option<String>, _>("trashed_by_name")?
                .unwrap_or_default(),
            restores_to: restores_to(
                row.try_get::<Option<DateTime<Utc>>, _>("archived_at")?
                    .is_some(),
            )
            .into(),
        });
    }
    let channels = sqlx::query(&format!(
        "SELECT ch.id, ch.name, ch.visibility, ch.project_id, ch.archived_at, ch.trashed_at, ch.trashed_by,
                (SELECT u.display_name FROM penfii.users u WHERE u.id = ch.trashed_by) AS trashed_by_name,
                (SELECT p.name FROM penfii.projects p WHERE p.id = ch.project_id) AS project_name,
                COALESCE({role} = 'MANAGER', false) AS manager
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE c.workspace_id = $1 AND ch.trashed_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)
         ORDER BY ch.trashed_at DESC, ch.id",
        role = access::CHANNEL_ROLE,
    ))
    .bind(workspace_id)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    for row in channels {
        let project_id: Option<Uuid> = row.try_get("project_id")?;
        let visibility: String = row.try_get("visibility")?;
        let manager: bool = row.try_get("manager")?;
        let project_admin = match project_id {
            Some(project_id) => {
                let (_, role) =
                    project_role::project_role_in_trash(&mut conn, project_id, actor).await?;
                role.as_deref().is_some_and(project_role::can_manage)
            }
            None => false,
        };
        let global_public = project_id.is_none() && visibility != "PRIVATE" && workspace_admin;
        if !(manager || project_admin || global_public) {
            continue;
        }
        let id: Uuid = row.try_get("id")?;
        let trashed_at: DateTime<Utc> = row.try_get("trashed_at")?;
        let blocked = crate::space_purge::channel_hold(&mut conn, id, &visibility).await?;
        items.push(TrashedSpace {
            kind: "CHANNEL".into(),
            id,
            name: row.try_get("name")?,
            ticket_prefix: None,
            visibility: Some(visibility),
            project_id,
            project_name: row.try_get("project_name")?,
            purge_at: purge_at(trashed_at),
            purge_refusal: if !manager {
                Some("channel_manager_required".to_owned())
            } else if !workspace_admin {
                Some("workspace_admin_required".to_owned())
            } else {
                None
            },
            purge_blocked: blocked.map(str::to_owned),
            trashed_at,
            trashed_by: row.try_get("trashed_by")?,
            trashed_by_name: row
                .try_get::<Option<String>, _>("trashed_by_name")?
                .unwrap_or_default(),
            restores_to: restores_to(
                row.try_get::<Option<DateTime<Utc>>, _>("archived_at")?
                    .is_some(),
            )
            .into(),
        });
    }
    items.sort_by(|a, b| b.trashed_at.cmp(&a.trashed_at).then(a.id.cmp(&b.id)));
    Ok(SpaceTrash { items })
}

/// The Workspace's archive: the archived Projects and channels (not those in the trash) that the person runs, newest first.
/// The same people see a Project or a channel here as in the trash: a Project's admins, a channel's manager, its Project's
/// admin, and a Workspace owner or admin for a public Workspace-wide channel. A channel that is archived only because its
/// Project is archived has no mark of its own and is not listed; one with its own mark is listed whatever its Project's state
/// (`projectArchived` says so), and unarchiving it is the channel's own command.
pub async fn space_archive(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<SpaceArchive, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let workspace_role = access::require_member(&mut conn, workspace_id, actor).await?;
    let workspace_admin = workspace_role == "OWNER" || workspace_role == "ADMIN";
    let mut items: Vec<ArchivedSpace> = Vec::new();
    let projects = sqlx::query(
        "SELECT p.id, p.name, p.ticket_prefix, p.archived_at, p.archived_by,
                (SELECT u.display_name FROM penfii.users u WHERE u.id = p.archived_by) AS archived_by_name,
                (SELECT count(*) FROM penfii.tickets t
                  WHERE t.project_id = p.id AND t.purged_at IS NULL AND t.trashed_at IS NULL) AS ticket_count
         FROM penfii.projects p
         WHERE p.workspace_id = $1 AND p.archived_at IS NOT NULL AND p.trashed_at IS NULL
         ORDER BY p.archived_at DESC, p.id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    for row in projects {
        let id: Uuid = row.try_get("id")?;
        let (_, role) = project_role::project_role_in_trash(&mut conn, id, actor).await?;
        if !role.as_deref().is_some_and(project_role::can_manage) {
            continue;
        }
        items.push(ArchivedSpace {
            kind: "PROJECT".into(),
            id,
            name: row.try_get("name")?,
            ticket_prefix: Some(row.try_get("ticket_prefix")?),
            visibility: None,
            project_id: None,
            project_name: None,
            project_archived: false,
            ticket_count: Some(row.try_get("ticket_count")?),
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            archived_by_name: row.try_get("archived_by_name")?,
        });
    }
    let channels = sqlx::query(&format!(
        "SELECT ch.id, ch.name, ch.visibility, ch.project_id, ch.archived_at, ch.archived_by,
                (SELECT u.display_name FROM penfii.users u WHERE u.id = ch.archived_by) AS archived_by_name,
                (SELECT p.name FROM penfii.projects p WHERE p.id = ch.project_id) AS project_name,
                EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.archived_at IS NOT NULL) AS project_archived,
                COALESCE({role} = 'MANAGER', false) AS manager
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE c.workspace_id = $1 AND ch.archived_at IS NOT NULL AND ch.trashed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)
         ORDER BY ch.archived_at DESC, ch.id",
        role = access::CHANNEL_ROLE,
    ))
    .bind(workspace_id)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    for row in channels {
        let project_id: Option<Uuid> = row.try_get("project_id")?;
        let visibility: String = row.try_get("visibility")?;
        let manager: bool = row.try_get("manager")?;
        let project_admin = match project_id {
            Some(project_id) => {
                let (_, role) =
                    project_role::project_role_in_trash(&mut conn, project_id, actor).await?;
                role.as_deref().is_some_and(project_role::can_manage)
            }
            None => false,
        };
        let global_public = project_id.is_none() && visibility != "PRIVATE" && workspace_admin;
        if !(manager || project_admin || global_public) {
            continue;
        }
        items.push(ArchivedSpace {
            kind: "CHANNEL".into(),
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            ticket_prefix: None,
            visibility: Some(visibility),
            project_id,
            project_name: row.try_get("project_name")?,
            project_archived: row.try_get("project_archived")?,
            ticket_count: None,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            archived_by_name: row.try_get("archived_by_name")?,
        });
    }
    items.sort_by(|a, b| b.archived_at.cmp(&a.archived_at).then(a.id.cmp(&b.id)));
    Ok(SpaceArchive { items })
}

/// Whether the person has anything to restore or may restore something at all: the Workspace owners and admins, and
/// whoever administers a Project or manages a channel, always see the trash menu.
pub async fn can_open_trash(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<bool, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let role = access::require_member(&mut conn, workspace_id, actor).await?;
    if role == "OWNER" || role == "ADMIN" {
        return Ok(true);
    }
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM penfii.projects p
            WHERE p.workspace_id = $1 AND p.trashed_at IS NULL AND penfii.in_share_scope(p.id, NULL, $2)
              AND EXISTS (SELECT 1 FROM penfii.project_user_grants g
                          WHERE g.project_id = p.id AND g.user_id = $2 AND g.role IN ('ADMIN', 'OWNER')))
         OR EXISTS (
            SELECT 1 FROM penfii.channel_members cm
            JOIN penfii.channels ch ON ch.id = cm.channel_id
            JOIN penfii.conversations c ON c.id = ch.id
            WHERE c.workspace_id = $1 AND cm.user_id = $2 AND cm.role = 'MANAGER')",
    )
    .bind(workspace_id)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await?)
}

/// How many people the way in names: the same for a Project's admins and for the Workspace's fallback.
const JOIN_CONTACTS: i64 = 3;

/// The contactable admins of each of these Projects, at most three each, for a person who takes part in none of them
/// (PFI-171). Contactable is what the DM allows: an `ACTIVE` member of the Workspace whose account is not disabled (the one
/// definition of an active admin, [`project_access::ACTIVE_ADMIN_SOURCES`]), other than the asking person. A person who is
/// an admin by several sources counts once. Admins granted directly come first, then those by a Team or a Group; each
/// group by display name. Only the display name and whether there is an avatar are read.
pub(crate) async fn project_admin_contacts(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    project_ids: &[Uuid],
) -> Result<std::collections::HashMap<Uuid, Vec<penfii_contracts::JoinGuideContact>>, CoreError> {
    let mut out: std::collections::HashMap<Uuid, Vec<penfii_contracts::JoinGuideContact>> =
        std::collections::HashMap::new();
    if project_ids.is_empty() {
        return Ok(out);
    }
    let rows = sqlx::query(&format!(
        "SELECT r.project_id, r.user_id, r.display_name, r.has_avatar, r.avatar_revision
         FROM (
             SELECT a.project_id, u.id AS user_id, u.display_name,
                    u.avatar_object_key IS NOT NULL AS has_avatar, u.avatar_revision,
                    row_number() OVER (PARTITION BY a.project_id
                                       ORDER BY min(CASE a.source WHEN 'DIRECT' THEN 0 ELSE 1 END),
                                                u.display_name, u.id) AS n
             FROM {} a
             JOIN penfii.users u ON u.id = a.user_id
             WHERE a.project_id = ANY($1) AND a.user_id <> $2
             GROUP BY a.project_id, u.id, u.display_name, u.avatar_object_key, u.avatar_revision
         ) r
         WHERE r.n <= $3
         ORDER BY r.project_id, r.n",
        crate::project_access::ACTIVE_ADMIN_SOURCES
    ))
    .bind(project_ids)
    .bind(actor)
    .bind(JOIN_CONTACTS)
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        out.entry(row.try_get("project_id")?).or_default().push(
            penfii_contracts::JoinGuideContact {
                user_id: row.try_get("user_id")?,
                display_name: row.try_get("display_name")?,
                role: None,
                has_avatar: row.try_get("has_avatar")?,
                avatar_revision: row.try_get("avatar_revision")?,
            },
        );
    }
    Ok(out)
}

/// The way in for a Workspace member who sees a Project exists but cannot enter it (PFI-124, PFI-171): who to ask. It
/// answers only someone who is an active member of the Workspace and has no role in the Project, for a Project that is not
/// in the trash; for anything else it is "not found", so the page of a Project that is theirs, one in the trash or one that
/// does not exist all look alike. The contacts are up to three contactable admins of the Project (display name and avatar,
/// `contactScope` `PROJECT_ADMINS`); when it has none, the Workspace owners and admins (`WORKSPACE_ADMINS`, with their role).
pub async fn join_guide(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
) -> Result<penfii_contracts::ProjectJoinGuide, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let row = sqlx::query(
        "SELECT workspace_id, name, archived_at IS NOT NULL AS archived
         FROM penfii.projects WHERE id = $1 AND trashed_at IS NULL",
    )
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    let workspace_id: Uuid = row.try_get("workspace_id")?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let (_, role) = project_role::project_role(&mut conn, project_id, actor).await?;
    if role.is_some() {
        return Err(CoreError::NotFound);
    }
    let mut contacts = project_admin_contacts(&mut conn, actor, &[project_id])
        .await?
        .remove(&project_id)
        .unwrap_or_default();
    let mut scope = "PROJECT_ADMINS";
    if contacts.is_empty() {
        scope = "WORKSPACE_ADMINS";
        let rows = sqlx::query(
            "SELECT u.id, u.display_name, wm.role, u.avatar_object_key IS NOT NULL AS has_avatar, u.avatar_revision
             FROM penfii.workspace_members wm
             JOIN penfii.users u ON u.id = wm.user_id AND u.disabled_at IS NULL
             WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE' AND wm.role IN ('OWNER', 'ADMIN') AND wm.user_id <> $2
             ORDER BY (wm.role = 'OWNER') DESC, u.display_name, u.id
             LIMIT $3",
        )
        .bind(workspace_id)
        .bind(actor)
        .bind(JOIN_CONTACTS)
        .fetch_all(&mut *conn)
        .await?;
        for contact in rows {
            contacts.push(penfii_contracts::JoinGuideContact {
                user_id: contact.try_get("id")?,
                display_name: contact.try_get("display_name")?,
                role: Some(contact.try_get("role")?),
                has_avatar: contact.try_get("has_avatar")?,
                avatar_revision: contact.try_get("avatar_revision")?,
            });
        }
    }
    Ok(penfii_contracts::ProjectJoinGuide {
        project_id,
        name: row.try_get("name")?,
        archived: row.try_get("archived")?,
        contact_scope: scope.to_owned(),
        contacts,
    })
}
