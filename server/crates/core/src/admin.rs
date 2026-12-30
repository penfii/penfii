//! Workspace members and their roles. Account state is in `accounts`, team membership in `teams`, invitations in
//! `invitations` and the audit log in `audit`; the rules of who may do what are these:
//!
//! Who may do what (Workspace roles `OWNER` > `ADMIN` > `MEMBER`):
//! - Owners and admins list the management member table, invitations and the audit log, and manage
//!   team membership. Every workspace member may read a Team roster and the people directory.
//! - Only an owner changes a role, grants `OWNER` / `ADMIN` by invitation, removes an owner or admin,
//!   or disables an account. An admin removes and invites plain members.
//! - Nobody changes their own role, removes themself or disables their own account here, so a
//!   Workspace always keeps the owner who is acting. The last owner is also checked explicitly.
//!
//! "Remove" ends the Workspace membership (`state = 'INACTIVE'`); the person's history stays and a new
//! invitation brings them back. "Disable account" is the instance-wide switch (`users.disabled_at`):
//! it ends every session and grant at once and blocks sign-in. Access is decided from PostgreSQL on
//! every request, so a removed or disabled person loses access without waiting for a cache.

use chrono::{DateTime, Utc};
use penfii_contracts::{MemberTeam, WorkspaceMember, WorkspacePerson};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::audit::audit;
use crate::error::CoreError;

/// The caller's role when it is `OWNER` or `ADMIN`; a non-member gets "not found", a plain member 403.
pub(crate) async fn require_manager(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
) -> Result<String, CoreError> {
    let role = access::require_member(conn, workspace_id, actor).await?;
    if role != "OWNER" && role != "ADMIN" {
        return Err(CoreError::forbidden("workspace owner or admin required"));
    }
    Ok(role)
}

pub(crate) fn require_owner(role: &str) -> Result<(), CoreError> {
    if role != "OWNER" {
        return Err(CoreError::forbidden("workspace owner required"));
    }
    Ok(())
}

pub(crate) struct MemberRow {
    role: String,
}

