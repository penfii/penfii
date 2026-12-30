//! Users, passwords, and sessions. No OAuth routes in this slice.

use std::sync::OnceLock;

use argon2::Argon2;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use chrono::{DateTime, Utc};
use penfii_contracts::User;
use rand::RngCore;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::CoreError;
use crate::files::ObjectStore;
use crate::limits::Limits;

mod email_change;
mod external;
pub(crate) mod mfa;
mod password;
pub mod provider;
mod reset;
mod session;
mod throttle;

pub use email_change::{
    PendingEmailChange, confirm as confirm_email_change, operator_set_email,
    pending as pending_email_change, request as request_email_change,
};
pub use external::{
    ATTEMPT_COOKIE_SECONDS, AdminIdentities, CallbackInput, CallbackOutcome, IdentityInfo, Intent,
    ProviderInfo, StartInput, StartedAttempt, admin_identities, admin_set_password, callback,
    list_identities, offered, remove_password, safe_return_to, start, sync_providers,
    unlink_identity,
};

pub use mfa::{
    MfaSetup, MfaStatus, begin_setup as begin_mfa_setup, confirm_setup as confirm_mfa_setup,
    disable as disable_mfa, env_key as mfa_env_key, operator_reset as operator_reset_mfa,
    regenerate_recovery_codes, status as mfa_status,
};
pub use password::{
    MAX_CHARS as PASSWORD_MAX_CHARS, MIN_CHARS as PASSWORD_MIN_CHARS, validate_new_password,
};
pub use reset::{
    admit_request as admit_reset_request, confirm as confirm_password_reset,
    process_request as process_reset_request,
};

pub(crate) use session::reauth_window;
pub use session::{
    AuthSession, SessionInfo, apply_long_session_policy, authenticate_session,
    authenticate_session_background, check_address, end_all_sessions, list_sessions,
    reauth_methods, reauth_window_seconds, reauth_with_password, record_address_failure,
    require_recent_authentication, revoke_other_sessions, revoke_session,
};
pub(crate) use session::{end_sessions, reauth_required, recently_authenticated, replace_session};

#[derive(Debug)]
pub struct LoginResult {
    pub user: User,
    pub token: String,
    pub ttl_seconds: i64,
    /// The person whose session this sign-in replaced.
    pub replaced: Option<Uuid>,
}

#[derive(Debug)]
pub struct BootstrapInput {
    pub email: String,
    pub password: String,
    pub display_name: String,
    pub workspace_name: String,
    pub time_zone: String,
}

#[derive(Debug)]
pub struct BootstrapOutput {
    pub user_id: Uuid,
    pub workspace_id: Uuid,
}

struct LoginRow {
    id: Uuid,
    email: String,
    display_name: String,
    locale: Option<String>,
    time_zone: Option<String>,
    email_verified_at: Option<DateTime<Utc>>,
    disabled_at: Option<DateTime<Utc>>,
    password_hash: Option<String>,
}

pub fn normalize_email(email: &str) -> Result<(String, String), CoreError> {
    let trimmed = email.trim();
    if trimmed.is_empty()
        || trimmed.len() > 320
        || !trimmed.contains('@')
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(CoreError::validation("email is invalid"));
    }
    Ok((trimmed.to_string(), trimmed.to_lowercase()))
}

pub fn require_label(value: &str, field: &str) -> Result<String, CoreError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 200
        || trimmed.chars().any(|ch| ch.is_control())
    {
        return Err(CoreError::validation(format!("{field} is invalid")));
    }
    Ok(trimmed.to_string())
}

/// The shape of a password that is being *checked* (sign-in, re-authentication). A password that
/// is being *set* goes through [`validate_new_password`] instead.
pub fn require_password(password: &str) -> Result<(), CoreError> {
    if password.is_empty() || password.len() > 1024 {
        return Err(CoreError::validation("password is invalid"));
    }
    Ok(())
}

/// One user-level entry (no Workspace) of the audit log for a security event of an account. `data`
/// carries small facts only (a method, a count): never a password, token, code, address or body.
pub(crate) async fn audit_user(
    conn: &mut PgConnection,
    user_id: Uuid,
    actor: Option<Uuid>,
    action: &str,
    outcome: &str,
    data: serde_json::Value,
) -> Result<(), CoreError> {
    crate::audit::write(
        conn,
        crate::audit::Entry {
            actor,
            outcome,
            ..crate::audit::Entry::user(user_id, action, data)
        },
    )
    .await?;
    Ok(())
}

/// Best effort entry for a lock that this attempt found on an existing account (usually the one it has just
/// set). The counters refuse later attempts on a locked key before this runs, so there is about one entry
/// per counter that locks in a lock window: one for the account's counter, and one for each address whose
/// e-mail+address counter locks (another address can still reach this point while only those are locked).
/// Failures of unknown e-mails, and the per-address counter alone, never reach the audit log.
async fn audit_lock_reached(pool: &PgPool, user_id: Uuid, action: &str, keys: &[(&str, &str)]) {
    let mut locked = false;
    for (scope, key) in keys {
        locked |= matches!(
            throttle::check(pool, scope, key).await,
            Err(CoreError::RateLimited { .. })
        );
    }
    if !locked {
        return;
    }
    let result = async {
        let mut conn = pool.acquire().await?;
        audit_user(
            &mut conn,
            user_id,
            None,
            action,
            "DENIED",
            serde_json::json!({}),
        )
        .await
    }
    .await;
    if let Err(error) = result {
        tracing::warn!(?error, "audit entry for a reached lock was not written");
    }
}

pub async fn login(
    pool: &PgPool,
    limits: &Limits,
    email: &str,
    password: &str,
) -> Result<LoginResult, CoreError> {
    login_from(pool, limits, email, password, None, None).await
}

