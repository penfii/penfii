//! Teams and who is in them.

use chrono::{DateTime, Utc};
use penfii_contracts::{Team, TeamMember, TeamMemberInput};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::admin::locked_active_member;
use crate::audit::audit;
use crate::error::CoreError;
use crate::identity::require_label;
use crate::organization::as_stored;

#[derive(sqlx::FromRow)]
pub(crate) struct TeamRow {
    pub(crate) id: Uuid,
    pub(crate) workspace_id: Uuid,
    pub(crate) name: String,
    pub(crate) archived_at: Option<DateTime<Utc>>,
    pub(crate) description: Option<String>,
    pub(crate) department_id: Option<Uuid>,
}

/// The technical guard on a Team description (not a product limit; the UI shows no counter).
const TEAM_DESCRIPTION_GUARD: usize = 2000;

/// Markdown (the write contract of `mdbody`): trimmed, empty is none.
fn clean_description(raw: Option<&str>) -> Result<Option<String>, CoreError> {
    crate::mdbody::short_field(
        raw,
        TEAM_DESCRIPTION_GUARD,
        "description is too long (the technical limit is 2000 characters)",
    )
}

/// Changes a Team's name and/or description (`description`: `None` leaves it, `Some(None)` clears it).
/// A Workspace owner or admin, or a manager of that Team, may do it; an archived Team is not edited.
pub async fn update_team(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
    name: Option<&str>,
    description: Option<Option<&str>>,
    expected: Option<&penfii_contracts::ExpectedTeam>,
) -> Result<Team, CoreError> {
    let name = name.map(|name| require_label(name, "name")).transpose()?;
    let description = description
        .map(|text| clean_description(text))
        .transpose()?;
    if name.is_none() && description.is_none() {
        return Err(CoreError::validation("name or description is required"));
    }
    let mut tx = pool.begin().await?;
    // The gate is taken, but not counted as an access change: a Team's name and description decide nobody's access (the
    // row trigger counts the archive, which is not written here).
    crate::platform::permission_change_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
    )
    .await?;
    require_team_manager(&mut tx, workspace_id, team_id, actor_id).await?;
    let before = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT name, description FROM penfii.teams WHERE id = $1 FOR UPDATE",
    )
    .bind(team_id)
    .fetch_one(&mut *tx)
    .await?;
    let new_name = name.clone().unwrap_or_else(|| before.0.clone());
    let new_description = match &description {
        Some(text) => text.clone(),
        None => before.1.clone(),
    };
    if let Some(expected) = expected {
        CoreError::unless_read(
            expected.name.as_deref().map(|read| read.trim().to_string()),
            &before.0,
            &new_name,
        )?;
        CoreError::unless_read(
            expected
                .description
                .as_ref()
                .map(|read| as_stored(read.as_deref())),
            &before.1,
            &new_description,
        )?;
    }
    let row = sqlx::query_as::<_, TeamRow>(
        "UPDATE penfii.teams SET name = $3, description = $4
         WHERE id = $1 AND workspace_id = $2
         RETURNING id, workspace_id, name, archived_at, description, department_id",
    )
    .bind(team_id)
    .bind(workspace_id)
    .bind(&new_name)
    .bind(&new_description)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    if new_name != before.0 || new_description != before.1 {
        crate::audit::audit(
            &mut tx,
            workspace_id,
            Some(actor_id),
            "team.updated",
            "TEAM",
            team_id,
            json!({
                "name": {"before": before.0, "after": new_name},
                "description": {"before": before.1, "after": new_description},
            }),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(team_from(row))
}

/// Archives (`archive`) or restores a Team. Only `archived_at` changes: memberships, roles, Project
/// participation and channels are untouched, so restoring loses nothing. Owner or admin only.
pub async fn set_team_archived(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
    archive: bool,
) -> Result<Team, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    crate::admin::require_manager(&mut tx, workspace_id, actor_id).await?;
    let current: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(
        "SELECT archived_at FROM penfii.teams WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
    )
    .bind(team_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let archived_at = current.ok_or(CoreError::NotFound)?;
    if archive == archived_at.is_some() {
        return Err(CoreError::conflict(
            if archive {
                "team_already_archived"
            } else {
                "team_not_archived"
            },
            if archive {
                "the Team is already archived"
            } else {
                "the Team is not archived"
            },
        ));
    }
    let row = sqlx::query_as::<_, TeamRow>(
        "UPDATE penfii.teams SET archived_at = CASE WHEN $3 THEN now() ELSE NULL END
         WHERE id = $1 AND workspace_id = $2
         RETURNING id, workspace_id, name, archived_at, description, department_id",
    )
    .bind(team_id)
    .bind(workspace_id)
    .bind(archive)
    .fetch_one(&mut *tx)
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        if archive {
            "team.archived"
        } else {
            "team.restored"
        },
        "TEAM",
        team_id,
        json!({}),
    )
    .await?;
    // Its channels turn read-only (or writable again): `team_live` tells the people who have them open.
    crate::events::emit(
        &mut tx,
        crate::events::NewEvent {
            workspace_id,
            target_kind: "TEAM",
            target_id: team_id,
            target_version: None,
            kind: if archive {
                "team.archived"
            } else {
                "team.restored"
            },
            actor_user_id: Some(actor_id),
            command_id: Uuid::new_v4(),
            facts: json!({}),
            security_context: json!({}),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(team_from(row))
}

/// The Projects linked to a Team, for any Workspace member: the Team's participation role in each, and the
/// asking person's own access (role and where it comes from). Nothing about other members is returned, and a
/// Project the person does not take part in shows only its name and the Team's role.
pub async fn team_projects(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
) -> Result<Vec<penfii_contracts::TeamProject>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor_id).await?;
    team_in_workspace(&mut tx, workspace_id, team_id).await?;
    let rows = sqlx::query_as::<_, (Uuid, String, String, Option<DateTime<Utc>>, Option<String>)>(
        "SELECT p.id, p.name, p.ticket_prefix, p.archived_at, pt.access_role
         FROM penfii.project_teams pt
         JOIN penfii.projects p ON p.id = pt.project_id
         WHERE pt.team_id = $1 AND p.workspace_id = $2 AND p.trashed_at IS NULL
         ORDER BY p.name, p.id",
    )
    .bind(team_id)
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for (project_id, name, ticket_prefix, archived_at, team_role) in rows {
        let (_, my_role, sources) =
            crate::project_role::project_role_sources(&mut tx, project_id, actor_id).await?;
        items.push(penfii_contracts::TeamProject {
            project_id,
            name,
            ticket_prefix,
            archived_at,
            team_role,
            can_open: my_role.is_some(),
            my_role,
            my_sources: sources.into_iter().map(str::to_string).collect(),
        });
    }
    tx.commit().await?;
    Ok(items)
}

