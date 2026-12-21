//! Workspaces, membership, teams, projects, and invitations.

mod departments;
pub use departments::{
    ParentChange, create_department, create_department_keyed, delete_department, list_departments,
    place_team, update_department, update_department_with,
};

use chrono::{DateTime, Utc};
use penfii_contracts::{
    AcceptInvitationResponse, Channel, DirectMessage, Invitation, PrefixCheck, PrefixStatus,
    Project, Space, Team, TeamMemberInput, User, Workspace,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::access;
use crate::admin;
use crate::conversation;
use crate::error::CoreError;
use crate::identity::{self, require_label};
use crate::invite_link::InviteLinks;
use crate::limits::Limits;
use crate::mail::Mailer;
use crate::ticket_key;

#[derive(sqlx::FromRow)]
struct WorkspaceRow {
    id: Uuid,
    name: String,
    time_zone: String,
    role: String,
    created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct TeamRow {
    id: Uuid,
    workspace_id: Uuid,
    name: String,
    archived_at: Option<DateTime<Utc>>,
    description: Option<String>,
    department_id: Option<Uuid>,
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
    sqlx::query(
        "UPDATE penfii.workspaces SET name = COALESCE($2, name), time_zone = COALESCE($3, time_zone) WHERE id = $1",
    )
    .bind(workspace_id)
    .bind(name.as_deref())
    .bind(time_zone.as_deref())
    .execute(&mut *tx)
    .await?;
    // Which fields were sent, and the time zone (a name from PostgreSQL's list); the Workspace's name is free text.
    admin::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "workspace.updated",
        "WORKSPACE",
        workspace_id,
        json!({"nameChanged": name.is_some(), "timeZone": time_zone}),
    )
    .await?;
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
    crate::admin::require_team_manager(&mut tx, workspace_id, team_id, actor_id).await?;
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
        admin::audit(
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
    crate::platform::permission_change_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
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
    admin::audit(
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
    let mut tx = pool.begin().await?;
    access::require_member(&mut tx, workspace_id, actor_id).await?;
    crate::admin::team_in_workspace(&mut tx, workspace_id, team_id).await?;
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

async fn workspace_exists(conn: &mut sqlx::PgConnection) -> Result<bool, CoreError> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM penfii.workspaces)")
            .fetch_one(conn)
            .await?,
    )
}

/// Whether `POST /v1/workspaces` can succeed now: only while the instance has no Workspace.
pub async fn workspace_creation_open(pool: &PgPool) -> Result<bool, CoreError> {
    let mut conn = pool.acquire().await?;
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
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('penfii.workspace_bootstrap'))")
        .execute(&mut *tx)
        .await?;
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

/// Invites an e-mail address to a Workspace.
///
/// There is at most one open invitation (not accepted, not revoked) per Workspace and e-mail, which
/// the database guarantees, and only an unexpired one counts: an expired one is closed when the
/// address is invited again. Inviting an address that has a valid open invitation is refused with
/// `invitation_open` (and the id of that invitation): the link that was already handed out keeps
/// working, and giving the address a new link is the explicit re-issue.
///
/// The answer carries the link (the configured service address plus the secret, which exists in the
/// clear only here: only its hash is stored). When e-mail is set up the link is also sent, after the
/// invitation is committed; a failure to send is reported in `email_status` and never fails the
/// invitation. With an `idempotency_key`, a retry of the same request returns the invitation again
/// without the link: the receipt keeps the id of the invitation and never the secret.
#[allow(clippy::too_many_arguments)]
pub async fn create_invitation(
    pool: &PgPool,
    limits: &Limits,
    mailer: Option<&Mailer>,
    links: &InviteLinks,
    actor_id: Uuid,
    workspace_id: Uuid,
    email: &str,
    role: &str,
    team_id: Option<Uuid>,
    idempotency_key: Option<&str>,
) -> Result<Invitation, CoreError> {
    let ttl = invite_ttl(limits)?;
    crate::membership::validate_role(role)?;
    let (_, email_key) = identity::normalize_email(email)?;
    let mut tx = pool.begin().await?;
    let actor_role = access::require_member(&mut tx, workspace_id, actor_id).await?;
    if actor_role != "OWNER" && actor_role != "ADMIN" {
        return Err(CoreError::forbidden("workspace owner or admin required"));
    }
    // Only an owner hands out the owner or admin role; an admin invites plain members.
    if actor_role != "OWNER" && role != "MEMBER" {
        return Err(CoreError::forbidden(
            "only a workspace owner invites an owner or admin",
        ));
    }
    let request = json!({"email": email_key, "role": role, "teamId": team_id});
    if let Some(key) = idempotency_key
        && let Some(receipt) = crate::platform::replay::<InvitationReceipt>(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            "invitation.create",
            &request,
        )
        .await?
    {
        let replayed = replayed_invitation(&mut tx, workspace_id, &receipt).await?;
        tx.commit().await?;
        return Ok(replayed);
    }
    if admin::is_active_member_email(&mut tx, workspace_id, &email_key).await? {
        return Err(CoreError::conflict(
            "already_member",
            "this e-mail already belongs to a member of the workspace",
        ));
    }
    // The Team step is for the new member only, always as MEMBER. An archived Team is not offered.
    let team_name: Option<String> = match team_id {
        None => None,
        Some(team_id) => {
            crate::admin::team_open_for_writes(&mut tx, workspace_id, team_id).await?;
            Some(
                sqlx::query_scalar("SELECT name FROM penfii.teams WHERE id = $1")
                    .bind(team_id)
                    .fetch_one(&mut *tx)
                    .await?,
            )
        }
    };
    // An expired invitation is not an open one: nobody can accept it and it must not stand in the way
    // of a new invitation. It is closed here (the list shows it as EXPIRED because it is closed after
    // its expiry), which leaves room for the new one in the unique index of open invitations.
    sqlx::query(
        "UPDATE penfii.workspace_invitations SET revoked_at = now()
         WHERE workspace_id = $1 AND email_key = $2
           AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= now()",
    )
    .bind(workspace_id)
    .bind(&email_key)
    .execute(&mut *tx)
    .await?;
    let (token, token_hash) = identity::new_secret();
    // The expiry is stored and later compared with the database's `now()`, so it is made there.
    let expires_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() + make_interval(secs => $1)")
        .bind(ttl as f64)
        .fetch_one(&mut *tx)
        .await?;
    let candidate_id = Uuid::new_v4();
    let id = loop {
        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO penfii.workspace_invitations
                (id, workspace_id, email_key, role, token_hash, expires_at, created_by, team_id, team_name, email_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (workspace_id, email_key) WHERE accepted_at IS NULL AND revoked_at IS NULL
             DO NOTHING
             RETURNING id",
        )
        .bind(candidate_id)
        .bind(workspace_id)
        .bind(&email_key)
        .bind(role)
        .bind(&token_hash)
        .bind(expires_at)
        .bind(actor_id)
        .bind(team_id)
        .bind(&team_name)
        .bind(initial_email_status(mailer))
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(id) = inserted {
            break id;
        }
        let existing: Option<(Uuid, DateTime<Utc>, String)> = sqlx::query_as(
            "SELECT id, expires_at, role FROM penfii.workspace_invitations
             WHERE workspace_id = $1 AND email_key = $2
               AND accepted_at IS NULL AND revoked_at IS NULL
             FOR UPDATE",
        )
        .bind(workspace_id)
        .bind(&email_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((invitation_id, expires_at, existing_role)) = existing {
            if actor_role != "OWNER" && existing_role != "MEMBER" {
                return Err(CoreError::forbidden(
                    "only a workspace owner re-issues an invitation for an owner or admin",
                ));
            }
            return Err(invitation_open(invitation_id, expires_at));
        }
        // The conflicting row was closed before we could lock it. A concurrent acceptance
        // may now have made the address an active member.
        if admin::is_active_member_email(&mut tx, workspace_id, &email_key).await? {
            return Err(CoreError::conflict(
                "already_member",
                "this e-mail already belongs to a member of the workspace",
            ));
        }
    };
    admin::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "invitation.created",
        "INVITATION",
        id,
        request.clone(),
    )
    .await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            201,
            &InvitationReceipt {
                id,
                reissued: false,
            },
        )
        .await?;
    }
    tx.commit().await?;
    deliver(
        pool,
        mailer,
        links,
        Issued {
            id,
            workspace_id,
            email: email_key,
            role: role.to_string(),
            expires_at,
            token,
            token_hash,
            team_id,
            reissued: false,
            actor_id,
            ttl_seconds: ttl,
        },
    )
    .await
}