/// `address` feeds the per-address throttle; `device` is a coarse label for the session list.
/// An account with two-step verification on is refused with `MfaRequired` here: use
/// [`login_with_code`], which is the one place that lets such a password sign-in through.
pub async fn login_from(
    pool: &PgPool,
    limits: &Limits,
    email: &str,
    password: &str,
    address: Option<&str>,
    device: Option<&str>,
) -> Result<LoginResult, CoreError> {
    login_with_code(
        pool, limits, email, password, None, false, address, device, None,
    )
    .await
}

/// Sign-in with the account's password and, when the account has two-step verification on, an
/// authenticator or recovery code (`code`). The password is checked on every request, with or without a
/// code, so the code step cannot be reached or tried without it, and a wrong password, a wrong code and an
/// unknown account answer alike (`Unauthenticated`). A right password without the code is `MfaRequired`:
/// it tells whoever holds the password that a code is needed, which is all that a password that works
/// tells anyway. That attempt is taken back from the password counters (it was not a wrong password),
/// but nothing is cleared until the code is right too; code attempts have a counter of their own.
///
/// `keep_signed_in` asks for a long session (see [`crate::LongSession`]); it is only an ask: the
/// session is issued after the password and the code are right, and is an ordinary one when the
/// operator has the feature off.
#[allow(clippy::too_many_arguments)]
pub async fn login_with_code(
    pool: &PgPool,
    limits: &Limits,
    email: &str,
    password: &str,
    code: Option<&str>,
    keep_signed_in: bool,
    address: Option<&str>,
    device: Option<&str>,
    presented: Option<&str>,
) -> Result<LoginResult, CoreError> {
    let lifetime = session_lifetime(limits, keep_signed_in)?;
    let (_, email_key) = normalize_email(email)?;
    require_password(password)?;
    let code = code.map(str::trim).filter(|code| !code.is_empty());
    // Three counters, see `ThrottleLimits`. The attempt is counted in all of them *before* the password
    // is looked at, in one locked transaction (reserve, verify, settle: see `throttle`), so parallel
    // requests cannot all pass a counter that has room for one more, and a locked key answers the same
    // for a right and a wrong password. A request that carries a code is also counted against the
    // account's code counter.
    let pair_key = account_address_key(&email_key, address);
    let throttle_limits = &limits.login_throttle;
    let mut counters = login_counters(&email_key, &pair_key, address, throttle_limits);
    if code.is_some() {
        counters.push(("mfa_login", &email_key, throttle::MFA));
    }
    throttle::admit_or_limited(pool, &counters).await?;

    // The row is read on the pool and no connection is held while the password is hashed: the
    // transaction opens only for the session insert (see the transaction rules in docs/development.md).
    let row = sqlx::query_as::<_, LoginRow>(
        "SELECT u.id, u.email, u.display_name, u.locale, u.time_zone, u.email_verified_at,
                u.disabled_at, p.password_hash
         FROM penfii.users u
         LEFT JOIN penfii.password_credentials p ON p.user_id = u.id
         WHERE u.email_key = $1 AND u.kind = 'HUMAN'",
    )
    .bind(&email_key)
    .fetch_optional(pool)
    .await?;

    let valid = match &row {
        Some(user) if user.disabled_at.is_none() => match user.password_hash.as_deref() {
            Some(hash) => verify_password(password, hash).await,
            None => false,
        },
        _ => {
            verify_dummy(password).await;
            false
        }
    };
    if !valid {
        // Already counted when it was admitted.
        if let Some(user) = row.as_ref().filter(|user| user.disabled_at.is_none()) {
            audit_lock_reached(
                pool,
                user.id,
                "user.login_locked",
                &[("login", &email_key), ("login_account_ip", &pair_key)],
            )
            .await;
        }
        return Err(CoreError::Unauthenticated);
    }
    let user = row.expect("valid login has a user");
    let mfa_enabled = mfa::is_enabled(pool, user.id).await?;
    if mfa_enabled {
        match code {
            None => {
                // The password was right: neither the address nor the account is charged for this
                // attempt (otherwise the right password and then the right code could be refused at
                // the limit), and nothing earlier is cleared until the code is right too.
                if let Some(address) = address {
                    throttle::refund(pool, "login_ip", address, throttle_limits.address).await?;
                }
                throttle::refund(pool, "login", &email_key, throttle_limits.account).await?;
                throttle::refund(
                    pool,
                    "login_account_ip",
                    &pair_key,
                    throttle_limits.account_address,
                )
                .await?;
                return Err(CoreError::MfaRequired);
            }
            Some(code) => {
                if !mfa::verify_and_spend(pool, user.id, code).await? {
                    audit_lock_reached(
                        pool,
                        user.id,
                        "user.mfa_login_locked",
                        &[("mfa_login", &email_key)],
                    )
                    .await;
                    return Err(CoreError::Unauthenticated);
                }
            }
        }
    }
    let mut tx = pool.begin().await?;
    let (token, session_id) =
        insert_session(&mut tx, user.id, lifetime, "password", device, true).await?;
    let replaced = session::replace_session(&mut tx, presented, session_id, user.id).await?;
    let summary = user_from_login(&user);
    audit_user(
        &mut tx,
        user.id,
        Some(user.id),
        "user.login",
        "OK",
        // Whether a second factor was verified for this sign-in, not whether one was sent.
        serde_json::json!({"mfa": mfa_enabled}),
    )
    .await?;
    tx.commit().await?;
    // Settled: a right password (and code) wipes the account's counters; the address is not charged for it.
    throttle::clear(pool, "login", &email_key).await?;
    throttle::clear(pool, "login_account_ip", &pair_key).await?;
    throttle::clear(pool, "mfa_login", &email_key).await?;
    if let Some(address) = address {
        throttle::refund(pool, "login_ip", address, throttle_limits.address).await?;
    }
    Ok(LoginResult {
        user: summary,
        token,
        ttl_seconds: lifetime.cookie_seconds,
        replaced,
    })
}