/// Creates a Team with its first members, each with an explicit role, at least one of them a `MANAGER`. Creating a Team is for a Workspace
/// owner or admin and does not make the creator a member: the creator belongs only if listed.
pub async fn create_team(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    description: Option<&str>,
    members: &[TeamMemberInput],
) -> Result<Team, CoreError> {
    create_team_keyed(
        pool,
        actor_id,
        workspace_id,
        name,
        description,
        members,
        None,
    )
    .await
}

/// [`create_team`] with an optional idempotency key: a retry returns the Team that was made, the same key with
/// another request is `idempotency_conflict`; the receipt is written in the Team's own transaction.
pub async fn create_team_keyed(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    description: Option<&str>,
    members: &[TeamMemberInput],
    idempotency_key: Option<&str>,
) -> Result<Team, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    crate::admin::require_manager(&mut tx, workspace_id, actor_id).await?;
    let name = require_label(name, "name")?;
    let description = clean_description(description)?;
    if members.is_empty() {
        return Err(CoreError::validation(
            "a Team needs at least one member, each with a role",
        ));
    }
    let mut distinct: Vec<Uuid> = members.iter().map(|member| member.user_id).collect();
    distinct.sort();
    distinct.dedup();
    if distinct.len() != members.len() {
        return Err(CoreError::validation("members must be distinct"));
    }
    for member in members {
        team_role(&member.role)?;
    }
    if !members.iter().any(|member| member.role == "MANAGER") {
        return Err(CoreError::validation("a Team needs at least one MANAGER"));
    }
    if let Some(key) = idempotency_key {
        let mut listed: Vec<(Uuid, &str)> = members
            .iter()
            .map(|member| (member.user_id, member.role.as_str()))
            .collect();
        listed.sort();
        if let Some(done) = crate::platform::replay::<Team>(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            "team.create",
            &serde_json::json!({"name": name, "description": description, "members": listed}),
        )
        .await?
        {
            tx.commit().await?;
            return Ok(done);
        }
    }
    for member in members {
        // Share-locked, as for a grant: a removal running at the same time is ordered before or after.
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM (SELECT 1 FROM penfii.workspace_members
                           WHERE workspace_id = $1 AND user_id = $2 AND state = 'ACTIVE' FOR SHARE) m)",
        )
        .bind(workspace_id)
        .bind(member.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !active {
            return Err(CoreError::validation(
                "every member must be an active member of the Workspace",
            ));
        }
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.teams (id, workspace_id, name, description) VALUES ($1, $2, $3, $4)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(&name)
    .bind(&description)
    .execute(&mut *tx)
    .await?;
    for member in members {
        sqlx::query("INSERT INTO penfii.team_members (team_id, user_id, role) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(member.user_id)
            .bind(&member.role)
            .execute(&mut *tx)
            .await?;
    }
    crate::events::emit_simple(
        &mut tx,
        workspace_id,
        "TEAM",
        id,
        "team.created",
        Some(actor_id),
        serde_json::json!({}),
    )
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "team.created",
        "TEAM",
        id,
        json!({"members": members.len()}),
    )
    .await?;
    let team = Team {
        id,
        workspace_id,
        name,
        archived_at: None,
        description,
        department_id: None,
    };
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace_id, actor_id, key, 201, &team).await?;
    }
    tx.commit().await?;
    Ok(team)
}

