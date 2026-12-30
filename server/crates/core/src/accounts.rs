//! Disabling and enabling accounts, and ending everything an account is signed in to.

use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::admin::{not_self, require_manager, require_owner};
use crate::audit::audit;
use crate::error::CoreError;

/// Owner only. Disabling ends every session, OAuth grant and token of the account at once and blocks
/// sign-in; enabling lets the person sign in again (their Workspace membership is separate).
/// The account must belong to this Workspace and to no other active Workspace, because the switch
/// is instance-wide.
pub async fn set_account_disabled(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    target: Uuid,
    disabled: bool,
) -> Result<bool, CoreError> {
    let mut tx = pool.begin().await?;
    // PFI-334: who asks, before the first lock: the locks of the target's other Workspaces can make this wait, and
    // someone who may not do it must not wait holding this Workspace's. Checked again once it is their turn.
    require_owner(&require_manager(&mut tx, workspace_id, actor).await?)?;
    // The account's other Workspaces too: the switch is instance-wide.
    crate::platform::permission_admin_gate_of_account(&mut tx, target, workspace_id, Some(actor))
        .await?;
    let actor_role = require_manager(&mut tx, workspace_id, actor).await?;
    require_owner(&actor_role)?;
    not_self(actor, target)?;
    let in_workspace: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.workspace_members
                        WHERE workspace_id = $1 AND user_id = $2)",
    )
    .bind(workspace_id)
    .bind(target)
    .fetch_one(&mut *tx)
    .await?;
    if !in_workspace {
        return Err(CoreError::NotFound);
    }
    let other_workspace: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.workspace_members
                        WHERE user_id = $1 AND workspace_id <> $2 AND state = 'ACTIVE')",
    )
    .bind(target)
    .bind(workspace_id)
    .fetch_one(&mut *tx)
    .await?;
    if other_workspace {
        return Err(CoreError::conflict(
            "account_in_other_workspace",
            "the account is also active in another workspace; remove the membership instead",
        ));
    }
    let current: Option<DateTime<Utc>> =
        sqlx::query_scalar("SELECT disabled_at FROM penfii.users WHERE id = $1 FOR UPDATE")
            .bind(target)
            .fetch_one(&mut *tx)
            .await?;
    if current.is_some() == disabled {
        return Ok(false);
    }
    if disabled {
        sqlx::query("UPDATE penfii.users SET disabled_at = now() WHERE id = $1")
            .bind(target)
            .execute(&mut *tx)
            .await?;
        end_all_access(&mut tx, target, "account_disabled").await?;
    } else {
        sqlx::query("UPDATE penfii.users SET disabled_at = NULL WHERE id = $1")
            .bind(target)
            .execute(&mut *tx)
            .await?;
    }
    audit(
        &mut tx,
        workspace_id,
        Some(actor),
        if disabled {
            "user.disabled"
        } else {
            "user.enabled"
        },
        "USER",
        target,
        json!({"userId": target}),
    )
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// `admin-cli user-disable` / `user-enable`: the operator's switch for an account, used when no owner
/// can act (for example the only owner is locked out). Same effect as the owner's switch, logged
/// without an actor in every Workspace the account belongs to.
pub async fn operator_set_account_disabled(
    pool: &PgPool,
    email: &str,
    disabled: bool,
) -> Result<OperatorAccountChange, CoreError> {
    let (_, email_key) = crate::identity::normalize_email(email)?;
    let mut tx = pool.begin().await?;
    // Every Workspace the account belongs to, before the user row is locked (PFI-119: the gate comes before any row lock).
    let memberships: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT wm.workspace_id FROM penfii.workspace_members wm
         JOIN penfii.users u ON u.id = wm.user_id WHERE u.email_key = $1 ORDER BY 1",
    )
    .bind(&email_key)
    .fetch_all(&mut *tx)
    .await?;
    for workspace in memberships {
        crate::platform::permission_admin_gate(
            &mut tx,
            crate::platform::ChangeOf::Workspace(workspace),
            None,
        )
        .await?;
    }
    let user_id: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1 FOR UPDATE")
            .bind(&email_key)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    // What disabling leaves without an admin, asked while the person still counts. It only informs.
    let mut impacts = Vec::new();
    if disabled {
        let already: bool =
            sqlx::query_scalar("SELECT disabled_at IS NOT NULL FROM penfii.users WHERE id = $1")
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await?;
        let workspaces: Vec<(Uuid, String)> = if already {
            Vec::new()
        } else {
            sqlx::query_as(
                "SELECT w.id, w.name FROM penfii.workspace_members m
                 JOIN penfii.workspaces w ON w.id = m.workspace_id
                 WHERE m.user_id = $1 AND m.state = 'ACTIVE' ORDER BY w.created_at, w.id",
            )
            .bind(user_id)
            .fetch_all(&mut *tx)
            .await?
        };
        for (workspace_id, workspace_name) in workspaces {
            let projects =
                crate::project_access::offboarding_impact_in(&mut tx, workspace_id, user_id)
                    .await?;
            let channels = crate::conversation::recovery::offboarding_impact_in(
                &mut tx,
                workspace_id,
                user_id,
            )
            .await?;
            if !projects.is_empty() || !channels.is_empty() {
                impacts.push(WorkspaceImpact {
                    workspace_id,
                    workspace_name,
                    projects,
                    channels,
                });
            }
        }
    }
    if disabled {
        sqlx::query(
            "UPDATE penfii.users SET disabled_at = COALESCE(disabled_at, now()) WHERE id = $1",
        )
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        end_all_access(&mut tx, user_id, "account_disabled").await?;
    } else {
        sqlx::query("UPDATE penfii.users SET disabled_at = NULL WHERE id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
    }
    let workspaces: Vec<Uuid> =
        sqlx::query_scalar("SELECT workspace_id FROM penfii.workspace_members WHERE user_id = $1")
            .bind(user_id)
            .fetch_all(&mut *tx)
            .await?;
    for workspace_id in workspaces {
        audit(
            &mut tx,
            workspace_id,
            None,
            if disabled {
                "user.disabled"
            } else {
                "user.enabled"
            },
            "USER",
            user_id,
            json!({"userId": user_id, "via": "admin-cli"}),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(OperatorAccountChange { user_id, impacts })
}

/// What the operator's switch did, and what disabling left without an admin (nothing is refused).
#[derive(Debug)]
pub struct OperatorAccountChange {
    pub user_id: Uuid,
    pub impacts: Vec<WorkspaceImpact>,
}

/// The Projects and private channels of one Workspace left without their last active direct admin
/// or manager, or without any admin.
#[derive(Debug)]
pub struct WorkspaceImpact {
    pub workspace_id: Uuid,
    pub workspace_name: String,
    pub projects: Vec<crate::project_access::ProjectImpact>,
    /// The private channels left without an active manager.
    pub channels: Vec<crate::conversation::recovery::ChannelImpact>,
}

/// Revokes every session, OAuth grant and token of the user, and removes their push subscriptions (a device that
/// someone else registered must not go on being told what happens). What a disabled account, a password reset
/// (by link or by the operator) and the operator's recovery do: the person signs in and connects again.
/// `reason` is kept on the grants. Enabling the account later brings none of it back (a revoked row is
/// never un-revoked). The caller holds the account's row `FOR UPDATE`: a consent for a new app waits for it.
pub(crate) async fn end_all_access(
    conn: &mut PgConnection,
    user_id: Uuid,
    reason: &str,
) -> Result<(), CoreError> {
    crate::identity::end_sessions(&mut *conn, user_id, None).await?;
    crate::oauth::server::lock_grants_of(&mut *conn, user_id).await?;
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now()
         WHERE revoked_at IS NULL
           AND grant_id IN (SELECT id FROM penfii.oauth_grants WHERE user_id = $1)",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE penfii.oauth_grants SET revoked_at = now(), revoked_reason = $2
         WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