/// The counters of one sign-in attempt, always in this order (see `throttle::reserve`): the address
/// (when it is known), the e-mail, and the pair. A later step that checks a second factor for the same
/// sign-in uses the same list.
pub(crate) fn login_counters<'a>(
    email_key: &'a str,
    pair_key: &'a str,
    address: Option<&'a str>,
    limits: &crate::limits::ThrottleLimits,
) -> Vec<(&'a str, &'a str, crate::limits::Bucket)> {
    let mut counters = Vec::with_capacity(3);
    if let Some(address) = address {
        counters.push(("login_ip", address, limits.address));
    }
    counters.push(("login", email_key, limits.account));
    counters.push(("login_account_ip", pair_key, limits.account_address));
    counters
}

/// The key of "this e-mail from this address". An unknown address (tests, direct calls) is one
/// shared address, so the small per-account-and-address limit still applies there.
/// Limits authenticated draft conversions independently from sign-in and proof checks.
pub async fn admit_draft_conversion(pool: &PgPool, actor: Uuid) -> Result<(), CoreError> {
    let key = actor.to_string();
    let bucket = crate::limits::Bucket {
        max_failures: 30,
        window_seconds: 60,
    };
    throttle::admit_or_limited(pool, &[("markdown_convert", &key, bucket)]).await
}

fn account_address_key(email_key: &str, address: Option<&str>) -> String {
    format!("{email_key}\n{}", address.unwrap_or("-"))
}

/// The person behind a session token, for a request they made: it counts as activity, so a long
/// session's inactivity window moves (see [`session::touch_session`]).
pub async fn authenticate(pool: &PgPool, token: &str) -> Result<User, CoreError> {
    authenticate_with(pool, token, true).await
}

/// [`authenticate`] for a request the client marked as the page's own background traffic: it is good only
/// while the session is, and does not count as activity (see [`session_is_live`]).
pub async fn authenticate_background(pool: &PgPool, token: &str) -> Result<User, CoreError> {
    authenticate_with(pool, token, false).await
}

/// Whether a session token is still good, without counting as activity. A socket asks this on a
/// timer: such a background check must not keep an idle long session alive.
pub async fn session_is_live(pool: &PgPool, token: &str) -> Result<(), CoreError> {
    authenticate_with(pool, token, false).await.map(|_| ())
}

async fn authenticate_with(pool: &PgPool, token: &str, activity: bool) -> Result<User, CoreError> {
    use sqlx::FromRow;
    let hash = token_hash(token);
    let row = sqlx::query(
        "SELECT u.id, u.email, u.display_name, u.locale, u.time_zone, u.email_verified_at,
                u.job_title, u.status_emoji, u.status_text, u.status_clear_at,
                (u.avatar_object_key IS NOT NULL) AS has_avatar, u.avatar_revision,
                s.id AS session_id,
                (s.absolute_expires_at IS NOT NULL
                 AND (s.last_seen_at IS NULL OR s.last_seen_at < now() - interval '60 seconds')) AS needs_touch
         FROM penfii.sessions s
         JOIN penfii.users u ON u.id = s.user_id
         WHERE s.token_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > now()
           AND u.disabled_at IS NULL",
    )
    .bind(hash)
    .fetch_optional(pool)
    .await?
    .ok_or(CoreError::Unauthenticated)?;
    if activity && row.try_get::<bool, _>("needs_touch")? {
        session::touch_session(pool, row.try_get("session_id")?).await?;
    }
    Ok(user_from_row(UserRow::from_row(&row)?))
}

/// What [`logout`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Logout {
    /// The cookie's session is over. The person, when it was still live until now, so that its sockets can be told.
    Ended(Option<Uuid>),
    /// The cookie is not the session the caller named (someone signed in since, or it is unknown): nothing was
    /// changed and the cookie must be left as it is.
    OtherSession,
}