/// Locks the Workspace's active owners (so two concurrent changes queue) and returns who they are.
/// "Active" here is a member whose account is not disabled either: an owner who cannot sign in cannot
/// act as one, so they do not count towards the Workspace keeping an owner. (The same meaning as for
/// a Team's manager, a channel's Manager and a Project's admin.)
async fn lock_active_owners(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<Uuid>, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT wm.user_id FROM penfii.workspace_members wm
         JOIN penfii.users u ON u.id = wm.user_id AND u.disabled_at IS NULL
         WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE' AND wm.role = 'OWNER'
         ORDER BY wm.user_id FOR UPDATE OF wm",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// How many active owners there are besides `target`.
fn other_owners(owners: &[Uuid], target: Uuid) -> usize {
    owners.iter().filter(|owner| **owner != target).count()
}

pub(crate) async fn locked_active_member(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    user_id: Uuid,
) -> Result<MemberRow, CoreError> {
    let row = sqlx::query(
        "SELECT role FROM penfii.workspace_members
         WHERE workspace_id = $1 AND user_id = $2 AND state = 'ACTIVE' FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(MemberRow {
        role: row.try_get("role")?,
    })
}

pub(crate) fn not_self(actor: Uuid, target: Uuid) -> Result<(), CoreError> {
    if actor == target {
        return Err(CoreError::conflict(
            "cannot_modify_self",
            "you cannot change your own membership; ask another owner",
        ));
    }
    Ok(())
}

pub async fn list_members(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Vec<WorkspaceMember>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    require_manager(&mut conn, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT m.user_id, u.display_name, u.email, m.role, m.state, m.joined_at, m.deactivated_at,
                u.disabled_at IS NOT NULL AS account_disabled,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY t.name, t.id)
                          FROM penfii.team_members tm
                          JOIN penfii.teams t ON t.id = tm.team_id
                          WHERE tm.user_id = m.user_id AND t.workspace_id = m.workspace_id
                            AND t.archived_at IS NULL), '[]'::jsonb) AS teams
         FROM penfii.workspace_members m
         JOIN penfii.users u ON u.id = m.user_id
         WHERE m.workspace_id = $1
         ORDER BY (m.state = 'ACTIVE') DESC,
                  CASE m.role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END,
                  lower(u.display_name), m.user_id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let teams: Vec<MemberTeam> =
                serde_json::from_value(row.try_get::<Value, _>("teams")?).unwrap_or_default();
            Ok(WorkspaceMember {
                user_id: row.try_get("user_id")?,
                display_name: row.try_get("display_name")?,
                email: row.try_get("email")?,
                role: row.try_get("role")?,
                state: row.try_get("state")?,
                joined_at: row.try_get("joined_at")?,
                deactivated_at: row.try_get("deactivated_at")?,
                account_disabled: row.try_get("account_disabled")?,
                teams,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(Into::into)
}

/// Every active member may see the people of the workspace, including who is on no team.
pub async fn list_people(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Vec<WorkspacePerson>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT m.user_id, u.display_name, u.email, m.role, m.state,
                NULLIF(u.job_title, '') AS job_title, u.time_zone,
                CASE WHEN u.status_clear_at IS NOT NULL AND u.status_clear_at <= now() THEN NULL
                     ELSE NULLIF(u.status_emoji, '') END AS status_emoji,
                CASE WHEN u.status_clear_at IS NOT NULL AND u.status_clear_at <= now() THEN NULL
                     ELSE NULLIF(u.status_text, '') END AS status_text,
                CASE WHEN u.status_clear_at IS NOT NULL AND u.status_clear_at <= now() THEN NULL
                     ELSE u.status_clear_at END AS status_clear_at,
                (u.avatar_object_key IS NOT NULL) AS has_avatar, u.avatar_revision,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY t.name, t.id)
                          FROM penfii.team_members tm
                          JOIN penfii.teams t ON t.id = tm.team_id
                          WHERE tm.user_id = m.user_id AND t.workspace_id = m.workspace_id
                            AND t.archived_at IS NULL), '[]'::jsonb) AS teams
         FROM penfii.workspace_members m
         JOIN penfii.users u ON u.id = m.user_id
         WHERE m.workspace_id = $1
         ORDER BY (m.state = 'ACTIVE') DESC, lower(u.display_name), m.user_id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let teams: Vec<MemberTeam> =
                serde_json::from_value(row.try_get::<Value, _>("teams")?).unwrap_or_default();
            Ok(WorkspacePerson {
                user_id: row.try_get("user_id")?,
                display_name: row.try_get("display_name")?,
                email: row.try_get("email")?,
                role: row.try_get("role")?,
                state: row.try_get("state")?,
                job_title: row.try_get("job_title")?,
                time_zone: row.try_get("time_zone")?,
                status_emoji: row.try_get("status_emoji")?,
                status_text: row.try_get("status_text")?,
                status_clear_at: row.try_get("status_clear_at")?,
                has_avatar: row.try_get("has_avatar")?,
                avatar_revision: row.try_get("avatar_revision")?,
                teams,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(Into::into)
}

/// Owner only. Returns whether the role changed.
pub async fn change_member_role(
    pool: &PgPool,
    session: &crate::identity::AuthSession,
    workspace_id: Uuid,
    target: Uuid,
    role: &str,
) -> Result<bool, CoreError> {
    let actor = session.user.id;
    let role = crate::membership::validate_role(role)?;
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor),
    )
    .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor).await?;
    require_owner(&actor_role)?;
    not_self(actor, target)?;
    // Handing out or taking away OWNER or ADMIN is a privilege change: it needs a recent sign-in, like
    // the other destructive administration. Asked only after the owner check above, so someone who may
    // not change roles at all learns nothing about the target. Changes among the other roles, and the
    // same role again, need only the session.
    let current: Option<String> = sqlx::query_scalar(
        "SELECT role FROM penfii.workspace_members
         WHERE workspace_id = $1 AND user_id = $2 AND state = 'ACTIVE' FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(target)
    .fetch_optional(&mut *tx)
    .await?;
    let privileged = |role: &str| matches!(role, "OWNER" | "ADMIN");
    if current
        .as_deref()
        .is_some_and(|current| current != role && (privileged(current) || privileged(role)))
        && !crate::identity::recently_authenticated(session)
    {
        // The ways to authenticate again are read on the pool: let go of this connection first.
        drop(tx);
        return Err(crate::identity::reauth_required(pool, session).await);
    }
    let changed = apply_role_change(&mut tx, workspace_id, Some(actor), target, role, None).await?;
    tx.commit().await?;
    Ok(changed.is_some())
}

