//! The Workspace's permission gate, taken by whatever changes who may read or write, and the access version.

use super::in_automation_step;

/// What a service that changes who may read or write is about, to find the Workspace whose gate it takes.
#[derive(Debug, Clone, Copy)]
pub enum ChangeOf {
    Workspace(uuid::Uuid),
    Project(uuid::Uuid),
    /// A channel or a DM (they share ids with their conversation).
    Conversation(uuid::Uuid),
    /// A Doc page.
    Doc(uuid::Uuid),
    Webhook(uuid::Uuid),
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

/// PFI-334: the lock of a command that changes roles, members, grants, Team links, visibility or sharing, or makes an
/// invitation or a webhook. Such commands of a Workspace run one at a time: each takes this **before it checks the caller's
/// rights**, so the check sees every change that could take them away. It takes the gate first (gate, then this lock, then
/// rows: the order of contract K5) and counts no access change; the triggers do when a row is written. Inside an
/// Automation step it does nothing: the step holds the gate exclusively, which already excludes every such command.
///
/// `actor` is the person asking (`None`: the operator's `admin-cli`). Their account is read again here: it was looked
/// at when the request came in, and disabling it writes no role or membership row a later check would read.
///
/// Which commands take it is listed in the test `permission_commands_queue_before_they_check`.
pub async fn permission_admin_lock(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
    actor: Option<uuid::Uuid>,
) -> Result<(), crate::CoreError> {
    let Some(workspace) = change_workspace(conn, of).await? else {
        return Ok(());
    };
    if in_automation_step() {
        return Ok(());
    }
    take_gate_shared(conn, workspace).await?;
    crate::locks::permission_change(&mut *conn, workspace).await?;
    if let Some(actor) = actor {
        let disabled: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.users WHERE id = $1 AND disabled_at IS NOT NULL)",
        )
        .bind(actor)
        .fetch_one(&mut *conn)
        .await?;
        if disabled {
            return Err(crate::CoreError::forbidden("the account is disabled"));
        }
    }
    Ok(())
}

/// [`permission_admin_lock`] for a command that also counts an access change, as [`permission_change_gate`] does.
pub async fn permission_admin_gate(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
    actor: Option<uuid::Uuid>,
) -> Result<(), crate::CoreError> {
    permission_change_gate(conn, of).await?;
    permission_admin_lock(conn, of, actor).await
}

/// [`permission_admin_gate`] for every Workspace the account `user_id` is a member of: disabling or enabling an account
/// changes what it may do in all of them. `asked_from` is the Workspace the command came through. All in id order, so two
/// such commands cannot wait for each other.
pub(crate) async fn permission_admin_gate_of_account(
    conn: &mut sqlx::PgConnection,
    user_id: uuid::Uuid,
    asked_from: uuid::Uuid,
    actor: Option<uuid::Uuid>,
) -> Result<(), crate::CoreError> {
    let workspaces: Vec<uuid::Uuid> = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.workspace_members WHERE user_id = $1 UNION SELECT $2 ORDER BY 1",
    )
    .bind(user_id)
    .bind(asked_from)
    .fetch_all(&mut *conn)
    .await?;
    for workspace in workspaces {
        permission_admin_gate(conn, ChangeOf::Workspace(workspace), actor).await?;
    }
    Ok(())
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
        crate::locks::gate_shared(&mut *conn, workspace).await?;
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
        ChangeOf::Doc(id) => ("SELECT workspace_id FROM penfii.doc_pages WHERE id=$1", id),
        ChangeOf::Webhook(id) => (
            "SELECT c.workspace_id FROM penfii.webhooks w JOIN penfii.conversations c ON c.id = w.channel_id WHERE w.id=$1",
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
    executor: impl sqlx::PgExecutor<'_>,
    user_id: uuid::Uuid,
) -> Result<String, crate::CoreError> {
    Ok(sqlx::query_scalar("SELECT penfii.user_access_version($1)")
        .bind(user_id)
        .fetch_one(executor)
        .await?)
}