/// Ends the session of `token` and the Web Push subscription of its browser. With `expected`, only when the
/// token is that session, live or already revoked: a sign-out that could not reach the server is finished later
/// without touching a session made since.
pub async fn logout(
    pool: &PgPool,
    token: &str,
    expected: Option<Uuid>,
) -> Result<Logout, CoreError> {
    let mut tx = pool.begin().await?;
    let found: Option<(Uuid, Uuid, bool)> = sqlx::query_as(
        "SELECT id, user_id, revoked_at IS NULL FROM penfii.sessions WHERE token_hash = $1 FOR UPDATE",
    )
    .bind(token_hash(token))
    .fetch_optional(&mut *tx)
    .await?;
    let Some((session_id, user_id, live)) =
        found.filter(|(id, ..)| expected.is_none_or(|expected| expected == *id))
    else {
        return Ok(match expected {
            Some(_) => Logout::OtherSession,
            None => Logout::Ended(None),
        });
    };
    sqlx::query(
        "UPDATE penfii.sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
    )
    .bind(session_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM penfii.push_subscriptions WHERE session_id = $1")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Logout::Ended(live.then_some(user_id)))
}

pub async fn bootstrap(pool: &PgPool, input: BootstrapInput) -> Result<BootstrapOutput, CoreError> {
    let (email, email_key) = normalize_email(&input.email)?;
    validate_new_password(&input.password, &email)?;
    let display_name = require_label(&input.display_name, "displayName")?;
    let workspace_name = require_label(&input.workspace_name, "workspaceName")?;
    let time_zone = require_label(&input.time_zone, "timeZone")?;
    // Hashed before the transaction opens: no connection is held while Argon2 runs.
    let password_hash = hash_password(&input.password).await?;

    let mut tx = pool.begin().await?;
    sqlx::query("LOCK TABLE penfii.users IN EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.users")
        .fetch_one(&mut *tx)
        .await?;
    if count > 0 {
        return Err(CoreError::conflict(
            "already_bootstrapped",
            "a user already exists",
        ));
    }
    let user_id = insert_user(
        &mut tx,
        &email,
        &email_key,
        &display_name,
        &password_hash,
        true,
    )
    .await?;
    let workspace_id =
        insert_owned_workspace(&mut tx, user_id, &workspace_name, &time_zone).await?;
    tx.commit().await?;
    Ok(BootstrapOutput {
        user_id,
        workspace_id,
    })
}

pub async fn create_account(
    pool: &PgPool,
    input: BootstrapInput,
) -> Result<BootstrapOutput, CoreError> {
    let (email, email_key) = normalize_email(&input.email)?;
    validate_new_password(&input.password, &email)?;
    let display_name = require_label(&input.display_name, "displayName")?;
    let workspace_name = require_label(&input.workspace_name, "workspaceName")?;
    let time_zone = require_label(&input.time_zone, "timeZone")?;
    let password_hash = hash_password(&input.password).await?;

    let mut tx = pool.begin().await?;
    let user_id = insert_user(
        &mut tx,
        &email,
        &email_key,
        &display_name,
        &password_hash,
        true,
    )
    .await?;
    let workspace_id =
        insert_owned_workspace(&mut tx, user_id, &workspace_name, &time_zone).await?;
    tx.commit().await?;
    Ok(BootstrapOutput {
        user_id,
        workspace_id,
    })
}

pub struct ProfileUpdate {
    pub display_name: String,
    pub email: String,
    /// Compatibility: a request that still carries the current password is an inline password
    /// reauthentication. Without it the session must be recently authenticated.
    pub current_password: Option<String>,
    pub new_password: Option<String>,
}

async fn session_email_key(pool: &PgPool, user_id: Uuid) -> Result<String, CoreError> {
    sqlx::query_scalar("SELECT email_key FROM penfii.users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await?
        .ok_or(CoreError::NotFound)
}

pub async fn update_profile(
    pool: &PgPool,
    session: &AuthSession,
    update: ProfileUpdate,
) -> Result<User, CoreError> {
    let user_id = session.user.id;
    let (email, email_key) = normalize_email(&update.email)?;
    let display_name = require_label(&update.display_name, "displayName")?;
    let next_password = match update.new_password.as_deref() {
        Some(password) if !password.is_empty() => {
            validate_new_password(password, &email)?;
            Some(password)
        }
        _ => None,
    };
    // The address is not changed here: a new one is confirmed from the new address first (see
    // `email_change`). The same address, in another letter case, only changes how it is written.
    if email_key != session_email_key(pool, user_id).await? {
        return Err(CoreError::conflict(
            "email_change_requires_verification",
            "a new e-mail address is confirmed from that address first; use the e-mail change request",
        ));
    }
    match update.current_password.as_deref() {
        Some(password) if !password.is_empty() => {
            reauth_with_password(pool, session, password).await?;
        }
        _ => require_recent_authentication(pool, session).await?,
    }
    let next_hash = match next_password {
        Some(password) => Some(hash_password(password).await?),
        None => None,
    };

    let mut tx = pool.begin().await?;
    let updated = sqlx::query(
        "UPDATE penfii.users SET email = $2, email_key = $3, display_name = $4 WHERE id = $1",
    )
    .bind(user_id)
    .bind(&email)
    .bind(&email_key)
    .bind(&display_name)
    .execute(&mut *tx)
    .await;
    if let Err(error) = updated {
        if is_unique(&error) {
            return Err(CoreError::conflict(
                "account_exists",
                "account already exists",
            ));
        }
        return Err(error.into());
    }
    if let Some(password_hash) = next_hash {
        // Setting a password where none exists is part of the same reauthenticated action.
        sqlx::query(
            "INSERT INTO penfii.password_credentials (user_id, password_hash)
             VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET password_hash = $2, changed_at = now()",
        )
        .bind(user_id)
        .bind(password_hash)
        .execute(&mut *tx)
        .await?;
        // A password changed from the profile: this device stays signed in, the other web sessions
        // end (whoever held the old password loses them), and connected apps (MCP) are kept.
        session::end_other_sessions(&mut tx, user_id, session.id).await?;
        audit_user(
            &mut tx,
            user_id,
            Some(user_id),
            "user.password_changed",
            "OK",
            serde_json::json!({"via": "profile"}),
        )
        .await?;
    }
    let row = sqlx::query_as::<_, UserRow>(&format!(
        "SELECT {USER_COLUMNS} FROM penfii.users WHERE id = $1"
    ))
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(user_from_row(row))
}

pub(crate) async fn insert_user(
    conn: &mut PgConnection,
    email: &str,
    email_key: &str,
    display_name: &str,
    password_hash: &str,
    verified: bool,
) -> Result<Uuid, CoreError> {
    let user_id = Uuid::new_v4();
    let inserted = sqlx::query(
        "INSERT INTO penfii.users
            (id, email, email_key, email_verified_at, display_name)
         VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END, $5)",
    )
    .bind(user_id)
    .bind(email)
    .bind(email_key)
    .bind(verified)
    .bind(display_name)
    .execute(&mut *conn)
    .await;
    if let Err(error) = inserted {
        if is_unique(&error) {
            return Err(CoreError::conflict(
                "account_exists",
                "account already exists",
            ));
        }
        return Err(error.into());
    }
    sqlx::query(
        "INSERT INTO penfii.password_credentials (user_id, password_hash)
         VALUES ($1, $2)",
    )
    .bind(user_id)
    .bind(password_hash)
    .execute(&mut *conn)
    .await?;
    Ok(user_id)
}

pub(crate) async fn insert_owned_workspace(
    conn: &mut PgConnection,
    user_id: Uuid,
    name: &str,
    time_zone: &str,
) -> Result<Uuid, CoreError> {
    let workspace_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ($1, $2, $3)")
        .bind(workspace_id)
        .bind(name)
        .bind(time_zone)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO penfii.workspace_members (workspace_id, user_id, role, state)
         VALUES ($1, $2, 'OWNER', 'ACTIVE')",
    )
    .bind(workspace_id)
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("INSERT INTO penfii.workspace_auth_state (workspace_id) VALUES ($1)")
        .bind(workspace_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("INSERT INTO penfii.workspace_graph_state (workspace_id) VALUES ($1)")
        .bind(workspace_id)
        .execute(&mut *conn)
        .await?;
    Ok(workspace_id)
}

// Argon2 takes tens of milliseconds of CPU on purpose, so the async wrappers run it on the blocking
// pool instead of stalling a runtime worker (and every request scheduled on it).

pub(crate) async fn hash_password(password: &str) -> Result<String, CoreError> {
    let password = password.to_owned();
    tokio::task::spawn_blocking(move || argon2_hash(&password))
        .await
        .map_err(|error| CoreError::Internal(error.to_string()))?
}

pub(crate) async fn verify_password(password: &str, encoded: &str) -> bool {
    #[cfg(feature = "test-hooks")]
    hash_gate::pass(password).await;
    let (password, encoded) = (password.to_owned(), encoded.to_owned());
    tokio::task::spawn_blocking(move || argon2_verify(&password, &encoded))
        .await
        .unwrap_or(false)
}

/// Spends the same work as a real check when there is no account, so the answer time does not tell.
async fn verify_dummy(password: &str) {
    #[cfg(feature = "test-hooks")]
    hash_gate::pass(password).await;
    let password = password.to_owned();
    let _ = tokio::task::spawn_blocking(move || argon2_verify(&password, dummy_hash())).await;
}

/// A test controls when a sign-in leaves the password-hash step: a password registered here makes the sign-in that
/// carries it report that it is inside the step and wait there until the test lets it go. Keyed by the password, so
/// tests that run in parallel never meet each other's gate. Only built with the `test-hooks` feature.
#[cfg(feature = "test-hooks")]
pub mod hash_gate {
    use std::collections::HashMap;
    use std::sync::{Arc, LazyLock, Mutex};
    use tokio::sync::Semaphore;

    pub struct Gate {
        entered: Semaphore,
        release: Semaphore,
    }

    static GATES: LazyLock<Mutex<HashMap<String, Arc<Gate>>>> = LazyLock::new(Default::default);

    /// Registers the gate for sign-ins that use `password`.
    pub fn register(password: &str) -> Arc<Gate> {
        let gate = Arc::new(Gate {
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
        });
        GATES
            .lock()
            .unwrap()
            .insert(password.to_owned(), gate.clone());
        gate
    }

    impl Gate {
        /// Resolves once a sign-in is inside the hash step.
        pub async fn entered(&self) {
            self.entered.acquire().await.unwrap().forget();
        }

        /// Lets the waiting sign-in go on.
        pub fn release(&self) {
            self.release.add_permits(1);
        }
    }

    pub(super) async fn pass(password: &str) {
        let gate = GATES.lock().unwrap().get(password).cloned();
        if let Some(gate) = gate {
            gate.entered.add_permits(1);
            gate.release.acquire().await.unwrap().forget();
        }
    }
}

fn argon2_hash(password: &str) -> Result<String, CoreError> {
    let salt = SaltString::generate(&mut rand::rngs::OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| CoreError::Internal(error.to_string()))
}

fn argon2_verify(password: &str, encoded: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(encoded) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

pub(crate) fn new_secret() -> (String, Vec<u8>) {
    let mut raw = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    let token = hex::encode(raw);
    let hash = token_hash(&token);
    (token, hash)
}

pub(crate) fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// How long a new session lives and what its cookie says: the ordinary session (the fixed
/// `PENFII_SESSION_TTL_SECONDS`) or, when the person chose to stay signed in and the operator allows
/// it, a long session (see [`crate::LongSession`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SessionLifetime {
    /// The cookie's `Max-Age`: the ordinary TTL, or the absolute lifetime of a long session.
    pub cookie_seconds: i64,
    /// First `expires_at`: the ordinary TTL, or the inactivity window of a long session.
    pub first_expiry_seconds: i64,
    /// `(absolute lifetime, inactivity window)` of a long session.
    pub long: Option<(i64, i64)>,
}

/// The lifetime of a session issued now. `keep_signed_in` is honoured only while the operator has
/// the feature on, and only for a sign-in (a caller that is not one passes `false`); otherwise the
/// session is the ordinary one, so a remembered choice or a direct API request cannot get a long
/// session from a server that does not offer it.
pub(crate) fn session_lifetime(
    limits: &Limits,
    keep_signed_in: bool,
) -> Result<SessionLifetime, CoreError> {
    let ttl = limits.session_ttl_seconds.ok_or_else(|| {
        CoreError::conflict("session_ttl_unconfigured", "session ttl is not configured")
    })?;
    let long = limits.long_session;
    if keep_signed_in && long.enabled {
        let idle = long.effective_idle_seconds();
        return Ok(SessionLifetime {
            cookie_seconds: long.max_age_seconds,
            first_expiry_seconds: idle,
            long: Some((long.max_age_seconds, idle)),
        });
    }
    Ok(SessionLifetime {
        cookie_seconds: ttl,
        first_expiry_seconds: ttl,
        long: None,
    })
}

pub(crate) async fn insert_session(
    conn: &mut PgConnection,
    user_id: Uuid,
    lifetime: SessionLifetime,
    method: &str,
    device: Option<&str>,
    recently_authenticated: bool,
) -> Result<(String, Uuid), CoreError> {
    let (token, hash) = new_secret();
    let session_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.sessions
            (id, user_id, token_hash, expires_at,
             authenticated_at, last_reauth_at, last_reauth_method, auth_method, last_seen_at,
             device_label, absolute_expires_at, idle_seconds)
         VALUES ($1, $2, $3, now() + make_interval(secs => $4), now(),
                 CASE WHEN $9 THEN now() END, CASE WHEN $9 THEN $5 END, $5, now(), $6,
                 CASE WHEN $7::float8 IS NULL THEN NULL ELSE now() + make_interval(secs => $7) END,
                 $8::int)",
    )
    .bind(session_id)
    .bind(user_id)
    .bind(hash)
    .bind(lifetime.first_expiry_seconds as f64)
    .bind(method)
    .bind(device)
    .bind(lifetime.long.map(|(absolute, _)| absolute as f64))
    .bind(lifetime.long.map(|(_, idle)| idle as i32))
    .bind(recently_authenticated)
    .execute(&mut *conn)
    .await?;
    Ok((token, session_id))
}