/// The role change itself, for the web and for the operator: the Workspace keeps at least one active
/// owner (the owners are locked, so two changes at once queue), only an active member has a role to
/// change, and the same role again changes nothing. Returns the role the member had before, or
/// `None` when nothing changed. Who may do it is for the caller to decide. The audit entry has the
/// actor, or none and `via: admin-cli` for the operator.
async fn apply_role_change(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    actor: Option<Uuid>,
    target: Uuid,
    role: &str,
    via: Option<&str>,
) -> Result<Option<String>, CoreError> {
    let owners = lock_active_owners(&mut *tx, workspace_id).await?;
    let member = locked_active_member(&mut *tx, workspace_id, target).await?;
    if member.role == role {
        return Ok(None);
    }
    if member.role == "OWNER" && other_owners(&owners, target) == 0 {
        return Err(CoreError::conflict(
            "last_owner",
            "a workspace needs at least one owner",
        ));
    }
    sqlx::query(
        "UPDATE penfii.workspace_members SET role = $3
         WHERE workspace_id = $1 AND user_id = $2",
    )
    .bind(workspace_id)
    .bind(target)
    .bind(role)
    .execute(&mut *tx)
    .await?;
    let mut data = json!({"userId": target, "before": member.role, "after": role});
    if let Some(via) = via {
        data["via"] = json!(via);
    }
    audit(
        &mut *tx,
        workspace_id,
        actor,
        "member.role_changed",
        "USER",
        target,
        data,
    )
    .await?;
    Ok(Some(member.role))
}

/// What the operator's `workspace-set-role` did.
#[derive(Debug)]
pub struct OperatorRoleChange {
    pub user_id: Uuid,
    pub before: String,
    pub after: String,
    /// False when the member already had the role.
    pub changed: bool,
}

/// `admin-cli workspace-set-role`: the role change of the web, for when no owner can make it. The
/// same rules (an active member, the last owner stays, one audit entry) without an acting person, so
/// the owner's "not yourself" rule does not apply. The account must be an active member.
pub async fn operator_set_member_role(
    pool: &PgPool,
    workspace_id: Uuid,
    email: &str,
    role: &str,
) -> Result<OperatorRoleChange, CoreError> {
    let role = crate::membership::validate_role(role)?;
    let (_, email_key) = crate::identity::normalize_email(email)?;
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        None,
    )
    .await?;
    let exists: Option<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.workspaces WHERE id = $1")
        .bind(workspace_id)
        .fetch_optional(&mut *tx)
        .await?;
    if exists.is_none() {
        return Err(CoreError::NotFound);
    }
    let user: Option<(Uuid, Option<String>)> = sqlx::query_as(
        "SELECT u.id, (SELECT m.state FROM penfii.workspace_members m
                       WHERE m.workspace_id = $2 AND m.user_id = u.id)
         FROM penfii.users u WHERE u.email_key = $1",
    )
    .bind(&email_key)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((user_id, state)) = user else {
        return Err(CoreError::rule(
            "account_not_found",
            "no account has this e-mail",
        ));
    };
    if state.as_deref() != Some("ACTIVE") {
        return Err(CoreError::rule(
            "not_a_member",
            "the account is not an active member of this workspace; add it with workspace-add-member",
        ));
    }
    let before = apply_role_change(
        &mut tx,
        workspace_id,
        None,
        user_id,
        role,
        Some("admin-cli"),
    )
    .await?;
    tx.commit().await?;
    Ok(OperatorRoleChange {
        user_id,
        changed: before.is_some(),
        before: before.unwrap_or_else(|| role.to_string()),
        after: role.to_string(),
    })
}

/// One Workspace as the operator's `workspace-list` shows it.
#[derive(Debug)]
pub struct OperatorWorkspace {
    pub id: Uuid,
    pub name: String,
    pub time_zone: String,
    pub created_at: DateTime<Utc>,
    /// Members whose Workspace membership is ACTIVE (an account that is disabled is still counted).
    pub active_members: i64,
    /// Of them, the ones whose account is disabled: they cannot sign in.
    pub disabled_members: i64,
    /// E-mails of the active owners.
    pub owners: Vec<String>,
    /// The owners among them whose account is disabled.
    pub disabled_owners: Vec<String>,
}

