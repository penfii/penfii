//! Workspaces, membership, teams, projects, and invitations.

mod departments;
pub use departments::{
    ParentChange, create_department, create_department_keyed, delete_department, list_departments,
    place_team, update_department, update_department_with,
};

use chrono::{DateTime, Utc};
use penfii_contracts::{
    Channel, DirectMessage, PrefixCheck, PrefixStatus, Project, Space, Workspace,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::access;
use crate::conversation;
use crate::error::CoreError;
use crate::identity::{self, require_label};
use crate::teams::{TeamRow, team_from};
use crate::work::ticket_key;

#[derive(sqlx::FromRow)]
struct WorkspaceRow {
    id: Uuid,
    name: String,
    time_zone: String,
    role: String,
    created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct ProjectRow {
    id: Uuid,
    workspace_id: Uuid,
    name: String,
    ticket_prefix: String,
    estimate_unit: String,
    archived_at: Option<DateTime<Utc>>,
    archived_by: Option<Uuid>,
    created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct ChannelRow {
    id: Uuid,
    workspace_id: Uuid,
    name: String,
    description: Option<String>,
    topic: Option<String>,
    visibility: String,
    team_id: Option<Uuid>,
    project_id: Option<Uuid>,
    allow_member_invites: bool,
    archived_at: Option<DateTime<Utc>>,
    archived_by: Option<Uuid>,
    role: Option<String>,
    /// Selected by the Space listing only: its unread messages are counted.
    #[sqlx(default)]
    counted: bool,
    /// Selected by the Space listing only.
    #[sqlx(default)]
    last_change_seq: i64,
}

#[derive(sqlx::FromRow)]
struct DmRow {
    id: Uuid,
    workspace_id: Uuid,
    created_at: DateTime<Utc>,
    last_message_seq: i64,
    last_change_seq: i64,
}

pub async fn list_workspaces(pool: &PgPool, user_id: Uuid) -> Result<Vec<Workspace>, CoreError> {
    let rows = sqlx::query_as::<_, WorkspaceRow>(
        "SELECT w.id, w.name, w.time_zone, m.role, w.created_at
         FROM penfii.workspaces w
         JOIN penfii.workspace_members m ON m.workspace_id = w.id
         WHERE m.user_id = $1 AND m.state = 'ACTIVE'
         ORDER BY w.created_at, w.id",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(workspace_from).collect())
}

/// Changes the name or time zone a Workspace owner or admin set. An empty body is refused.
/// The time zone is one PostgreSQL knows, the same check a Sprint uses.
pub async fn update_workspace(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: Option<&str>,
    time_zone: Option<&str>,
    expected: Option<&penfii_contracts::ExpectedWorkspace>,
) -> Result<Workspace, CoreError> {
    if name.is_none() && time_zone.is_none() {
        return Err(CoreError::validation("nothing to update"));
    }
    let name = name.map(|value| require_label(value, "name")).transpose()?;
    let time_zone = time_zone
        .map(|value| require_label(value, "timeZone"))
        .transpose()?;
    let mut tx = pool.begin().await?;
    let role = crate::admin::require_manager(&mut tx, workspace_id, actor_id).await?;
    if let Some(zone) = &time_zone {
        let known: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=$1)")
                .bind(zone)
                .fetch_one(&mut *tx)
                .await?;
        if !known {
            return Err(CoreError::validation("unknown time zone"));
        }
    }
    let (stored_name, stored_zone) = sqlx::query_as::<_, (String, String)>(
        "SELECT name, time_zone FROM penfii.workspaces WHERE id = $1 FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .fetch_one(&mut *tx)
    .await?;
    if let Some(expected) = expected {
        CoreError::unless_read(
            expected.name.as_deref().map(|read| read.trim().to_string()),
            &stored_name,
            name.as_ref().unwrap_or(&stored_name),
        )?;
        CoreError::unless_read(
            expected
                .time_zone
                .as_deref()
                .map(|read| read.trim().to_string()),
            &stored_zone,
            time_zone.as_ref().unwrap_or(&stored_zone),
        )?;
    }
    let name = name.filter(|name| *name != stored_name);
    let time_zone = time_zone.filter(|zone| *zone != stored_zone);
    if name.is_some() || time_zone.is_some() {
        sqlx::query(
            "UPDATE penfii.workspaces SET name = COALESCE($2, name), time_zone = COALESCE($3, time_zone) WHERE id = $1",
        )
        .bind(workspace_id)
        .bind(name.as_deref())
        .bind(time_zone.as_deref())
        .execute(&mut *tx)
        .await?;
        // Which fields changed, and the time zone (a name from PostgreSQL's list); the Workspace's name is free text.
        crate::audit::audit(
            &mut tx,
            workspace_id,
            Some(actor_id),
            "workspace.updated",
            "WORKSPACE",
            workspace_id,
            json!({"nameChanged": name.is_some(), "timeZone": time_zone}),
        )
        .await?;
    }
    let row = sqlx::query_as::<_, WorkspaceRow>(
        "SELECT w.id, w.name, w.time_zone, m.role, w.created_at
         FROM penfii.workspaces w
         JOIN penfii.workspace_members m ON m.workspace_id = w.id
         WHERE w.id = $1 AND m.user_id = $2 AND m.state = 'ACTIVE'",
    )
    .bind(workspace_id)
    .bind(actor_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut workspace = workspace_from(row);
    workspace.role = role;
    Ok(workspace)
}

/// A short text a client says it read, in the form it is stored in: trimmed, empty is none. It is not
/// validated: it only has to be compared.
pub(crate) fn as_stored(read: Option<&str>) -> Option<String> {
    read.map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

async fn workspace_exists(conn: &mut sqlx::PgConnection) -> Result<bool, CoreError> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM penfii.workspaces)")
            .fetch_one(conn)
            .await?,
    )
}

/// Whether `POST /v1/workspaces` can succeed now: only while the instance has no Workspace.
pub async fn workspace_creation_open(pool: &PgPool) -> Result<bool, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    Ok(!workspace_exists(&mut conn).await?)
}

pub async fn create_workspace(
    pool: &PgPool,
    user_id: Uuid,
    name: &str,
    time_zone: &str,
) -> Result<Workspace, CoreError> {
    let name = require_label(name, "name")?;
    let time_zone = require_label(time_zone, "timeZone")?;
    let mut tx = pool.begin().await?;
    // Bootstrap only: the first Workspace of an instance. The lock makes two first creations queue,
    // so the second one sees the first and is refused.
    crate::locks::workspace_bootstrap(&mut tx).await?;
    if workspace_exists(&mut tx).await? {
        return Err(CoreError::rule(
            "workspace_creation_closed",
            "workspaces are created by an invitation-based owner, not by sign-in",
        ));
    }
    let id = identity::insert_owned_workspace(&mut tx, user_id, &name, &time_zone).await?;
    let created_at: DateTime<Utc> =
        sqlx::query_scalar("SELECT created_at FROM penfii.workspaces WHERE id = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(Workspace {
        id,
        name,
        time_zone,
        role: "OWNER".to_string(),
        created_at,
    })
}

pub async fn create_project(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    team_ids: &[Uuid],
    ticket_prefix: Option<&str>,
) -> Result<Project, CoreError> {
    create_project_keyed(
        pool,
        actor_id,
        workspace_id,
        name,
        team_ids,
        ticket_prefix,
        None,
    )
    .await
}

/// [`create_project`] with an optional idempotency key: a retry of the same request returns the Project that was
/// made instead of making another (or failing on its name), and the same key with another request is
/// `idempotency_conflict`. The receipt is written in the Project's own transaction.
pub async fn create_project_keyed(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    team_ids: &[Uuid],
    ticket_prefix: Option<&str>,
    idempotency_key: Option<&str>,
) -> Result<Project, CoreError> {
    let name = require_label(name, "name")?;
    let chosen_prefix = ticket_prefix
        .map(ticket_key::canonical_prefix)
        .transpose()?;
    let mut distinct = team_ids.to_vec();
    distinct.sort();
    distinct.dedup();
    if distinct.len() != team_ids.len() {
        return Err(CoreError::validation("teamIds must be distinct"));
    }
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    crate::admin::require_manager(&mut tx, workspace_id, actor_id).await?;
    if let Some(key) = idempotency_key
        && let Some(done) = crate::platform::replay::<Project>(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            "project.create",
            &serde_json::json!({"name": name, "teamIds": distinct, "ticketPrefix": chosen_prefix}),
        )
        .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    for team_id in &distinct {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.teams WHERE id = $1 AND workspace_id = $2 AND archived_at IS NULL)",
        )
        .bind(team_id)
        .bind(workspace_id)
        .fetch_one(&mut *tx)
        .await?;
        if !exists {
            return Err(CoreError::NotFound);
        }
    }
    let id = Uuid::new_v4();
    let prefix = match chosen_prefix {
        Some(prefix) => prefix,
        None => ticket_key::available_suggestion(&mut tx, workspace_id, &name)
            .await?
            .ok_or_else(|| {
                CoreError::validation("ticketPrefix is required for this project name")
            })?,
    };
    // The unique index on (workspace, lower(prefix)) decides races; the error is mapped below.
    let inserted = sqlx::query("INSERT INTO penfii.projects (id, workspace_id, name, ticket_prefix) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(workspace_id)
        .bind(&name)
        .bind(&prefix)
        .execute(&mut *tx)
        .await;
    if let Err(error) = inserted {
        let taken = error.as_database_error().is_some_and(|db| {
            db.is_unique_violation() && db.constraint() == Some("projects_ticket_prefix_ci_idx")
        });
        return Err(if taken {
            CoreError::conflict(
                "ticket_prefix_taken",
                "this ticket prefix is already used by another project",
            )
        } else {
            error.into()
        });
    }
    sqlx::query("INSERT INTO penfii.workflows (project_id) VALUES ($1)")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    for (status_name, category, position, initial) in [
        ("Todo", "NOT_STARTED", 0_i32, true),
        ("In Progress", "IN_PROGRESS", 1, false),
        ("Done", "DONE", 2, false),
        ("Canceled", "CANCELED", 3, false),
    ] {
        let status_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO penfii.workflow_statuses (id, project_id, name, category, position, is_initial)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(status_id)
        .bind(id)
        .bind(status_name)
        .bind(category)
        .bind(position)
        .bind(initial)
        .execute(&mut *tx)
        .await?;
        crate::work::record_status_category(&mut tx, status_id, category).await?;
    }
    for (type_name, description, color) in [
        ("FEATURE", "New capability or improvement", "#2f6fd0"),
        ("BUGFIX", "Defect to fix", "#c8452c"),
        ("ISSUE", "Question, risk, or other work item", "#7a6a1f"),
    ] {
        sqlx::query(
            "INSERT INTO penfii.ticket_types (id, project_id, name, description, color)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::new_v4())
        .bind(id)
        .bind(type_name)
        .bind(description)
        .bind(color)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO penfii.project_user_grants (project_id, user_id, role)
         VALUES ($1, $2, 'ADMIN')",
    )
    .bind(id)
    .bind(actor_id)
    .execute(&mut *tx)
    .await?;
    for team_id in &distinct {
        // Linked only: a link gives the Team's members no access until a Project admin gives the Team a role.
        sqlx::query("INSERT INTO penfii.project_teams (project_id, team_id) VALUES ($1, $2)")
            .bind(id)
            .bind(team_id)
            .execute(&mut *tx)
            .await?;
    }
    conversation::insert_channel(
        &mut tx,
        actor_id,
        workspace_id,
        &name,
        None,
        "PUBLIC",
        None,
        Some(id),
    )
    .await?;
    let created_at: DateTime<Utc> =
        sqlx::query_scalar("SELECT created_at FROM penfii.projects WHERE id = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    crate::events::emit_simple(
        &mut tx,
        workspace_id,
        "PROJECT",
        id,
        "project.created",
        Some(actor_id),
        serde_json::json!({}),
    )
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "project.created",
        "PROJECT",
        id,
        json!({"ticketPrefix": prefix, "teams": distinct.len()}),
    )
    .await?;
    let project = Project {
        id,
        workspace_id,
        name,
        ticket_prefix: prefix,
        estimate_unit: "NONE".to_string(),
        archived_at: None,
        archived_by: None,
        created_at,
        team_ids: distinct,
        participating: true,
        can_manage: true,
        can_edit: true,
        join_contacts: None,
    };
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace_id, actor_id, key, 201, &project).await?;
    }
    tx.commit().await?;
    Ok(project)
}