const USER_COLUMNS: &str = "id, email, display_name, locale, time_zone, email_verified_at, job_title, status_emoji, status_text, status_clear_at, (avatar_object_key IS NOT NULL) AS has_avatar, avatar_revision";

pub(crate) struct UserRow {
    id: Uuid,
    email: String,
    display_name: String,
    locale: Option<String>,
    time_zone: Option<String>,
    email_verified_at: Option<DateTime<Utc>>,
    job_title: Option<String>,
    status_emoji: Option<String>,
    status_text: Option<String>,
    status_clear_at: Option<DateTime<Utc>>,
    has_avatar: bool,
    avatar_revision: i64,
}

/// A user value with no profile extras. Login answers before the profile columns are read.
pub(crate) fn plain_user(
    id: Uuid,
    email: String,
    display_name: String,
    locale: Option<String>,
    time_zone: Option<String>,
    email_verified_at: Option<DateTime<Utc>>,
) -> User {
    User {
        id,
        email,
        display_name,
        locale,
        time_zone,
        email_verified_at,
        job_title: None,
        status_emoji: None,
        status_text: None,
        status_clear_at: None,
        has_avatar: false,
        avatar_revision: 0,
    }
}

fn user_from_login(row: &LoginRow) -> User {
    plain_user(
        row.id,
        row.email.clone(),
        row.display_name.clone(),
        row.locale.clone(),
        row.time_zone.clone(),
        row.email_verified_at,
    )
}