/// Gives an open invitation (also one that has expired) a new link and a new expiry, and sends it
/// again when e-mail is set up. The link it had stops working. This is the "send again" of the
/// invitation list: the token is not stored, so the same link cannot be shown or sent twice.
/// An owner re-issues any; an admin only invitations for plain members.
///
/// With an `idempotency_key`, a retry of the same request returns the invitation again without a link
/// and without making another one (the receipt keeps the id, never the secret), so a retry cannot
/// void the link that the first answer handed out.
#[allow(clippy::too_many_arguments)]
pub async fn reissue_invitation(
    pool: &PgPool,
    limits: &Limits,
    mailer: Option<&Mailer>,
    links: &InviteLinks,
    actor_id: Uuid,
    workspace_id: Uuid,
    invitation_id: Uuid,
    idempotency_key: Option<&str>,
) -> Result<Invitation, CoreError> {
    let ttl = invite_ttl(limits)?;
    let mut tx = pool.begin().await?;
    let actor_role = admin::require_manager(&mut tx, workspace_id, actor_id).await?;
    let request = json!({"invitationId": invitation_id});
    if let Some(key) = idempotency_key
        && let Some(receipt) = crate::platform::replay::<InvitationReceipt>(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            "invitation.reissue",
            &request,
        )
        .await?
    {
        let replayed = replayed_invitation(&mut tx, workspace_id, &receipt).await?;
        tx.commit().await?;
        return Ok(replayed);
    }
    let invitation = sqlx::query_as::<_, ReissueRow>(
        "SELECT email_key, role, team_id, accepted_at, revoked_at
         FROM penfii.workspace_invitations
         WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
    )
    .bind(invitation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let ReissueRow {
        email_key,
        role,
        team_id,
        accepted_at,
        revoked_at,
    } = invitation;
    if actor_role != "OWNER" && role != "MEMBER" {
        return Err(CoreError::forbidden(
            "only a workspace owner re-issues an invitation for an owner or admin",
        ));
    }
    if accepted_at.is_some() || revoked_at.is_some() {
        return Err(CoreError::conflict(
            "invitation_not_open",
            "only an invitation that is neither accepted nor revoked can be sent again",
        ));
    }
    if admin::is_active_member_email(&mut tx, workspace_id, &email_key).await? {
        return Err(CoreError::conflict(
            "already_member",
            "this e-mail already belongs to a member of the workspace",
        ));
    }
    let (token, token_hash) = identity::new_secret();
    let expires_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() + make_interval(secs => $1)")
        .bind(ttl as f64)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE penfii.workspace_invitations
         SET token_hash = $2, expires_at = $3, email_status = $4,
             email_attempted_at = NULL, email_error = NULL
         WHERE id = $1",
    )
    .bind(invitation_id)
    .bind(&token_hash)
    .bind(expires_at)
    .bind(initial_email_status(mailer))
    .execute(&mut *tx)
    .await?;
    admin::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "invitation.reissued",
        "INVITATION",
        invitation_id,
        json!({"email": email_key, "role": role, "teamId": team_id}),
    )
    .await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            200,
            &InvitationReceipt {
                id: invitation_id,
                reissued: true,
            },
        )
        .await?;
    }
    tx.commit().await?;
    deliver(
        pool,
        mailer,
        links,
        Issued {
            id: invitation_id,
            workspace_id,
            email: email_key,
            role,
            expires_at,
            token,
            token_hash,
            team_id,
            reissued: true,
            actor_id,
            ttl_seconds: ttl,
        },
    )
    .await
}