pub(crate) fn team_from(row: TeamRow) -> Team {
    Team {
        id: row.id,
        workspace_id: row.workspace_id,
        name: row.name,
        archived_at: row.archived_at,
        description: row.description,
        department_id: row.department_id,
    }
}

/// The Team exists in the Workspace (archived or not); archived Teams stay readable. Returns whether it is archived.
pub(crate) async fn team_in_workspace(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    team_id: Uuid,
) -> Result<bool, CoreError> {
    let archived: Option<bool> = sqlx::query_scalar(
        "SELECT archived_at IS NOT NULL FROM penfii.teams WHERE id = $1 AND workspace_id = $2",
    )
    .bind(team_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    archived.ok_or(CoreError::NotFound)
}

/// Writes on a Team (members, roles, information) stop while it is archived.
pub(crate) async fn team_open_for_writes(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    team_id: Uuid,
) -> Result<(), CoreError> {
    if team_in_workspace(conn, workspace_id, team_id).await? {
        return Err(CoreError::conflict(
            "team_archived",
            "the Team is archived; restore it to change it",
        ));
    }
    Ok(())
}

/// Who may change a Team: a Workspace owner or admin, or a `MANAGER` of that Team. A Workspace member who
/// is neither gets 403, a non-member "not found". Reading the roster is separate and open to every member.
pub(crate) async fn require_team_manager(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    team_id: Uuid,
    actor: Uuid,
) -> Result<(), CoreError> {
    let role = access::require_member(conn, workspace_id, actor).await?;
    team_open_for_writes(conn, workspace_id, team_id).await?;
    if role == "OWNER" || role == "ADMIN" {
        return Ok(());
    }
    let manages: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.team_members
                        WHERE team_id = $1 AND user_id = $2 AND role = 'MANAGER')",
    )
    .bind(team_id)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await?;
    if manages {
        Ok(())
    } else {
        Err(CoreError::forbidden("team manager required"))
    }
}