pub(crate) fn user_from_row(row: UserRow) -> User {
    let (status_emoji, status_text, status_clear_at) =
        shown_status(row.status_emoji, row.status_text, row.status_clear_at);
    User {
        id: row.id,
        email: row.email,
        display_name: row.display_name,
        locale: row.locale,
        time_zone: row.time_zone,
        email_verified_at: row.email_verified_at,
        job_title: row.job_title.filter(|value| !value.is_empty()),
        status_emoji,
        status_text,
        status_clear_at,
        has_avatar: row.has_avatar,
        avatar_revision: row.avatar_revision,
    }
}

/// A status whose clear time has passed is shown as none. The row is left as stored.
pub(crate) fn shown_status(
    emoji: Option<String>,
    text: Option<String>,
    clear_at: Option<DateTime<Utc>>,
) -> (Option<String>, Option<String>, Option<DateTime<Utc>>) {
    if clear_at.is_some_and(|at| at <= Utc::now()) {
        return (None, None, None);
    }
    let emoji = emoji.filter(|value| !value.is_empty());
    let text = text.filter(|value| !value.is_empty());
    if emoji.is_none() && text.is_none() {
        return (None, None, None);
    }
    (emoji, text, clear_at)
}

/// Profile fields that are not credentials. Changing them does not ask for a fresh sign-in.
pub struct PublicProfile {
    pub display_name: String,
    pub job_title: Option<String>,
    pub time_zone: Option<String>,
    pub status_emoji: Option<String>,
    pub status_text: Option<String>,
    pub status_clear_at: Option<DateTime<Utc>>,
}

pub async fn update_public_profile(
    pool: &PgPool,
    user_id: Uuid,
    update: PublicProfile,
) -> Result<User, CoreError> {
    let display_name = require_label(&update.display_name, "displayName")?;
    let job_title = optional_text(update.job_title.as_deref(), "jobTitle", 80)?;
    let time_zone = optional_zone(update.time_zone.as_deref())?;
    let mut status_emoji = optional_text(update.status_emoji.as_deref(), "statusEmoji", 16)?;
    let mut status_text = optional_text(update.status_text.as_deref(), "statusText", 80)?;
    let mut status_clear_at = update.status_clear_at;
    if status_emoji.is_none() && status_text.is_none() {
        status_clear_at = None;
    }
    // An expired clear time is stored as no status, so the row matches what the next read shows.
    if status_clear_at.is_some_and(|at| at <= Utc::now()) {
        status_emoji = None;
        status_text = None;
        status_clear_at = None;
    }
    sqlx::query(
        "UPDATE penfii.users
         SET display_name = $2, job_title = $3, time_zone = $4,
             status_emoji = $5, status_text = $6, status_clear_at = $7
         WHERE id = $1",
    )
    .bind(user_id)
    .bind(&display_name)
    .bind(&job_title)
    .bind(&time_zone)
    .bind(&status_emoji)
    .bind(&status_text)
    .bind(status_clear_at)
    .execute(pool)
    .await?;
    load_user(pool, user_id).await
}