/// What a retried invitation request finds: which invitation the first one made. Never the secret.
#[derive(serde::Serialize, serde::Deserialize)]
struct InvitationReceipt {
    id: Uuid,
    reissued: bool,
}

/// A valid open invitation already exists for the address.
fn invitation_open(invitation_id: Uuid, expires_at: DateTime<Utc>) -> CoreError {
    let mut extra = serde_json::Map::new();
    extra.insert("invitationId".into(), json!(invitation_id));
    extra.insert("expiresAt".into(), json!(expires_at));
    CoreError::conflict_extra(
        "invitation_open",
        "this e-mail already has a valid open invitation; re-issue it to give it a new link",
        extra,
    )
}

/// The answer to a retry: the invitation as it is now, without a link (the secret was never kept).
async fn replayed_invitation(
    tx: &mut sqlx::PgConnection,
    workspace_id: Uuid,
    receipt: &InvitationReceipt,
) -> Result<Invitation, CoreError> {
    let (email, role, team_id, expires_at, email_status, email_error): (
        String,
        String,
        Option<Uuid>,
        DateTime<Utc>,
        Option<String>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT email_key, role, team_id, expires_at, email_status, email_error
         FROM penfii.workspace_invitations WHERE id = $1 AND workspace_id = $2",
    )
    .bind(receipt.id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(Invitation {
        id: receipt.id,
        workspace_id,
        email,
        role,
        expires_at,
        invite_token: None,
        invite_link: None,
        link_problem: Some(LINK_NOT_RECOVERABLE.to_string()),
        team_id,
        reissued: receipt.reissued,
        email_status: email_status.unwrap_or_else(|| "NOT_CONFIGURED".to_string()),
        email_error,
    })
}

/// A replay has no link because the secret is not kept; re-issuing the invitation gives a new one.
const LINK_NOT_RECOVERABLE: &str = "link_not_recoverable";

/// The delivery state a link starts with: already known without e-mail, decided by the send with it.
fn initial_email_status(mailer: Option<&Mailer>) -> Option<&'static str> {
    mailer.is_none().then_some("NOT_CONFIGURED")
}

#[derive(sqlx::FromRow)]
struct ReissueRow {
    email_key: String,
    role: String,
    team_id: Option<Uuid>,
    accepted_at: Option<DateTime<Utc>>,
    revoked_at: Option<DateTime<Utc>>,
}

fn invite_ttl(limits: &Limits) -> Result<i64, CoreError> {
    limits.invite_ttl_seconds.ok_or_else(|| {
        CoreError::conflict("invite_ttl_unconfigured", "invite ttl is not configured")
    })
}

