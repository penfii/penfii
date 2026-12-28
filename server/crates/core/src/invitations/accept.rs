//! What the holder of an invitation link can do: look at it and accept it.

use chrono::{DateTime, Utc};
use penfii_contracts::{AcceptInvitationResponse, User};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::CoreError;
use crate::identity::{self, require_label};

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
                u.status_clear_at, (u.avatar_object_key IS NOT NULL) AS has_avatar, u.avatar_revision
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
                avatar_revision: existing.avatar_revision,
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
        crate::audit::audit(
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
        crate::audit::audit(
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
    avatar_revision: i64,
}
