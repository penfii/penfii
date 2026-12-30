//! Invitations to a Workspace: the only code that writes `workspace_invitations`.

use chrono::{DateTime, Utc};
use penfii_contracts::{Invitation, InvitationSummary};
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

mod accept;
mod delivery;

pub(crate) use accept::place_invited_team;
pub use accept::{InvitationPreview, accept_invitation, preview_invitation};
use delivery::{
    Issued, LINK_NOT_RECOVERABLE, UNRECORDED_AFTER_SECS, deliver, delivery_as_read,
    initial_email_status,
};

use crate::access;
use crate::admin::{self, require_manager};
use crate::audit::audit;
use crate::error::CoreError;
use crate::identity;
use crate::invite_link::InviteLinks;
use crate::limits::Limits;
use crate::mail::Mailer;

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
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor_id).await?;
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
            crate::teams::team_open_for_writes(&mut tx, workspace_id, team_id).await?;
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
                (id, workspace_id, email_key, role, token_hash, expires_at, created_by, team_id, team_name, email_status,
                 email_attempted_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $11 THEN now() END)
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
        .bind(mailer.is_some())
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
    crate::audit::audit(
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
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor_id).await?;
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
             email_attempted_at = CASE WHEN $5 THEN now() END, email_error = NULL
         WHERE id = $1",
    )
    .bind(invitation_id)
    .bind(&token_hash)
    .bind(expires_at)
    .bind(initial_email_status(mailer))
    .bind(mailer.is_some())
    .execute(&mut *tx)
    .await?;
    crate::audit::audit(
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
    let row = sqlx::query(
        "SELECT email_key, role, team_id, expires_at, email_status, email_error,
                email_attempted_at > now() - make_interval(secs => $3) AS email_recent
         FROM penfii.workspace_invitations WHERE id = $1 AND workspace_id = $2",
    )
    .bind(receipt.id)
    .bind(workspace_id)
    .bind(UNRECORDED_AFTER_SECS)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let (email_status, email_error) = delivery_as_read(
        row.try_get("email_status")?,
        row.try_get("email_recent")?,
        row.try_get("email_error")?,
    );
    Ok(Invitation {
        id: receipt.id,
        workspace_id,
        email: row.try_get("email_key")?,
        role: row.try_get("role")?,
        expires_at: row.try_get("expires_at")?,
        invite_token: None,
        invite_link: None,
        link_problem: Some(LINK_NOT_RECOVERABLE.to_string()),
        team_id: row.try_get("team_id")?,
        reissued: receipt.reissued,
        email_status: email_status.unwrap_or_else(|| "NOT_CONFIGURED".to_string()),
        email_error,
    })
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

pub async fn list_invitations(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Vec<InvitationSummary>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    require_manager(&mut conn, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT i.id, i.email_key, i.role, i.expires_at, i.created_at, i.created_by,
                u.display_name AS created_by_name, i.accepted_at, i.revoked_at,
                i.team_id AS invited_team_id, i.email_status, i.email_attempted_at, i.email_error,
                i.email_attempted_at > now() - make_interval(secs => $2) AS email_recent,
                COALESCE(t.name, i.team_name) AS invited_team_name,
                CASE WHEN i.team_id IS NULL AND i.team_name IS NULL THEN NULL
                     WHEN t.id IS NULL THEN 'GONE'
                     WHEN t.archived_at IS NOT NULL THEN 'ARCHIVED'
                     ELSE 'ACTIVE' END AS invited_team_status,
                CASE WHEN i.accepted_at IS NOT NULL THEN 'ACCEPTED'
                     -- Closed at or after its expiry (a new invitation took its place): it ran out.
                     WHEN i.revoked_at IS NOT NULL AND i.revoked_at >= i.expires_at THEN 'EXPIRED'
                     WHEN i.revoked_at IS NOT NULL THEN 'REVOKED'
                     WHEN i.expires_at <= now() THEN 'EXPIRED'
                     ELSE 'PENDING' END AS status
         FROM penfii.workspace_invitations i
         LEFT JOIN penfii.users u ON u.id = i.created_by
         LEFT JOIN penfii.teams t ON t.id = i.team_id
         WHERE i.workspace_id = $1
         ORDER BY i.created_at DESC, i.id DESC
         LIMIT 500",
    )
    .bind(workspace_id)
    .bind(UNRECORDED_AFTER_SECS)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let (email_status, email_error) = delivery_as_read(
                row.try_get("email_status")?,
                row.try_get("email_recent")?,
                row.try_get("email_error")?,
            );
            Ok(InvitationSummary {
                id: row.try_get("id")?,
                email: row.try_get("email_key")?,
                role: row.try_get("role")?,
                status: row.try_get("status")?,
                expires_at: row.try_get("expires_at")?,
                created_at: row.try_get("created_at")?,
                created_by: row.try_get("created_by")?,
                created_by_name: row.try_get("created_by_name")?,
                accepted_at: row.try_get("accepted_at")?,
                revoked_at: row.try_get("revoked_at")?,
                team_id: row.try_get("invited_team_id")?,
                team_name: row.try_get("invited_team_name")?,
                team_status: row.try_get("invited_team_status")?,
                email_status,
                email_attempted_at: row.try_get("email_attempted_at")?,
                email_error,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()
        .map_err(Into::into)
}

/// The role an invitation gives, told only to an owner or admin of the Workspace, who may see invitations at all:
/// anyone else gets `None`, as for an invitation that does not exist, so existence is not revealed.
pub async fn invitation_role(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    invitation_id: Uuid,
) -> Result<Option<String>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let role = access::require_member(&mut conn, workspace_id, actor).await?;
    if role != "OWNER" && role != "ADMIN" {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT role FROM penfii.workspace_invitations WHERE id = $1 AND workspace_id = $2",
    )
    .bind(invitation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// Revokes a pending invitation: its link stops working at once. An owner revokes any; an admin only
/// invitations for plain members. An accepted, expired or already revoked invitation is a conflict.
pub async fn revoke_invitation(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    invitation_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor),
    )
    .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor).await?;
    let row = sqlx::query(
        "SELECT email_key, role, accepted_at, revoked_at, expires_at <= now() AS expired
         FROM penfii.workspace_invitations
         WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
    )
    .bind(invitation_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let role: String = row.try_get("role")?;
    if actor_role != "OWNER" && role != "MEMBER" {
        return Err(CoreError::forbidden(
            "only a workspace owner revokes an invitation for an owner or admin",
        ));
    }
    let accepted: Option<DateTime<Utc>> = row.try_get("accepted_at")?;
    let revoked: Option<DateTime<Utc>> = row.try_get("revoked_at")?;
    let expired: bool = row.try_get("expired")?;
    if accepted.is_some() || revoked.is_some() || expired {
        return Err(CoreError::conflict(
            "invitation_not_pending",
            "only a pending invitation can be revoked",
        ));
    }
    sqlx::query("UPDATE penfii.workspace_invitations SET revoked_at = now() WHERE id = $1")
        .bind(invitation_id)
        .execute(&mut *tx)
        .await?;
    let email: String = row.try_get("email_key")?;
    audit(
        &mut tx,
        workspace_id,
        Some(actor),
        "invitation.revoked",
        "INVITATION",
        invitation_id,
        json!({"email": email, "role": role}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}
