//! The Workspace's permission gate, taken by whatever changes who may read or write, and the access version.

use super::in_automation_step;

/// What a service that changes who may read or write is about, to find the Workspace whose gate it takes.
#[derive(Debug, Clone, Copy)]
pub enum ChangeOf {
    Workspace(uuid::Uuid),
    Project(uuid::Uuid),
    /// A channel or a DM (they share ids with their conversation).
    Conversation(uuid::Uuid),
    Team(uuid::Uuid),
    Ticket(uuid::Uuid),
    Group(uuid::Uuid),
}

/// PFI-119: the first statement of a service's transaction that changes who may read or write (a role, a membership, a
/// channel's visibility, a Ticket's Project or trash state, an archive), **before it locks any row**. The change takes the
/// Workspace's permission gate shared here, the same lock the row triggers of migration 0008 take at the first changed row.
/// Taking it first gives both sides of a race one lock order, gate then rows: an Automation step holds the gate exclusively
/// and then locks Project and Ticket rows, so a service that locked a row first and reached the gate later (through the
/// trigger) could meet that step in a deadlock, and PostgreSQL ends one of them after `deadlock_timeout`. With the gate
/// first, the change simply waits for the step's commit (or the step asks again for the gate and waits for the change).
/// The triggers stay as the safety net for writers that do not call this. A parent that does not exist takes no lock: there
/// is nothing to change. Inside a step it does nothing (the step holds the gate).
pub async fn permission_change_gate(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
) -> Result<(), crate::CoreError> {
    let workspace = change_workspace(conn, of).await?;
    let Some(workspace) = workspace else {
        return Ok(());
    };
    // Inside a step the step holds the gate; the access version is still counted (a step's change commits like any other).
    take_gate_shared(conn, workspace).await?;
    access_changed(conn, workspace).await
}

/// The lock of [`permission_change_gate`], in the same place and order, **without** counting an access change. For a command
/// that may turn out to change nothing that decides access (an edit of a channel's description): it takes the gate first,
/// as every change does, and the row triggers of migration 0009 count the change when a column that decides access is
/// written, and only then.
pub async fn permission_change_lock(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
) -> Result<(), crate::CoreError> {
    if let Some(workspace) = change_workspace(conn, of).await? {
        take_gate_shared(conn, workspace).await?;
    }
    Ok(())
}

async fn take_gate_shared(
    conn: &mut sqlx::PgConnection,
    workspace: uuid::Uuid,
) -> Result<(), crate::CoreError> {
    if !in_automation_step() {
        sqlx::query("SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key($1))")
            .bind(workspace)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// The Workspace a change of `of` happens in; `None` for a parent that does not exist.
async fn change_workspace(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
) -> Result<Option<uuid::Uuid>, crate::CoreError> {
    let (sql, id) = match of {
        ChangeOf::Workspace(id) => return Ok(Some(id)),
        ChangeOf::Project(id) => ("SELECT workspace_id FROM penfii.projects WHERE id=$1", id),
        ChangeOf::Conversation(id) => (
            "SELECT workspace_id FROM penfii.conversations WHERE id=$1",
            id,
        ),
        ChangeOf::Team(id) => ("SELECT workspace_id FROM penfii.teams WHERE id=$1", id),
        ChangeOf::Ticket(id) => ("SELECT workspace_id FROM penfii.tickets WHERE id=$1", id),
        ChangeOf::Group(id) => ("SELECT workspace_id FROM penfii.groups WHERE id=$1", id),
    };
    Ok(sqlx::query_scalar(sql)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?)
}

/// PFI-137: records, in the caller's transaction, that who may read or write in `workspace` changes with it. When the
/// transaction commits, the Workspace's access counter goes up once and the version of every member differs
/// ([`access_version`]), so a client that comes back finds that what it read about access may be out of date.
///
/// A service does not need to call this for a row the permission triggers of migrations 0008 and 0009 watch (the members,
/// roles and grants of Workspaces, Teams, groups, channels, DMs and Projects, a channel's, Team's and Project's archive,
/// a Ticket's Project, channel and trash state, a Doc's participants and visibility, an account's disabled state): they
/// call it. **Any other change that decides who may see something (a new column such as a Project's or channel's trash
/// state) must call [`permission_change_gate`], which calls this, or this directly.** A change that was rolled back marks
/// nothing, and marking twice in a transaction counts once.
pub async fn access_changed(
    conn: &mut sqlx::PgConnection,
    workspace: uuid::Uuid,
) -> Result<(), crate::CoreError> {
    sqlx::query("SELECT penfii.mark_access_changed($1)")
        .bind(workspace)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// PFI-137: what a person's client compares to learn that access changed while it was not looking: a digest of the access
/// counters of every Workspace the person is a member of. Opaque and only ever compared for equality; a version that has
/// been left is never reached again.
pub async fn access_version(
    pool: &sqlx::PgPool,
    user_id: uuid::Uuid,
) -> Result<String, crate::CoreError> {
    Ok(sqlx::query_scalar("SELECT penfii.user_access_version($1)")
        .bind(user_id)
        .fetch_one(pool)
        .await?)
}