/// Changes the Project's estimate unit. `NONE` to a unit is always allowed. Any other change
/// (`POINTS` to `HOURS`, a unit to `NONE`) only while no Sprint is ACTIVE, because a running
/// Sprint's baseline and Report are counted in the unit it started with. Estimates already
/// written keep their own unit and are never converted. A PLANNED Sprint follows the new unit.
pub async fn update_project_estimate_unit(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    unit: &str,
) -> Result<Project, CoreError> {
    if !matches!(unit, "NONE" | "POINTS" | "HOURS") {
        return Err(CoreError::validation(
            "estimateUnit must be NONE, POINTS or HOURS",
        ));
    }
    let mut tx = pool.begin().await?;
    crate::project_role::require_project_admin(&mut tx, project_id, actor_id).await?;
    let (current, archived): (String, bool) = sqlx::query_as(
        "SELECT estimate_unit, archived_at IS NOT NULL FROM penfii.projects WHERE id=$1 FOR UPDATE",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;
    if archived {
        // An archived Project takes no change, its settings included; unarchive it first.
        return Err(CoreError::project_not_writable("project_archived"));
    }
    if current != unit {
        if current != "NONE" {
            let active: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM penfii.sprints WHERE project_id=$1 AND state='ACTIVE')",
            )
            .bind(project_id)
            .fetch_one(&mut *tx)
            .await?;
            if active {
                return Err(CoreError::conflict(
                    "estimate_unit_locked",
                    "the estimate unit cannot change while a Sprint is active",
                ));
            }
        }
        sqlx::query("UPDATE penfii.projects SET estimate_unit=$2 WHERE id=$1")
            .bind(project_id)
            .bind(unit)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE penfii.sprints SET estimate_unit=$2, version=version+1
             WHERE project_id=$1 AND deleted_at IS NULL AND state='PLANNED'",
        )
        .bind(project_id)
        .bind(unit)
        .execute(&mut *tx)
        .await?;
        let workspace: Uuid =
            sqlx::query_scalar("SELECT workspace_id FROM penfii.projects WHERE id=$1")
                .bind(project_id)
                .fetch_one(&mut *tx)
                .await?;
        crate::audit::audit(
            &mut tx,
            workspace,
            Some(actor_id),
            "project.estimate_unit_changed",
            "PROJECT",
            project_id,
            json!({"before": current, "after": unit}),
        )
        .await?;
    }
    let row = sqlx::query_as::<_, ProjectRow>(
        "SELECT id, workspace_id, name, ticket_prefix, estimate_unit, archived_at, archived_by, created_at
         FROM penfii.projects WHERE id=$1",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;
    let teams: Vec<Uuid> = sqlx::query_scalar(
        "SELECT team_id FROM penfii.project_teams WHERE project_id=$1 ORDER BY team_id",
    )
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(project_from(row, teams, true, true, true, None))
}