/// An invitation that has just been written, with the secret that only exists now.
struct Issued {
    id: Uuid,
    workspace_id: Uuid,
    email: String,
    role: String,
    expires_at: DateTime<Utc>,
    token: String,
    token_hash: Vec<u8>,
    team_id: Option<Uuid>,
    reissued: bool,
    /// Who sent it (named in the mail) and the lifetime of the link (told in the mail).
    actor_id: Uuid,
    ttl_seconds: i64,
}

/// The delivery half of an invitation, after its transaction is committed: without e-mail the state
/// is already `NOT_CONFIGURED`; with it the message is sent (one try, bounded by the mailer's
/// timeout) and the outcome is recorded. Nothing here can undo or fail the invitation, and the
/// outcome is written only while the invitation still has the token that was sent, so a link
/// issued in the meantime keeps its own state.
async fn deliver(
    pool: &PgPool,
    mailer: Option<&Mailer>,
    links: &InviteLinks,
    issued: Issued,
) -> Result<Invitation, CoreError> {
    // The link is made from the service address the operator set up, for the mail and for the answer.
    let link = links.link(&issued.token);
    let (email_status, email_error) = match mailer {
        None => ("NOT_CONFIGURED", None),
        Some(mailer) => {
            let outcome = match &link {
                Ok(link) => send_invitation(pool, mailer, &issued, link).await,
                // No mail with a link nobody can open: the invitation stays and says what to set up.
                Err(_) => Err("no usable service address for the link"),
            };
            let (status, error) = match outcome {
                Ok(()) => ("SENT", None),
                Err(reason) => ("FAILED", Some(reason)),
            };
            let recorded = sqlx::query(
                "UPDATE penfii.workspace_invitations
                 SET email_status = $3, email_attempted_at = now(), email_error = $4
                 WHERE id = $1 AND token_hash = $2",
            )
            .bind(issued.id)
            .bind(&issued.token_hash)
            .bind(status)
            .bind(error)
            .execute(pool)
            .await;
            if let Err(error) = recorded {
                tracing::warn!(%error, invitation = %issued.id, "the delivery state of an invitation was not recorded");
            }
            (status, error)
        }
    };
    let (invite_link, link_problem) = match link {
        Ok(link) => (Some(link), None),
        Err(problem) => (None, Some(problem.code().to_string())),
    };
    Ok(Invitation {
        id: issued.id,
        workspace_id: issued.workspace_id,
        email: issued.email,
        role: issued.role,
        expires_at: issued.expires_at,
        invite_token: Some(issued.token),
        invite_link,
        link_problem,
        team_id: issued.team_id,
        reissued: issued.reissued,
        email_status: email_status.to_string(),
        email_error: email_error.map(str::to_string),
    })
}

async fn send_invitation(
    pool: &PgPool,
    mailer: &Mailer,
    issued: &Issued,
    link: &str,
) -> Result<(), &'static str> {
    // What the message names, and its language: the invited person's own when they have an account,
    // else the server's default.
    let (workspace, inviter, locale): (String, String, Option<String>) = sqlx::query_as(
        "SELECT w.name, u.display_name,
                COALESCE(NULLIF((SELECT locale FROM penfii.users WHERE email_key = $3), ''),
                         (SELECT default_locale FROM penfii.instance_settings))
         FROM penfii.workspaces w, penfii.users u
         WHERE w.id = $1 AND u.id = $2",
    )
    .bind(issued.workspace_id)
    .bind(issued.actor_id)
    .bind(&issued.email)
    .fetch_one(pool)
    .await
    .map_err(|_| "the message could not be prepared")?;
    let days = ((issued.ttl_seconds + 86_399) / 86_400).max(1);
    let (subject, body) = crate::mail::invitation_message(
        locale.as_deref().unwrap_or("ko-KR"),
        &workspace,
        &inviter,
        link,
        days,
    );
    mailer.send(&issued.email, &subject, body).await
}

/// What the holder of an invitation link may know before signing in: the invited e-mail, the Workspace
/// and role, and whether that e-mail already has an account (then the person signs in to accept).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationPreview {
    pub email: String,
    pub workspace_name: String,
    pub role: String,
    pub account_exists: bool,
}

pub async fn preview_invitation(
    pool: &PgPool,
    token: &str,
) -> Result<InvitationPreview, CoreError> {
    use sha2::{Digest, Sha256};
    let token_hash = Sha256::digest(token.as_bytes()).to_vec();
    let row: Option<(String, String, String, bool)> = sqlx::query_as(
        "SELECT i.email_key, w.name, i.role,
                EXISTS (SELECT 1 FROM penfii.users u WHERE u.email_key = i.email_key)
         FROM penfii.workspace_invitations i
         JOIN penfii.workspaces w ON w.id = i.workspace_id
         WHERE i.token_hash = $1 AND i.revoked_at IS NULL AND i.accepted_at IS NULL
           AND i.expires_at > now()",
    )
    .bind(&token_hash)
    .fetch_optional(pool)
    .await?;
    let (email, workspace_name, role, account_exists) = row.ok_or(CoreError::NotFound)?;
    Ok(InvitationPreview {
        email,
        workspace_name,
        role,
        account_exists,
    })
}