/// `admin-cli workspace-list`: every Workspace of the instance, oldest first, to find the id the
/// other workspace commands take.
pub async fn operator_list_workspaces(pool: &PgPool) -> Result<Vec<OperatorWorkspace>, CoreError> {
    let rows = sqlx::query(
        "SELECT w.id, w.name, w.time_zone, w.created_at,
                (SELECT count(*) FROM penfii.workspace_members m
                 WHERE m.workspace_id = w.id AND m.state = 'ACTIVE') AS active_members,
                (SELECT count(*) FROM penfii.workspace_members m JOIN penfii.users u ON u.id = m.user_id
                 WHERE m.workspace_id = w.id AND m.state = 'ACTIVE'
                   AND u.disabled_at IS NOT NULL) AS disabled_members,
                COALESCE((SELECT array_agg(u.email ORDER BY u.email)
                          FROM penfii.workspace_members m JOIN penfii.users u ON u.id = m.user_id
                          WHERE m.workspace_id = w.id AND m.state = 'ACTIVE' AND m.role = 'OWNER'),
                         ARRAY[]::text[]) AS owners,
                COALESCE((SELECT array_agg(u.email ORDER BY u.email)
                          FROM penfii.workspace_members m JOIN penfii.users u ON u.id = m.user_id
                          WHERE m.workspace_id = w.id AND m.state = 'ACTIVE' AND m.role = 'OWNER'
                            AND u.disabled_at IS NOT NULL),
                         ARRAY[]::text[]) AS disabled_owners
         FROM penfii.workspaces w ORDER BY w.created_at, w.id",
    )
    .fetch_all(pool)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(OperatorWorkspace {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                time_zone: row.try_get("time_zone")?,
                created_at: row.try_get("created_at")?,
                active_members: row.try_get("active_members")?,
                disabled_members: row.try_get("disabled_members")?,
                owners: row.try_get("owners")?,
                disabled_owners: row.try_get("disabled_owners")?,
            })
        })
        .collect()
}

/// Ends the Workspace membership. An owner may remove anyone but themself; an admin only plain members.
pub async fn remove_member(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    target: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor),
    )
    .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor).await?;
    not_self(actor, target)?;
    let owners = lock_active_owners(&mut tx, workspace_id).await?;
    let member = locked_active_member(&mut tx, workspace_id, target).await?;
    if actor_role != "OWNER" && member.role != "MEMBER" {
        return Err(CoreError::forbidden(
            "only a workspace owner removes an owner or admin",
        ));
    }
    if member.role == "OWNER" && other_owners(&owners, target) == 0 {
        return Err(CoreError::conflict(
            "last_owner",
            "a workspace needs at least one owner",
        ));
    }
    // Asked while the person still counts as a manager.
    let channels_without_manager: Vec<Uuid> =
        crate::conversation::recovery::offboarding_impact_in(&mut tx, workspace_id, target)
            .await?
            .into_iter()
            .map(|c| c.channel_id)
            .collect();
    sqlx::query(
        "UPDATE penfii.workspace_members SET state = 'INACTIVE', deactivated_at = now()
         WHERE workspace_id = $1 AND user_id = $2",
    )
    .bind(workspace_id)
    .bind(target)
    .execute(&mut *tx)
    .await?;
    // Every channel membership goes with them, private and public, in the same transaction; what is
    // kept per person (read positions, mutes, ...) stays. The private channels left without an active
    // manager are named in the audit entry; the removal is not refused because of them.
    let cleared =
        crate::conversation::recovery::clear_memberships(&mut tx, workspace_id, target).await?;
    for membership in &cleared {
        crate::events::emit_simple(
            &mut tx,
            workspace_id,
            "CHANNEL",
            membership.channel_id,
            "channel.member_removed",
            Some(actor),
            json!({"userId": target, "reason": "member_removed"}),
        )
        .await?;
    }
    // What was explicitly given in this Workspace goes too; coming back starts from nothing. Their own
    // work, direct messages and the audit trail stay.
    let revoked = crate::membership::revoke_explicit_access(&mut tx, workspace_id, target).await?;
    let cleared_private = cleared.iter().filter(|m| m.private).count();
    // Their pending sign-in invitations for this Workspace stay; an unused invitation is managed in its own list.
    audit(
        &mut tx,
        workspace_id,
        Some(actor),
        "member.removed",
        "USER",
        target,
        revoked.audit_with(json!({
            "userId": target,
            "role": member.role,
            "clearedChannels": {"private": cleared_private, "public": cleared.len() - cleared_private},
            "channelsWithoutManager": channels_without_manager,
        })),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Whether the e-mail already belongs to an active member of the Workspace.
pub(crate) async fn is_active_member_email(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    email_key: &str,
) -> Result<bool, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.workspace_members m
                        JOIN penfii.users u ON u.id = m.user_id
                        WHERE m.workspace_id = $1 AND m.state = 'ACTIVE' AND u.email_key = $2)",
    )
    .bind(workspace_id)
    .bind(email_key)
    .fetch_one(&mut *conn)
    .await?)
}