/// The language e-mail and push are written in for this person: their own choice, else the server's default (PFI-358).
pub async fn notification_locale(pool: &PgPool, user_id: Uuid) -> Result<String, CoreError> {
    let locale: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(u.locale, ''), (SELECT default_locale FROM penfii.instance_settings))
         FROM penfii.users u WHERE u.id = $1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .flatten();
    Ok(locale.unwrap_or_else(|| "ko-KR".to_string()))
}

/// Saves the person's language for e-mail and push, and nothing else of the account. The same value again changes
/// nothing. A screen's own language is the browser's and is not read from here.
pub async fn set_locale(
    pool: &PgPool,
    user_id: Uuid,
    locale: &str,
) -> Result<penfii_contracts::MeLocale, CoreError> {
    require_locale(locale)?;
    sqlx::query("UPDATE penfii.users SET locale = $2 WHERE id = $1")
        .bind(user_id)
        .bind(locale)
        .execute(pool)
        .await?;
    Ok(penfii_contracts::MeLocale {
        locale: locale.to_string(),
        // A chosen language is the one used: there is no server default to fall back to.
        notification_locale: locale.to_string(),
    })
}

/// The languages a person can choose.
pub fn require_locale(locale: &str) -> Result<(), CoreError> {
    match locale {
        "ko-KR" | "en-US" => Ok(()),
        _ => Err(CoreError::validation("locale must be ko-KR or en-US")),
    }
}

pub async fn load_user(pool: &PgPool, user_id: Uuid) -> Result<User, CoreError> {
    let row = sqlx::query_as::<_, UserRow>(&format!(
        "SELECT {USER_COLUMNS} FROM penfii.users WHERE id = $1"
    ))
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(user_from_row(row))
}

pub const AVATAR_MAX_BYTES: usize = 512 * 1024;

/// Where one generation of a profile photo lives. A new photo uses the next revision, so a
/// replacement never overwrites the object a reader might still be fetching.
pub fn avatar_object_key(user_id: Uuid, revision: i64) -> String {
    format!("users/{user_id}/avatars/{revision}")
}

pub async fn set_avatar(
    pool: &PgPool,
    store: &ObjectStore,
    user_id: Uuid,
    bytes: bytes::Bytes,
    declared_mime: &str,
) -> Result<(), CoreError> {
    if bytes.is_empty() || bytes.len() > AVATAR_MAX_BYTES {
        return Err(CoreError::rule(
            "avatar_too_large",
            format!(
                "avatar must be an image of at most {} KB",
                AVATAR_MAX_BYTES / 1024
            ),
        ));
    }
    let mime = sniff_image(&bytes)?;
    let declared = declared_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !declared.is_empty()
        && declared != "application/octet-stream"
        && declared != mime
        && declared.starts_with("image/")
    {
        return Err(CoreError::rule(
            "avatar_not_image",
            "the file contents do not match its type",
        ));
    }
    // Two attempts cover one concurrent replacement. A lost race deletes the object it just wrote.
    for _ in 0..2 {
        let current = sqlx::query(
            "SELECT avatar_object_key, avatar_revision FROM penfii.users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_optional(pool)
        .await?
        .ok_or(CoreError::NotFound)?;
        let previous: Option<String> = current.try_get("avatar_object_key")?;
        let revision: i64 = current.try_get("avatar_revision")?;
        let next = revision
            .checked_add(1)
            .ok_or_else(|| CoreError::Internal("avatar revision".into()))?;
        let key = avatar_object_key(user_id, next);
        store.put(&key, bytes.clone()).await?;
        let updated = sqlx::query(
            "UPDATE penfii.users
             SET avatar_object_key = $2, avatar_mime = $3, avatar_revision = $4
             WHERE id = $1 AND avatar_revision = $5",
        )
        .bind(user_id)
        .bind(&key)
        .bind(mime)
        .bind(next)
        .bind(revision)
        .execute(pool)
        .await?;
        if updated.rows_affected() == 1 {
            if let Some(old) = previous.filter(|old| old != &key) {
                // The row no longer names this object. A failed delete leaves an unreferenced
                // generation; the next photo uses a new key, so it cannot be served by mistake.
                let _ = store.delete(&old).await;
            }
            return Ok(());
        }
        let _ = store.delete(&key).await;
    }
    Err(CoreError::conflict(
        "avatar_conflict",
        "the photo was updated at the same time",
    ))
}

pub async fn clear_avatar(
    pool: &PgPool,
    store: &ObjectStore,
    user_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let current = sqlx::query(
        "SELECT avatar_object_key, avatar_revision FROM penfii.users WHERE id = $1 FOR UPDATE",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let previous: Option<String> = current.try_get("avatar_object_key")?;
    let revision: i64 = current.try_get("avatar_revision")?;
    let next = revision
        .checked_add(1)
        .ok_or_else(|| CoreError::Internal("avatar revision".into()))?;
    sqlx::query(
        "UPDATE penfii.users
         SET avatar_object_key = NULL, avatar_mime = NULL, avatar_revision = $2
         WHERE id = $1",
    )
    .bind(user_id)
    .bind(next)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if let Some(old) = previous {
        store.delete(&old).await.map_err(CoreError::Internal)?;
    }
    Ok(())
}

/// Where a person's photo is, and which version it is.
pub struct AvatarRef {
    pub revision: i64,
    key: String,
    pub mime: String,
}

/// The photo of `target`, if the two people share an active workspace, or the caller is asking for their own. It reads
/// nothing from object storage: the bytes are `read_avatar_bytes`, which a caller that already has this version skips.
pub async fn find_avatar(pool: &PgPool, actor: Uuid, target: Uuid) -> Result<AvatarRef, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    if actor != target {
        let shares: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM penfii.workspace_members a
                JOIN penfii.workspace_members b ON b.workspace_id = a.workspace_id
                WHERE a.user_id = $1 AND b.user_id = $2
                  AND a.state = 'ACTIVE' AND b.state = 'ACTIVE'
             )",
        )
        .bind(actor)
        .bind(target)
        .fetch_one(&mut *conn)
        .await?;
        if !shares {
            return Err(CoreError::NotFound);
        }
    }
    let row = sqlx::query(
        "SELECT avatar_object_key, avatar_mime, avatar_revision FROM penfii.users WHERE id = $1",
    )
    .bind(target)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    let key: Option<String> = row.try_get("avatar_object_key")?;
    let mime: Option<String> = row.try_get("avatar_mime")?;
    let (Some(key), Some(mime)) = (key, mime) else {
        return Err(CoreError::NotFound);
    };
    Ok(AvatarRef {
        revision: row.try_get("avatar_revision")?,
        key,
        mime,
    })
}