/// What was worked out about an invitation before its transaction opens: the password checks are
/// Argon2 and must not hold a connection or a row lock. The transaction takes the locks, finds the
/// same rows again and only then uses this; when they changed in between it answers [`Accept::Stale`]
/// and the invitation is prepared again.
struct Prepared {
    /// An open invitation was found for the token.
    invite_seen: bool,
    /// The account of the invited e-mail, as it was read: its id and password hash.
    account: Option<(Uuid, Option<String>)>,
    /// The existing account accepts as itself (its own session, recent for an OWNER/ADMIN role).
    accepted_as_account: bool,
    /// The hash of the new account's password, when there was no account yet.
    new_hash: Option<String>,
}

enum Accept {
    Done(Box<AcceptInvitationResponse>),
    Stale,
}

async fn prepare_acceptance(
    pool: &PgPool,
    token_hash: &[u8],
    password: &str,
    session: Option<&identity::AuthSession>,
) -> Result<Prepared, CoreError> {
    let mut prepared = Prepared {
        invite_seen: false,
        account: None,
        accepted_as_account: false,
        new_hash: None,
    };
    let open: Option<(String, String)> = sqlx::query_as(
        "SELECT email_key, role FROM penfii.workspace_invitations
         WHERE token_hash = $1 AND revoked_at IS NULL AND accepted_at IS NULL AND expires_at > now()",
    )
    .bind(token_hash)
    .fetch_optional(pool)
    .await?;
    let Some((email_key, role)) = open else {
        return Ok(prepared);
    };
    prepared.invite_seen = true;
    let account: Option<(Uuid, Option<chrono::DateTime<Utc>>, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.disabled_at, p.password_hash
         FROM penfii.users u
         LEFT JOIN penfii.password_credentials p ON p.user_id = u.id
         WHERE u.email_key = $1",
    )
    .bind(&email_key)
    .fetch_optional(pool)
    .await?;
    match account {
        Some((id, disabled_at, hash)) => {
            if disabled_at.is_none() {
                // An existing account accepts as itself, signed in: the invitation token alone
                // never is enough, and the password is never checked here (so an invitation link
                // cannot be used to guess it). Only an invitation that grants OWNER or ADMIN asks
                // for a recent authentication; joining as a MEMBER needs just the sign-in.
                prepared.accepted_as_account = match session {
                    Some(session) if session.user.id == id => {
                        if matches!(role.as_str(), "OWNER" | "ADMIN") {
                            identity::require_recent_authentication(pool, session).await?;
                        }
                        true
                    }
                    _ => false,
                };
            }
            prepared.account = Some((id, hash));
        }
        None => {
            identity::validate_new_password(password, &email_key)?;
            prepared.new_hash = Some(identity::hash_password(password).await?);
        }
    }
    Ok(prepared)
}

pub async fn accept_invitation(
    pool: &PgPool,
    token: &str,
    display_name: &str,
    password: &str,
    session: Option<&identity::AuthSession>,
) -> Result<AcceptInvitationResponse, CoreError> {
    let display_name = require_label(display_name, "displayName")?;
    let token_hash = {
        use sha2::{Digest, Sha256};
        Sha256::digest(token.as_bytes()).to_vec()
    };
    // The rows can only change between the preparation and the transaction when the invitation or
    // the account is being changed at the same moment; a few rounds are plenty.
    for _ in 0..3 {
        let prepared = prepare_acceptance(pool, &token_hash, password, session).await?;
        match accept_prepared(pool, &token_hash, &display_name, &prepared).await? {
            Accept::Done(accepted) => return Ok(*accepted),
            Accept::Stale => continue,
        }
    }
    Err(CoreError::Internal(
        "invitation kept changing while it was accepted".into(),
    ))
}