/// Suggests a Prefix for a Project name and says whether a typed Prefix can be used.
pub async fn prefix_check(
    pool: &PgPool,
    user_id: Uuid,
    workspace_id: Uuid,
    name: Option<&str>,
    prefix: Option<&str>,
) -> Result<PrefixCheck, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, user_id).await?;
    let suggestion = match name {
        Some(name) => ticket_key::available_suggestion(&mut tx, workspace_id, name).await?,
        None => None,
    };
    let status = match prefix.map(str::trim).filter(|value| !value.is_empty()) {
        None => None,
        Some(value) => Some(match ticket_key::canonical_prefix(value) {
            Err(_) => PrefixStatus {
                value: value.to_ascii_uppercase(),
                valid: false,
                available: false,
            },
            Ok(canonical) => {
                let taken = ticket_key::prefix_taken(&mut tx, workspace_id, &canonical).await?;
                PrefixStatus {
                    value: canonical,
                    valid: true,
                    available: !taken,
                }
            }
        }),
    };
    tx.commit().await?;
    Ok(PrefixCheck {
        suggestion,
        prefix: status,
    })
}

/// The Project's own settings, as the MCP `project_get` shows them beside its workflow, labels and types.
pub struct ProjectHead {
    pub workspace_id: Uuid,
    pub name: String,
    pub ticket_prefix: String,
    pub estimate_unit: String,
    pub archived_at: Option<DateTime<Utc>>,
}