pub async fn read_avatar_bytes(
    store: &ObjectStore,
    avatar: &AvatarRef,
) -> Result<Vec<u8>, CoreError> {
    match store.get(&avatar.key).await {
        Ok(bytes) if !bytes.is_empty() => Ok(bytes),
        Ok(_) => Err(CoreError::NotFound),
        Err(crate::files::StoreError::Missing(_)) => Err(CoreError::NotFound),
        Err(error) => Err(error.into()),
    }
}

fn optional_text(
    value: Option<&str>,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, CoreError> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.chars().count() > max_chars || value.chars().any(|ch| ch.is_control()) {
        return Err(CoreError::validation(format!("{field} is invalid")));
    }
    Ok(Some(value.to_string()))
}

fn optional_zone(value: Option<&str>) -> Result<Option<String>, CoreError> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let ok = value.chars().count() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '/' | '_' | '+' | '-'));
    if !ok {
        return Err(CoreError::validation("timeZone is invalid"));
    }
    Ok(Some(value.to_string()))
}

pub(crate) fn sniff_image(bytes: &[u8]) -> Result<&'static str, CoreError> {
    let mime = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return Err(CoreError::rule("avatar_not_image", "choose an image file"));
    };
    Ok(mime)
}

fn dummy_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| argon2_hash("penfii-dummy-password").unwrap_or_default())
}

fn is_unique(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if db.is_unique_violation())
}

impl sqlx::FromRow<'_, sqlx::postgres::PgRow> for LoginRow {
    fn from_row(row: &sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(Self {
            id: row.try_get("id")?,
            email: row.try_get("email")?,
            display_name: row.try_get("display_name")?,
            locale: row.try_get("locale")?,
            time_zone: row.try_get("time_zone")?,
            email_verified_at: row.try_get("email_verified_at")?,
            disabled_at: row.try_get("disabled_at")?,
            password_hash: row.try_get("password_hash")?,
        })
    }
}

impl sqlx::FromRow<'_, sqlx::postgres::PgRow> for UserRow {
    fn from_row(row: &sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(Self {
            id: row.try_get("id")?,
            email: row.try_get("email")?,
            display_name: row.try_get("display_name")?,
            locale: row.try_get("locale")?,
            time_zone: row.try_get("time_zone")?,
            email_verified_at: row.try_get("email_verified_at")?,
            job_title: row.try_get("job_title")?,
            status_emoji: row.try_get("status_emoji")?,
            status_text: row.try_get("status_text")?,
            status_clear_at: row.try_get("status_clear_at")?,
            has_avatar: row.try_get("has_avatar")?,
            avatar_revision: row.try_get("avatar_revision")?,
        })
    }
}

#[cfg(test)]
mod hash_tests {
    use super::*;

    /// OWASP Password Storage Cheat Sheet: Argon2id with at least 19 MiB of memory, 2 iterations and
    /// 1 degree of parallelism (or an equivalent trade-off). The library defaults are checked here so a
    /// dependency update that weakens them is noticed.
    #[test]
    fn stored_passwords_use_argon2id_at_or_above_the_owasp_minimum() {
        let stored = argon2_hash("a long enough sample password").unwrap();
        let parsed = PasswordHash::new(&stored).unwrap();
        assert_eq!(parsed.algorithm.as_str(), "argon2id");
        let params = argon2::Params::try_from(&parsed).unwrap();
        assert!(
            params.m_cost() >= 19 * 1024,
            "memory {} KiB",
            params.m_cost()
        );
        assert!(params.t_cost() >= 2, "iterations {}", params.t_cost());
        assert!(params.p_cost() >= 1);
        assert_ne!(
            stored,
            argon2_hash("a long enough sample password").unwrap(),
            "salted"
        );
    }

    #[test]
    fn avatar_bytes_are_accepted_only_when_they_are_a_known_image() {
        assert_eq!(
            sniff_image(&[0xFF, 0xD8, 0xFF, 0x00]).unwrap(),
            "image/jpeg"
        );
        assert_eq!(sniff_image(b"\x89PNG\r\n\x1a\nrest").unwrap(), "image/png");
        assert!(sniff_image(b"not an image").is_err());
        assert!(sniff_image(&[]).is_err());
    }
}