async fn accept_prepared(
    pool: &PgPool,
    token_hash: &[u8],
    display_name: &str,
    prepared: &Prepared,
) -> Result<Accept, CoreError> {
    let display_name = display_name.to_string();
    let mut tx = pool.begin().await?;
    let invite = sqlx::query_as::<_, InviteRow>(
        "SELECT id, workspace_id, email_key, role, team_id, team_name, created_by
         FROM penfii.workspace_invitations
         WHERE token_hash = $1
           AND revoked_at IS NULL
           AND accepted_at IS NULL
           AND expires_at > now()
         FOR UPDATE",
    )
    .bind(token_hash)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(invite) = invite else {
        // Nothing open when this was prepared either: the answer is "not found". Otherwise it was
        // accepted or revoked in between and the preparation is stale.
        return if prepared.invite_seen {
            Ok(Accept::Stale)
        } else {
            Err(CoreError::NotFound)
        };
    };
    if !prepared.invite_seen {
        return Ok(Accept::Stale);
    }

    let existing = sqlx::query_as::<_, ExistingUser>(
        "SELECT u.id, u.email, u.display_name, u.locale, u.time_zone, u.email_verified_at,
                u.disabled_at, p.password_hash, u.job_title, u.status_emoji, u.status_text,
                u.status_clear_at, (u.avatar_object_key IS NOT NULL) AS has_avatar
         FROM penfii.users u
         LEFT JOIN penfii.password_credentials p ON p.user_id = u.id
         WHERE u.email_key = $1
         FOR UPDATE OF u",
    )
    .bind(&invite.email_key)
    .fetch_optional(&mut *tx)
    .await?;

    let user = if let Some(existing) = existing {
        // An existing account accepts as itself, through its own session (see `prepare_acceptance`).
        // The token alone is never enough. A disabled account cannot accept; the answer is the same
        // as for a signed-out request.
        if existing.disabled_at.is_some() {
            return Err(CoreError::conflict(
                "account_exists",
                "account already exists",
            ));
        }
        if prepared.account.as_ref() != Some(&(existing.id, existing.password_hash.clone())) {
            return Ok(Accept::Stale);
        }
        if !prepared.accepted_as_account {
            return Err(CoreError::conflict(
                "account_exists",
                "account already exists",
            ));
        }
        {
            let (status_emoji, status_text, status_clear_at) = identity::shown_status(
                existing.status_emoji,
                existing.status_text,
                existing.status_clear_at,
            );
            User {
                id: existing.id,
                email: existing.email,
                display_name: existing.display_name,
                locale: existing.locale,
                time_zone: existing.time_zone,
                email_verified_at: existing.email_verified_at,
                job_title: existing.job_title.filter(|value| !value.is_empty()),
                status_emoji,
                status_text,
                status_clear_at,
                has_avatar: existing.has_avatar,
            }
        }
    } else {
        let Some(new_hash) = prepared
            .new_hash
            .as_deref()
            .filter(|_| prepared.account.is_none())
        else {
            return Ok(Accept::Stale);
        };
        let user_id = identity::insert_user(
            &mut tx,
            &invite.email_key,
            &invite.email_key,
            &display_name,
            new_hash,
            true,
        )
        .await?;
        identity::plain_user(
            user_id,
            invite.email_key.clone(),
            display_name,
            None,
            None,
            Some(Utc::now()),
        )
    };

    // The shared join rule: a person who was removed earlier comes back with the invited role, an
    // active member keeps theirs (the invitation is still accepted).
    let joined = crate::membership::join_workspace(
        &mut tx,
        invite.workspace_id,
        user.id,
        &invite.role,
        crate::membership::JoinPath::Invitation(invite.id),
    )
    .await?;
    sqlx::query(
        "UPDATE penfii.workspace_invitations
         SET accepted_at = now(), accepted_user_id = $2
         WHERE id = $1",
    )
    .bind(invite.id)
    .bind(user.id)
    .execute(&mut *tx)
    .await?;
    let workspace_id = invite.workspace_id;
    // The Team step is for a person coming into the Workspace by this invitation. An active member
    // (the address became theirs after the invitation was sent) is not placed: Team membership is
    // then a Team manager's decision, not the invitation's. Neither is an inviter who accepts their
    // own invitation into a Team that would make them an admin of a Project they do not administer.
    let skip = if !joined.changed() {
        Some("ALREADY_MEMBER")
    } else if invite.created_by == user.id {
        Some("SELF_PROMOTION")
    } else {
        None
    };
    let team = place_invited_team(
        &mut tx,
        workspace_id,
        user.id,
        invite.id,
        invite.team_id,
        invite.team_name.as_deref(),
        skip,
    )
    .await?;
    tx.commit().await?;
    Ok(Accept::Done(Box::new(AcceptInvitationResponse {
        user,
        workspace_id,
        team,
    })))
}