/// The row and the right to see it in one snapshot.
pub async fn project_head(
    pool: &PgPool,
    user_id: Uuid,
    project_id: Uuid,
) -> Result<ProjectHead, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    crate::project_role::require_project_role(&mut tx, project_id, user_id, false).await?;
    let (workspace_id, name, ticket_prefix, estimate_unit, archived_at) = sqlx::query_as(
        "SELECT workspace_id, name, ticket_prefix, estimate_unit, archived_at
         FROM penfii.projects WHERE id = $1",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ProjectHead {
        workspace_id,
        name,
        ticket_prefix,
        estimate_unit,
        archived_at,
    })
}

pub async fn space(pool: &PgPool, user_id: Uuid, workspace_id: Uuid) -> Result<Space, CoreError> {
    let (space, _) = space_with_positions(pool, user_id, workspace_id).await?;
    Ok(space)
}

/// [`space`] and the newest change number of each channel in it, which a client that polls compares with the one it kept.
pub async fn space_with_positions(
    pool: &PgPool,
    user_id: Uuid,
    workspace_id: Uuid,
) -> Result<(Space, std::collections::HashMap<Uuid, i64>), CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, user_id).await?;
    let teams = sqlx::query_as::<_, TeamRow>(
        "SELECT id, workspace_id, name, archived_at, description, department_id
         FROM penfii.teams
         WHERE workspace_id = $1
         ORDER BY name, id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let projects = sqlx::query_as::<_, ProjectRow>(
        "SELECT id, workspace_id, name, ticket_prefix, estimate_unit, archived_at, archived_by, created_at
         FROM penfii.projects
         WHERE workspace_id = $1 AND trashed_at IS NULL
         ORDER BY name, id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let roles =
        crate::project_role::workspace_project_roles(&mut tx, workspace_id, user_id).await?;
    // Who to ask about a Project the person does not take part in (PFI-171): one query for all of them, so a row of the
    // list shows its admins without a request of its own. A Project with none contactable has no entry.
    let outside: Vec<Uuid> = projects
        .iter()
        .map(|row| row.id)
        .filter(|id| !roles.contains_key(id))
        .collect();
    let mut join_contacts =
        crate::space_lifecycle::project_admin_contacts(&mut tx, user_id, &outside).await?;
    let links = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT pt.project_id, pt.team_id
         FROM penfii.project_teams pt
         JOIN penfii.projects p ON p.id = pt.project_id
         WHERE p.workspace_id = $1 AND p.trashed_at IS NULL
         ORDER BY pt.team_id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let channels = sqlx::query_as::<_, ChannelRow>(&format!(
        "SELECT ch.id, c.workspace_id, ch.name, ch.description, ch.topic, ch.visibility,
                ch.team_id, ch.project_id, ch.allow_member_invites, ch.archived_at, ch.archived_by,
                c.last_change_seq, {} AS role, ({} AND NOT {}) AS counted
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm
            ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE c.workspace_id = $1 AND {}
         ORDER BY ch.name, ch.id",
        crate::access::CHANNEL_ROLE,
        crate::access::CHANNEL_COUNTED,
        crate::access::CHANNEL_CLOSED,
        crate::access::CHANNEL_READABLE
    ))
    .bind(workspace_id)
    .bind(user_id)
    .fetch_all(&mut *tx)
    .await?;
    let dms = sqlx::query_as::<_, DmRow>(
        "SELECT c.id, c.workspace_id, c.created_at, c.last_message_seq, c.last_change_seq
         FROM penfii.conversations c
         JOIN penfii.dm_members me ON me.conversation_id = c.id AND me.user_id = $2
         WHERE c.workspace_id = $1 AND c.kind = 'DM'
         ORDER BY c.created_at, c.id",
    )
    .bind(workspace_id)
    .bind(user_id)
    .fetch_all(&mut *tx)
    .await?;
    let dm_ids: Vec<Uuid> = dms.iter().map(|dm| dm.id).collect();
    let members = if dm_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as::<_, (Uuid, Uuid)>(
            "SELECT conversation_id, user_id
             FROM penfii.dm_members
             WHERE conversation_id = ANY($1)
             ORDER BY user_id",
        )
        .bind(&dm_ids)
        .fetch_all(&mut *tx)
        .await?
    };
    let counted_ids: Vec<Uuid> = channels
        .iter()
        .filter(|channel| channel.counted)
        .map(|channel| channel.id)
        .chain(dm_ids.iter().copied())
        .collect();
    let unread = crate::conversation::unread::counts(&mut tx, user_id, &counted_ids).await?;
    let preview =
        crate::conversation::unread::previews(&mut tx, user_id, workspace_id, &dm_ids).await?;
    let mut peers = dm_peers(&mut tx, user_id, &dm_ids).await?;
    tx.commit().await?;

    let mut team_ids_by_project = std::collections::HashMap::<Uuid, Vec<Uuid>>::new();
    for (project_id, team_id) in links {
        team_ids_by_project
            .entry(project_id)
            .or_default()
            .push(team_id);
    }

    let positions = channels
        .iter()
        .map(|channel| (channel.id, channel.last_change_seq))
        .collect();
    let space = Space {
        teams: teams.into_iter().map(team_from).collect(),
        projects: projects
            .into_iter()
            .map(|row| {
                let team_ids = team_ids_by_project.remove(&row.id).unwrap_or_default();
                let role = roles.get(&row.id).copied();
                let taking_part = role.is_some();
                let can_manage = role.is_some_and(crate::project_role::can_manage);
                let can_edit = role.is_some_and(crate::project_role::can_collaborate)
                    && row.archived_at.is_none();
                let contacts = join_contacts.remove(&row.id).map(|contacts| {
                    penfii_contracts::ProjectJoinContacts {
                        contact_scope: "PROJECT_ADMINS".to_owned(),
                        contacts,
                    }
                });
                project_from(row, team_ids, taking_part, can_manage, can_edit, contacts)
            })
            .collect(),
        channels: channels
            .into_iter()
            .map(|row| {
                let mut channel = channel_from(row);
                channel.unread_count = unread.get(&channel.id).copied().unwrap_or(0);
                channel
            })
            .collect(),
        dms: {
            let mut listed: Vec<DirectMessage> = dms
                .into_iter()
                .map(|row| {
                    let user_ids = members
                        .iter()
                        .filter(|(conversation_id, _)| *conversation_id == row.id)
                        .map(|(_, user_id)| *user_id)
                        .collect();
                    let preview = preview.get(&row.id);
                    DirectMessage {
                        id: row.id,
                        workspace_id: row.workspace_id,
                        user_ids,
                        created_at: row.created_at,
                        last_message_seq: row.last_message_seq,
                        last_change_seq: row.last_change_seq,
                        peers: peers.remove(&row.id).unwrap_or_default(),
                        last_message_preview: preview.map(|(text, _)| text.clone()),
                        last_message_at: preview.map(|(_, at)| *at),
                        unread_count: unread.get(&row.id).copied().unwrap_or(0),
                    }
                })
                .collect();
            listed.sort_by(|left, right| {
                right
                    .last_message_at
                    .cmp(&left.last_message_at)
                    .then(right.created_at.cmp(&left.created_at))
            });
            listed
        },
    };
    Ok((space, positions))
}