pub(crate) fn team_role(role: &str) -> Result<&str, CoreError> {
    match role {
        "MANAGER" | "MEMBER" => Ok(role),
        _ => Err(CoreError::validation("role must be MANAGER or MEMBER")),
    }
}

pub async fn list_team_members(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
) -> Result<Vec<TeamMember>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    // The roster is visible to every member. Changing it still requires a manager (see add/remove).
    access::require_member(&mut conn, workspace_id, actor).await?;
    let _ = team_in_workspace(&mut conn, workspace_id, team_id).await?;
    let rows = sqlx::query(
        "SELECT tm.user_id, u.display_name, u.email, tm.role
         FROM penfii.team_members tm
         JOIN penfii.users u ON u.id = tm.user_id
         JOIN penfii.workspace_members m
           ON m.workspace_id = $2 AND m.user_id = tm.user_id AND m.state = 'ACTIVE'
         WHERE tm.team_id = $1
         ORDER BY lower(u.display_name), tm.user_id",
    )
    .bind(team_id)
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(TeamMember {
                user_id: row.try_get("user_id")?,
                display_name: row.try_get("display_name")?,
                email: row.try_get("email")?,
                role: row.try_get("role")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(Into::into)
}

/// A Team keeps at least one active `MANAGER`: the last one cannot be demoted or removed until another exists.
/// Locks the Team row so two managers cannot take each other out at the same time.
async fn require_other_manager(
    conn: &mut PgConnection,
    team_id: Uuid,
    leaving: Uuid,
) -> Result<(), CoreError> {
    let others: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.team_members tm
                        JOIN penfii.teams t ON t.id = tm.team_id
                        JOIN penfii.workspace_members wm
                          ON wm.workspace_id = t.workspace_id AND wm.user_id = tm.user_id AND wm.state = 'ACTIVE'
                        JOIN penfii.users u ON u.id = tm.user_id AND u.disabled_at IS NULL
                        WHERE tm.team_id = $1 AND tm.role = 'MANAGER' AND tm.user_id <> $2)",
    )
    .bind(team_id)
    .bind(leaving)
    .fetch_one(&mut *conn)
    .await?;
    if others {
        Ok(())
    } else {
        Err(CoreError::conflict(
            "last_team_manager",
            "a Team keeps at least one manager",
        ))
    }
}