/// The Team step of an accepted invitation, in the transaction of the Workspace membership: the person
/// joins the Team as `MEMBER` if it exists, is active and belongs to the Workspace; otherwise the Team
/// is skipped and the outcome says why. Joining the Workspace never fails because of it.
///
/// `skip` names a reason the caller already has not to place the person: `ALREADY_MEMBER` always
/// skips an active Team; `SELF_PROMOTION` skips it only when the Team would make the person an admin
/// of a Project they do not administer already (the same rule as adding oneself to a Team).
pub(crate) async fn place_invited_team(
    tx: &mut sqlx::PgConnection,
    workspace_id: Uuid,
    user_id: Uuid,
    invitation_id: Uuid,
    team_id: Option<Uuid>,
    team_name: Option<&str>,
    skip: Option<&'static str>,
) -> Result<Option<penfii_contracts::InvitationTeamOutcome>, CoreError> {
    if team_id.is_none() && team_name.is_none() {
        return Ok(None);
    }
    // Share-locked so an archive running at the same time is ordered before or after this step.
    let team: Option<(Uuid, String, bool)> = match team_id {
        Some(team_id) => {
            sqlx::query_as(
                "SELECT id, name, archived_at IS NOT NULL FROM penfii.teams
                 WHERE id = $1 AND workspace_id = $2 FOR SHARE",
            )
            .bind(team_id)
            .bind(workspace_id)
            .fetch_optional(&mut *tx)
            .await?
        }
        None => None,
    };
    let skip = match (&team, skip) {
        (Some((team_id, _, false)), Some("SELF_PROMOTION")) => {
            let gained =
                crate::project_access::admin_projects_gained_by_team(&mut *tx, *team_id, user_id)
                    .await?;
            (!gained.is_empty()).then_some("SELF_PROMOTION")
        }
        (_, skip) => skip,
    };
    let (status, name) = match &team {
        Some((_, name, false)) => (skip.unwrap_or("JOINED"), name.clone()),
        Some((_, name, true)) => ("ARCHIVED", name.clone()),
        None => ("GONE", team_name.unwrap_or_default().to_string()),
    };
    if let Some((team_id, _, false)) = team.filter(|_| status == "JOINED") {
        sqlx::query(
            "INSERT INTO penfii.team_members (team_id, user_id, role) VALUES ($1, $2, 'MEMBER')
             ON CONFLICT (team_id, user_id) DO NOTHING",
        )
        .bind(team_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        admin::audit(
            &mut *tx,
            workspace_id,
            Some(user_id),
            "team.member_added",
            "TEAM",
            team_id,
            json!({"userId": user_id, "role": "MEMBER", "invitationId": invitation_id}),
        )
        .await?;
    } else {
        admin::audit(
            &mut *tx,
            workspace_id,
            Some(user_id),
            "invitation.team_skipped",
            "INVITATION",
            invitation_id,
            json!({"teamId": team_id, "teamName": name, "reason": status}),
        )
        .await?;
    }
    Ok(Some(penfii_contracts::InvitationTeamOutcome {
        team_id: team_id.filter(|_| status != "GONE"),
        team_name: name,
        status: status.to_string(),
    }))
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
        crate::admin::team_role(&member.role)?;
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
    admin::audit(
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
    admin::audit(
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
        return Err(CoreError::conflict(
            "project_archived",
            "the Project is archived and takes no changes",
        ));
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
        admin::audit(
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
    let mut tx = pool.begin().await?;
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

pub async fn space(pool: &PgPool, user_id: Uuid, workspace_id: Uuid) -> Result<Space, CoreError> {
    let mut tx = pool.begin().await?;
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
                {} AS role
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm
            ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE c.workspace_id = $1 AND {}
         ORDER BY ch.name, ch.id",
        crate::access::CHANNEL_ROLE,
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
    let joined_ids: Vec<Uuid> = channels
        .iter()
        .filter(|channel| {
            channel.role.is_some()
                || (channel.visibility == "PUBLIC" && channel.project_id.is_some())
        })
        .map(|channel| channel.id)
        .chain(dm_ids.iter().copied())
        .collect();
    let sidebar = conversation_sidebar(&mut tx, user_id, &joined_ids, &dm_ids).await?;
    tx.commit().await?;

    let mut team_ids_by_project = std::collections::HashMap::<Uuid, Vec<Uuid>>::new();
    for (project_id, team_id) in links {
        team_ids_by_project
            .entry(project_id)
            .or_default()
            .push(team_id);
    }

    // An archived place takes no new messages, so it has no unread to total: its channels show none, and the sidebar's
    // totals do not count it (its messages stay readable and are marked read as always).
    let archived_projects: std::collections::HashSet<Uuid> = projects
        .iter()
        .filter(|row| row.archived_at.is_some())
        .map(|row| row.id)
        .collect();
    Ok(Space {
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
                let closed = channel.archived_at.is_some()
                    || channel
                        .project_id
                        .is_some_and(|project| archived_projects.contains(&project));
                channel.unread_count = if closed {
                    0
                } else {
                    sidebar.unread.get(&channel.id).copied().unwrap_or(0)
                };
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
                    let preview = sidebar.preview.get(&row.id);
                    DirectMessage {
                        id: row.id,
                        workspace_id: row.workspace_id,
                        user_ids,
                        created_at: row.created_at,
                        last_message_seq: row.last_message_seq,
                        last_change_seq: row.last_change_seq,
                        peers: sidebar.peers.get(&row.id).cloned().unwrap_or_default(),
                        last_message_preview: preview.map(|(text, _)| text.clone()),
                        last_message_at: preview.map(|(_, at)| *at),
                        unread_count: sidebar.unread.get(&row.id).copied().unwrap_or(0),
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
    })
}

struct SidebarFacts {
    unread: std::collections::HashMap<Uuid, i64>,
    preview: std::collections::HashMap<Uuid, (String, DateTime<Utc>)>,
    peers: std::collections::HashMap<Uuid, Vec<penfii_contracts::ConversationPeer>>,
}

async fn conversation_sidebar(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    unread_ids: &[Uuid],
    dm_ids: &[Uuid],
) -> Result<SidebarFacts, CoreError> {
    use penfii_contracts::ConversationPeer;
    let mut unread = std::collections::HashMap::new();
    if !unread_ids.is_empty() {
        let rows = sqlx::query_as::<_, (Uuid, i64)>(
            "SELECT m.conversation_id, count(*)::bigint
             FROM penfii.messages m
             LEFT JOIN penfii.conversation_reads r
               ON r.conversation_id = m.conversation_id AND r.user_id = $2
             WHERE m.conversation_id = ANY($1)
               AND m.thread_root_id IS NULL
               AND m.deleted_at IS NULL
               AND m.author_id <> $2
               AND m.stream_seq > COALESCE(r.manual_unread_from_seq - 1, r.read_through_seq, 0)
             GROUP BY m.conversation_id",
        )
        .bind(unread_ids)
        .bind(user_id)
        .fetch_all(&mut **tx)
        .await?;
        unread.extend(rows);
    }
    let mut preview = std::collections::HashMap::new();
    let mut peers = std::collections::HashMap::new();
    if !dm_ids.is_empty() {
        let rows = sqlx::query_as::<_, (Uuid, Uuid, i64, String, DateTime<Utc>)>(
            "SELECT DISTINCT ON (conversation_id) conversation_id, id, version, body_md, created_at
             FROM penfii.messages
             WHERE conversation_id = ANY($1)
               AND thread_root_id IS NULL
               AND deleted_at IS NULL
             ORDER BY conversation_id, stream_seq DESC",
        )
        .bind(dm_ids)
        .fetch_all(&mut **tx)
        .await?;
        let mut latest = Vec::new();
        for (conversation_id, message_id, version, body, at) in rows {
            let body = crate::restricted::viewer_text(
                tx,
                user_id,
                crate::restricted::Body::new("message", message_id, version),
                &body,
            )
            .await?;
            latest.push((conversation_id, body, at));
        }
        // L23: the people, Tickets and Docs the previews name, looked up once for the list.
        let workspace_id: Option<Uuid> =
            sqlx::query_scalar("SELECT workspace_id FROM penfii.conversations WHERE id = $1")
                .bind(dm_ids[0])
                .fetch_optional(&mut **tx)
                .await?;
        let texts: Vec<&str> = latest.iter().map(|(_, body, _)| body.as_str()).collect();
        let labels = match workspace_id {
            Some(workspace_id) => {
                crate::message_view::Labels::for_bodies(tx, user_id, workspace_id, &texts).await?
            }
            None => crate::message_view::Labels::default(),
        };
        for (conversation_id, body, at) in latest {
            let text = clip(&labels.excerpt(&body, usize::MAX), 80);
            if !text.is_empty() {
                preview.insert(conversation_id, (text, at));
            }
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
            peers
                .entry(conversation_id)
                .or_insert_with(Vec::new)
                .push(ConversationPeer {
                    id,
                    display_name,
                    username,
                });
        }
    }
    Ok(SidebarFacts {
        unread,
        preview,
        peers,
    })
}

/// The one-line preview of a message in the DM list: the plain text of its Markdown (CONTRACT 4.5: syntax removed,
/// a reference shown by its sigil, a hidden one by nothing), cut to `max_chars` characters.
#[cfg(test)]
fn message_preview(markdown: &str, max_chars: usize) -> String {
    clip(&crate::mdderive::excerpt(markdown, usize::MAX), max_chars)
}

/// `text` cut to `max_chars` characters, with `…` when something was cut.
fn clip(text: &str, max_chars: usize) -> String {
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

fn team_from(row: TeamRow) -> Team {
    Team {
        id: row.id,
        workspace_id: row.workspace_id,
        name: row.name,
        archived_at: row.archived_at,
        description: row.description,
        department_id: row.department_id,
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

#[derive(sqlx::FromRow)]
struct InviteRow {
    id: Uuid,
    workspace_id: Uuid,
    email_key: String,
    role: String,
    team_id: Option<Uuid>,
    team_name: Option<String>,
    created_by: Uuid,
}

#[derive(sqlx::FromRow)]
struct ExistingUser {
    id: Uuid,
    email: String,
    display_name: String,
    locale: Option<String>,
    time_zone: Option<String>,
    email_verified_at: Option<DateTime<Utc>>,
    disabled_at: Option<DateTime<Utc>>,
    password_hash: Option<String>,
    job_title: Option<String>,
    status_emoji: Option<String>,
    status_text: Option<String>,
    status_clear_at: Option<DateTime<Utc>>,
    has_avatar: bool,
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