async fn dm_peers(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    dm_ids: &[Uuid],
) -> Result<std::collections::HashMap<Uuid, Vec<penfii_contracts::ConversationPeer>>, CoreError> {
    let mut peers = std::collections::HashMap::new();
    if dm_ids.is_empty() {
        return Ok(peers);
    }
    let rows = sqlx::query_as::<_, (Uuid, Uuid, String, Option<String>)>(
        "SELECT m.conversation_id, u.id, u.display_name, u.username
         FROM penfii.dm_members m
         JOIN penfii.users u ON u.id = m.user_id
         WHERE m.conversation_id = ANY($1) AND u.id <> $2
         ORDER BY u.display_name, u.id",
    )
    .bind(dm_ids)
    .bind(user_id)
    .fetch_all(&mut **tx)
    .await?;
    for (conversation_id, id, display_name, username) in rows {
        peers.entry(conversation_id).or_insert_with(Vec::new).push(
            penfii_contracts::ConversationPeer {
                id,
                display_name,
                username,
            },
        );
    }
    Ok(peers)
}

/// The one-line preview of a message in the DM list: the plain text of its Markdown (CONTRACT 4.5: syntax removed,
/// a reference shown by its sigil, a hidden one by nothing), cut to `max_chars` characters.
#[cfg(test)]
fn message_preview(markdown: &str, max_chars: usize) -> String {
    clip(&crate::mdderive::excerpt(markdown, usize::MAX), max_chars)
}