async fn lock_team(conn: &mut PgConnection, team_id: Uuid) -> Result<(), CoreError> {
    sqlx::query("SELECT 1 FROM penfii.teams WHERE id = $1 FOR UPDATE")
        .bind(team_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(())
}

/// Puts an active Workspace member in a Team with the given role, or changes the role of someone already
/// in it. Team membership changes who reaches the Projects that give the Team a participation role.
/// Answers whether the person was added (not a role change) and, for an addition, the notices to publish after the commit:
/// the Team may have opened Projects, their Docs and channels to the person, so their open screens read again, as when a
/// Project role is given. A role change inside the Team changes no Project role and tells nobody.
pub async fn add_team_member(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
    role: &str,
    expected_role: Option<Option<&str>>,
) -> Result<(bool, Vec<crate::platform::ChangeNotice>), CoreError> {
    let role = team_role(role)?;
    let expected_role = expected_role
        .map(|read| read.map(team_role).transpose())
        .transpose()?;
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor),
    )
    .await?;
    require_team_manager(&mut tx, workspace_id, team_id, actor).await?;
    locked_active_member(&mut tx, workspace_id, user_id).await?;
    lock_team(&mut tx, team_id).await?;
    let before: Option<String> = sqlx::query_scalar(
        "SELECT role FROM penfii.team_members WHERE team_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(team_id)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    CoreError::unless_read(expected_role, &before.as_deref(), &Some(role))?;
    if before.as_deref() == Some(role) {
        tx.commit().await?;
        return Ok((false, Vec::new()));
    }
    if before.as_deref() == Some("MANAGER") {
        require_other_manager(&mut tx, team_id, user_id).await?;
    }
    // Adding another person is ordinary. Adding oneself to a Team that carries the admin role of a
    // Project one does not administer already would be a way to promote oneself; refused. A role change
    // inside the Team (before is set) changes no Project role and is not looked at.
    let admin_gained = if before.is_none() {
        crate::project_access::admin_projects_gained_by_team(&mut tx, team_id, user_id).await?
    } else {
        Vec::new()
    };
    if actor == user_id && !admin_gained.is_empty() {
        return Err(CoreError::rule(
            "team_self_promotion",
            "you cannot add yourself to a Team that makes you an admin of a Project you do not administer; ask another manager or the Project's admin",
        ));
    }
    sqlx::query(
        "INSERT INTO penfii.team_members (team_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role",
    )
    .bind(team_id)
    .bind(user_id)
    .bind(role)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        workspace_id,
        Some(actor),
        if before.is_none() {
            "team.member_added"
        } else {
            "team.member_role_changed"
        },
        "TEAM",
        team_id,
        json!({"userId": user_id, "role": role, "projectAdminGained": admin_gained}),
    )
    .await?;
    tx.commit().await?;
    let added = before.is_none();
    // A new member and a new role alike change what the person may do; the same role again returned above.
    let notices = vec![
        crate::platform::ChangeNotice::Access { user_id },
        crate::platform::ChangeNotice::Space { user_id },
    ];
    Ok((added, notices))
}

pub async fn remove_team_member(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<Vec<crate::platform::ChangeNotice>, CoreError> {
    Ok(
        remove_team_member_reporting(pool, actor, workspace_id, team_id, user_id)
            .await?
            .1,
    )
}

/// [`remove_team_member`] that also says whether the person was a member (removing someone who is not one
/// changes nothing and is not an error).
pub async fn remove_team_member_reporting(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<(bool, Vec<crate::platform::ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor),
    )
    .await?;
    require_team_manager(&mut tx, workspace_id, team_id, actor).await?;
    lock_team(&mut tx, team_id).await?;
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM penfii.team_members WHERE team_id = $1 AND user_id = $2",
    )
    .bind(team_id)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    if role.as_deref() == Some("MANAGER") {
        require_other_manager(&mut tx, team_id, user_id).await?;
    }
    let removed =
        sqlx::query("DELETE FROM penfii.team_members WHERE team_id = $1 AND user_id = $2")
            .bind(team_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
    let mut notices = Vec::new();
    if removed {
        // The Projects this Team gave the person a way into (also those where they hold no row yet: an
        // addition racing this change must wait for it), and the channels narrowed to the Team, may have
        // lost them. The Projects are locked one by one in a fixed order.
        let projects: Vec<Uuid> = sqlx::query_scalar(
            "SELECT project_id FROM (
                 SELECT ch.project_id FROM penfii.channels ch
                 JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
                 JOIN penfii.conversations c ON c.id = ch.id
                 WHERE c.workspace_id = $1 AND ch.project_id IS NOT NULL
                 UNION
                 SELECT project_id FROM penfii.project_teams WHERE team_id = $3
             ) p ORDER BY project_id",
        )
        .bind(workspace_id)
        .bind(user_id)
        .bind(team_id)
        .fetch_all(&mut *tx)
        .await?;
        for project_id in projects {
            crate::conversation::recovery::lock_project_channels(&mut tx, project_id).await?;
        }
        let lost = crate::conversation::recovery::clear_lost_participation(
            &mut tx,
            workspace_id,
            None,
            Some(user_id),
            actor,
        )
        .await?;
        audit(
            &mut tx,
            workspace_id,
            Some(actor),
            "team.member_removed",
            "TEAM",
            team_id,
            lost.audit_with(json!({"userId": user_id})),
        )
        .await?;
        notices = lost.notices(&[user_id]);
    }
    tx.commit().await?;
    Ok((removed, notices))
}