/// `text` cut to `max_chars` characters, with `…` when something was cut.
pub(crate) fn clip(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let clipped: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{clipped}…")
    } else {
        clipped
    }
}

fn workspace_from(row: WorkspaceRow) -> Workspace {
    Workspace {
        id: row.id,
        name: row.name,
        time_zone: row.time_zone,
        role: row.role,
        created_at: row.created_at,
    }
}

fn project_from(
    row: ProjectRow,
    team_ids: Vec<Uuid>,
    participating: bool,
    can_manage: bool,
    can_edit: bool,
    join_contacts: Option<penfii_contracts::ProjectJoinContacts>,
) -> Project {
    Project {
        id: row.id,
        workspace_id: row.workspace_id,
        name: row.name,
        ticket_prefix: row.ticket_prefix,
        estimate_unit: row.estimate_unit,
        archived_at: row.archived_at,
        archived_by: row.archived_by,
        created_at: row.created_at,
        team_ids,
        participating,
        can_manage,
        can_edit,
        join_contacts,
    }
}

fn channel_from(row: ChannelRow) -> Channel {
    Channel {
        id: row.id,
        workspace_id: row.workspace_id,
        name: row.name,
        description: row.description,
        topic: row.topic,
        visibility: row.visibility,
        team_id: row.team_id,
        project_id: row.project_id,
        allow_member_invites: row.allow_member_invites,
        archived_at: row.archived_at,
        archived_by: row.archived_by,
        role: row.role,
        unread_count: 0,
    }
}

#[cfg(test)]
mod preview_tests {
    use super::message_preview;

    #[test]
    fn a_dm_preview_is_the_plain_text_of_the_markdown_cut_to_length() {
        assert_eq!(
            message_preview(
                "**Hi** [Ann](penfii:user/6f1d2c3a-0000-4000-8000-000000000001)\n\n```\ncode\n```",
                80
            ),
            "Hi @"
        );
        assert_eq!(message_preview("abcdefghij", 4), "abcd…");
        assert_eq!(message_preview("", 4), "");
    }
}
