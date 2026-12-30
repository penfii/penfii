//! Authorization endpoint logic, consent, token endpoint (grant-type registry), revocation,
//! bearer authentication and grants.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Row};
use url::Url;
use uuid::Uuid;

use super::client::{self, Client};
use super::{OAuthConfig, policy, scopes};
use crate::error::CoreError;
use crate::identity::{AuthSession, reauth_required, recently_authenticated};

const REQUEST_TTL_SECONDS: i64 = 600;
const CODE_TTL_SECONDS: i64 = 60;
/// How long after its use a refresh token presented again is taken for the same request sent twice (two at once, or an
/// answer that got lost) and gets the same answer, and how long that answer is kept in memory. Later it is a stolen one.
/// See [`same_answer`].
pub(super) const REFRESH_REPLAY_SECONDS: u64 = 30;
/// How many rotations in a row may be repeated that way. Two who hold the tokens of one family must both present every
/// refresh token to stay in it, so with a copy in use each rotation is repeated, however well it is timed.
const REFRESH_REPLAYS_IN_A_ROW: i32 = 3;

/// An RFC 6749 §5.2 error: `{"error": …, "error_description": …}` with an HTTP status.
#[derive(Debug)]
pub struct OAuthError {
    pub status: u16,
    pub error: &'static str,
    pub description: String,
}

impl OAuthError {
    fn new(status: u16, error: &'static str, description: impl Into<String>) -> Self {
        Self {
            status,
            error,
            description: description.into(),
        }
    }

    fn invalid_grant(description: &str) -> Self {
        Self::new(400, "invalid_grant", description)
    }

    fn invalid_request(description: &str) -> Self {
        Self::new(400, "invalid_request", description)
    }

    /// The request was not carried out and can be sent again.
    pub fn unavailable() -> Self {
        Self::new(503, "temporarily_unavailable", "try again later")
    }

    pub fn body(&self) -> Value {
        json!({"error": self.error, "error_description": self.description})
    }
}

impl From<sqlx::Error> for OAuthError {
    fn from(error: sqlx::Error) -> Self {
        tracing::error!(%error, "oauth database error");
        Self::new(500, "server_error", "internal error")
    }
}

impl From<CoreError> for OAuthError {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::Internal(message) => {
                tracing::error!(%message, "oauth internal error");
                Self::new(500, "server_error", "internal error")
            }
            CoreError::NotFound => Self::new(400, "invalid_client", "unknown client"),
            other => Self::new(400, "invalid_request", format!("{other:?}")),
        }
    }
}

pub fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn digest(value: &str) -> Vec<u8> {
    Sha256::digest(value.as_bytes()).to_vec()
}

// ---------------------------------------------------------------------------------------------
// Authorization endpoint
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
pub struct AuthorizeParams {
    pub response_type: Option<String>,
    pub client_id: Option<String>,
    pub redirect_uri: Option<String>,
    pub state: Option<String>,
    pub code_challenge: Option<String>,
    pub code_challenge_method: Option<String>,
    pub scope: Option<String>,
    pub resource: Option<String>,
}

#[derive(Debug)]
pub enum AuthorizeResult {
    /// Continue in the SPA at `/consent?request=<id>`.
    Consent(Uuid),
    /// The client or redirect URI cannot be trusted: show a Penfii error page, never redirect.
    Page(String),
    /// Redirect back to the client with an error (and `iss`).
    Redirect(String),
}

pub fn redirect_with(
    config: &OAuthConfig,
    redirect_uri: &str,
    state: Option<&str>,
    pairs: &[(&str, &str)],
) -> String {
    let mut url = Url::parse(redirect_uri).expect("validated redirect uri");
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(key, value);
        }
        if let Some(state) = state {
            query.append_pair("state", state);
        }
        query.append_pair("iss", config.issuer());
    }
    url.to_string()
}

/// How many times the sign-in limit of an address one address may start authorizations in the same
/// window.
const AUTHORIZE_PER_ADDRESS_FACTOR: i32 = 4;

/// Validates the whole request server-side and stores it.
pub async fn begin_authorization(
    pool: &PgPool,
    config: &OAuthConfig,
    params: AuthorizeParams,
    lookup: client::Lookup<'_>,
) -> Result<AuthorizeResult, CoreError> {
    // The request is unauthenticated and stores a row: one address cannot make them without bound.
    match crate::identity::check_address(pool, "oauth_authorize", lookup.address).await {
        Ok(()) => {}
        Err(CoreError::RateLimited { .. }) => {
            return Ok(AuthorizeResult::Page(
                "Too many requests from this address. Try again in a few minutes.".into(),
            ));
        }
        Err(error) => return Err(error),
    }
    // A counter of its own (`oauth_authorize_ip`), and a limit of its own: several times the sign-in
    // limit of an address, so people behind one shared address can still connect their apps.
    let authorize_limits = crate::limits::ThrottleLimits {
        address: crate::limits::Bucket {
            max_failures: lookup
                .throttle
                .address
                .max_failures
                .saturating_mul(AUTHORIZE_PER_ADDRESS_FACTOR),
            ..lookup.throttle.address
        },
        ..*lookup.throttle
    };
    crate::identity::record_address_failure(
        pool,
        "oauth_authorize",
        lookup.address,
        &authorize_limits,
    )
    .await?;
    let Some(client_id) = params.client_id.as_deref().filter(|id| !id.is_empty()) else {
        return Ok(AuthorizeResult::Page(
            "The request has no client_id.".into(),
        ));
    };
    let client = match client::resolve(pool, config, client_id, lookup).await {
        Ok(client) => client,
        Err(CoreError::Internal(message)) => return Err(CoreError::Internal(message)),
        Err(error) => {
            // The person sees a plain page (RFC 6749 §4.1.2.1: no redirect to an unknown
            // client); the operator needs the reason.
            let reason = match &error {
                CoreError::Validation(message) => message.as_str(),
                CoreError::NotFound => "unknown or disabled client",
                CoreError::RateLimited { .. } => "too many client lookups from this address",
                _ => "client lookup failed",
            };
            let shown: String = client_id.chars().take(200).collect();
            tracing::warn!(client_id = ?shown, reason, "oauth client refused (invalid_client)");
            return Ok(AuthorizeResult::Page(
                "This application could not be identified.".into(),
            ));
        }
    };
    let redirect_uri = match params.redirect_uri.as_deref() {
        Some(uri) if client::redirect_matches(&client.redirect_uris, uri) => uri.to_string(),
        None if client.redirect_uris.len() == 1 => client.redirect_uris[0].clone(),
        _ => {
            return Ok(AuthorizeResult::Page(
                "The redirect address does not match the application.".into(),
            ));
        }
    };
    let state = params.state.as_deref();
    let fail = |error: &str, description: &str| {
        AuthorizeResult::Redirect(redirect_with(
            config,
            &redirect_uri,
            state,
            &[("error", error), ("error_description", description)],
        ))
    };
    if params.response_type.as_deref() != Some("code") {
        return Ok(fail("unsupported_response_type", "only code is supported"));
    }
    let challenge = params.code_challenge.as_deref().unwrap_or("");
    if params.code_challenge_method.as_deref() != Some("S256")
        || challenge.len() < 43
        || challenge.len() > 128
        || !challenge
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~'))
    {
        return Ok(fail("invalid_request", "PKCE with S256 is required"));
    }
    if let Some(resource) = params.resource.as_deref()
        && resource != config.resource()
    {
        return Ok(fail("invalid_target", "unknown resource"));
    }
    let mut requested = scopes::normalize(params.scope.as_deref().unwrap_or(""));
    if requested.is_empty() {
        requested = scopes::default_request()
            .into_iter()
            .map(str::to_string)
            .collect();
    }
    // Housekeeping: finished requests and codes older than a day.
    let _ = sqlx::query(
        "DELETE FROM penfii.oauth_authorization_requests WHERE expires_at < now() - interval '1 day'",
    )
    .execute(pool)
    .await;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.oauth_authorization_requests
            (id, client_pk, redirect_uri, state, code_challenge, scope_requested, resource, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))",
    )
    .bind(id)
    .bind(client.pk)
    .bind(&redirect_uri)
    .bind(params.state.as_deref())
    .bind(challenge)
    .bind(&requested)
    .bind(config.resource())
    .bind(REQUEST_TTL_SECONDS as f64)
    .execute(pool)
    .await?;
    Ok(AuthorizeResult::Consent(id))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentScope {
    pub scope: String,
    pub high_risk: bool,
    /// Changes data (not `*:read`): shown unchecked until the person ticks it.
    pub change: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentView {
    pub id: Uuid,
    pub client_name: String,
    pub client_id: String,
    /// How the app is known: `cimd` (a metadata document published at `client_id`; `client_host` is
    /// the host that vouches for the name), `dcr` (the app registered itself, nothing verifies the
    /// name it gave) or `preregistered`.
    pub client_kind: String,
    /// The host of the metadata document, for a `cimd` client. The name is the document's own claim;
    /// this is where it was published.
    pub client_host: Option<String>,
    pub redirect_host: String,
    pub loopback: bool,
    pub scopes: Vec<ConsentScope>,
    /// Set when the person already has a grant for this client; approving replaces it.
    pub replaces_existing: bool,
    pub expires_at: DateTime<Utc>,
}

struct RequestRow {
    client: Client,
    redirect_uri: String,
    state: Option<String>,
    code_challenge: String,
    scopes: Vec<String>,
    resource: String,
    expires_at: DateTime<Utc>,
}

/// Loads a pending request for the signed-in user. The first person to load it owns it;
/// anyone else, an expired, consumed or unknown request is `NotFound`.
async fn load_request(
    conn: &mut PgConnection,
    user_id: Uuid,
    request_id: Uuid,
    for_update: bool,
) -> Result<RequestRow, CoreError> {
    let sql = format!(
        "SELECT r.client_pk, r.user_id, r.redirect_uri, r.state, r.code_challenge,
                r.scope_requested, r.resource, r.expires_at,
                c.client_id, c.kind, c.client_name, c.redirect_uris
         FROM penfii.oauth_authorization_requests r
         JOIN penfii.oauth_clients c ON c.id = r.client_pk
         WHERE r.id = $1 AND r.consumed_at IS NULL AND r.expires_at > now() {}",
        if for_update { "FOR UPDATE OF r" } else { "" }
    );
    let row = sqlx::query(&sql)
        .bind(request_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
    let owner: Option<Uuid> = row.try_get("user_id")?;
    match owner {
        Some(owner) if owner != user_id => return Err(CoreError::NotFound),
        Some(_) => {}
        None => {
            sqlx::query(
                "UPDATE penfii.oauth_authorization_requests SET user_id = $2
                 WHERE id = $1 AND user_id IS NULL",
            )
            .bind(request_id)
            .bind(user_id)
            .execute(&mut *conn)
            .await?;
        }
    }
    let uris: Value = row.try_get("redirect_uris")?;
    Ok(RequestRow {
        client: Client {
            pk: row.try_get("client_pk")?,
            client_id: row.try_get("client_id")?,
            kind: row.try_get("kind")?,
            name: row.try_get("client_name")?,
            redirect_uris: uris
                .as_array()
                .map(|all| {
                    all.iter()
                        .filter_map(|uri| uri.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        },
        redirect_uri: row.try_get("redirect_uri")?,
        state: row.try_get("state")?,
        code_challenge: row.try_get("code_challenge")?,
        scopes: row.try_get("scope_requested")?,
        resource: row.try_get("resource")?,
        expires_at: row.try_get("expires_at")?,
    })
}

pub async fn consent_view(
    pool: &PgPool,
    user_id: Uuid,
    request_id: Uuid,
) -> Result<ConsentView, CoreError> {
    let mut conn = pool.acquire().await?;
    let request = load_request(&mut conn, user_id, request_id, false).await?;
    let existing: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.oauth_grants
                        WHERE user_id = $1 AND client_pk = $2 AND revoked_at IS NULL)",
    )
    .bind(user_id)
    .bind(request.client.pk)
    .fetch_one(&mut *conn)
    .await?;
    let host = Url::parse(&request.redirect_uri)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_default();
    Ok(ConsentView {
        id: request_id,
        client_name: request.client.name.clone(),
        client_id: request.client.client_id.clone(),
        client_host: (request.client.kind == "cimd")
            .then(|| {
                Url::parse(&request.client.client_id)
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_string))
            })
            .flatten(),
        client_kind: request.client.kind.clone(),
        redirect_host: host,
        loopback: client::is_loopback_redirect(&request.redirect_uri),
        scopes: request
            .scopes
            .iter()
            .map(|scope| ConsentScope {
                scope: scope.clone(),
                high_risk: scopes::is_high_risk(scope),
                change: scopes::is_change(scope),
            })
            .collect(),
        replaces_existing: existing,
        expires_at: request.expires_at,
    })
}

#[derive(Debug)]
pub enum Decision {
    Approve { scopes: Vec<String> },
    Deny,
}

/// The decision is the only state-changing step. Returns the URL to send the person
/// back to the client with. Consuming the request is atomic.
pub async fn decide(
    pool: &PgPool,
    config: &OAuthConfig,
    session: &AuthSession,
    request_id: Uuid,
    decision: Decision,
) -> Result<String, CoreError> {
    let user_id = session.user.id;
    let mut tx = pool.begin().await?;
    let request = load_request(&mut tx, user_id, request_id, true).await?;
    let consumed = sqlx::query(
        "UPDATE penfii.oauth_authorization_requests SET consumed_at = now()
         WHERE id = $1 AND consumed_at IS NULL",
    )
    .bind(request_id)
    .execute(&mut *tx)
    .await?;
    if consumed.rows_affected() != 1 {
        return Err(CoreError::NotFound);
    }
    let state = request.state.as_deref();
    let chosen = match decision {
        Decision::Deny => {
            tx.commit().await?;
            return Ok(redirect_with(
                config,
                &request.redirect_uri,
                state,
                &[
                    ("error", "access_denied"),
                    ("error_description", "the user denied the request"),
                ],
            ));
        }
        Decision::Approve { scopes } => scopes,
    };
    // The person can remove scopes, never add.
    let granted: Vec<String> = request
        .scopes
        .iter()
        .filter(|scope| chosen.contains(scope))
        .cloned()
        .collect();
    if chosen.iter().any(|scope| !request.scopes.contains(scope)) {
        return Err(CoreError::validation("scope was not requested"));
    }
    if granted.is_empty() {
        return Err(CoreError::validation("select at least one permission"));
    }
    // Destructive and administrative capability needs recent authentication at consent.
    if granted.iter().any(|scope| scopes::is_high_risk(scope)) && !recently_authenticated(session) {
        // The list of ways to authenticate again is read on the pool, so this transaction (which
        // changed nothing that is kept) lets go of its connection first.
        drop(tx);
        return Err(reauth_required(pool, session).await);
    }
    // Whoever ends all access of an account holds its row, and takes it before the grants: the other way round the two
    // could wait for each other. Then the session is looked at again: it may have ended while this waited, and a
    // connection made with it would outlive the end of all others.
    sqlx::query("SELECT 1 FROM penfii.users WHERE id = $1 FOR KEY SHARE")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    let signed_in: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.sessions s JOIN penfii.users u ON u.id = s.user_id
                        WHERE s.id = $1 AND u.id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()
                          AND u.disabled_at IS NULL)",
    )
    .bind(session.id)
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    if !signed_in {
        return Err(CoreError::Unauthenticated);
    }
    // One live grant per (user, client): a new consent replaces it and kills its tokens. The grant's row first, see
    // `lock_family`.
    sqlx::query(
        "SELECT 1 FROM penfii.oauth_grants
         WHERE user_id = $1 AND client_pk = $2 AND revoked_at IS NULL FOR NO KEY UPDATE",
    )
    .bind(user_id)
    .bind(request.client.pk)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now()
         WHERE revoked_at IS NULL AND grant_id IN
            (SELECT id FROM penfii.oauth_grants
             WHERE user_id = $1 AND client_pk = $2 AND revoked_at IS NULL)",
    )
    .bind(user_id)
    .bind(request.client.pk)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE penfii.oauth_grants SET revoked_at = now(), revoked_reason = 'replaced'
         WHERE user_id = $1 AND client_pk = $2 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .bind(request.client.pk)
    .execute(&mut *tx)
    .await?;
    let grant_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.oauth_grants (id, user_id, client_pk, scope) VALUES ($1, $2, $3, $4)",
    )
    .bind(grant_id)
    .bind(user_id)
    .bind(request.client.pk)
    .bind(&granted)
    .execute(&mut *tx)
    .await?;
    let code = random_token("pfc_");
    sqlx::query(
        "INSERT INTO penfii.oauth_codes
            (code_hash, grant_id, client_pk, redirect_uri, code_challenge, resource, scope, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))",
    )
    .bind(digest(&code))
    .bind(grant_id)
    .bind(request.client.pk)
    .bind(&request.redirect_uri)
    .bind(&request.code_challenge)
    .bind(&request.resource)
    .bind(&granted)
    .bind(CODE_TTL_SECONDS as f64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    policy::audit(
        pool,
        policy::AuditRow {
            user_id,
            workspace_id: None,
            action_code: "oauth.grant_created",
            outcome_code: "OK",
            target_kind: "oauth_grant",
            target_id: Some(grant_id),
            command_id: None,
            data: json!({"clientPk": request.client.pk, "clientName": request.client.name, "scopes": granted}),
        },
    )
    .await;
    Ok(redirect_with(
        config,
        &request.redirect_uri,
        state,
        &[("code", code.as_str())],
    ))
}

// ---------------------------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
pub struct TokenRequest {
    pub grant_type: Option<String>,
    pub code: Option<String>,
    pub redirect_uri: Option<String>,
    pub client_id: Option<String>,
    pub code_verifier: Option<String>,
    pub refresh_token: Option<String>,
    pub scope: Option<String>,
    pub resource: Option<String>,
    /// The request carries client authentication (an `Authorization` header, `client_secret` or
    /// `client_assertion`). Every client here uses `none`, so such a request is refused.
    pub client_authentication: bool,
}

/// Without `Debug`: the tokens in it must not reach a log.
#[derive(Clone, Serialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub token_type: &'static str,
    pub expires_in: i64,
    pub refresh_token: String,
    pub scope: String,
}

/// The grant-type registry: an unknown `grant_type` is `unsupported_grant_type`; another grant
/// (for example enterprise-managed authorization) is one more arm.
pub async fn token(
    pool: &PgPool,
    config: &OAuthConfig,
    request: TokenRequest,
) -> Result<TokenResponse, OAuthError> {
    // CIMD §5: a client whose method is `none` that authenticates anyway is `invalid_client`
    // (RFC 6749 §5.2 answers it with 401).
    if request.client_authentication {
        return Err(OAuthError::new(
            401,
            "invalid_client",
            "this server uses no client authentication (token_endpoint_auth_method none)",
        ));
    }
    match request.grant_type.as_deref() {
        Some("authorization_code") => authorization_code_grant(pool, config, request).await,
        Some("refresh_token") => refresh_grant(pool, config, request).await,
        _ => Err(OAuthError::new(
            400,
            "unsupported_grant_type",
            "grant_type must be authorization_code or refresh_token",
        )),
    }
}

fn pkce_matches(verifier: &str, challenge: &str) -> bool {
    if verifier.len() < 43 || verifier.len() > 128 {
        return false;
    }
    let computed = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    // Constant-time comparison.
    computed.len() == challenge.len()
        && computed
            .bytes()
            .zip(challenge.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

async fn authorization_code_grant(
    pool: &PgPool,
    config: &OAuthConfig,
    request: TokenRequest,
) -> Result<TokenResponse, OAuthError> {
    let (Some(code), Some(verifier), Some(client_id), Some(redirect_uri)) = (
        request.code.as_deref(),
        request.code_verifier.as_deref(),
        request.client_id.as_deref(),
        request.redirect_uri.as_deref(),
    ) else {
        return Err(OAuthError::invalid_request(
            "code, code_verifier, client_id and redirect_uri are required",
        ));
    };
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "SELECT k.grant_id, k.client_pk, k.redirect_uri, k.code_challenge, k.resource, k.scope,
                k.expires_at, k.used_at, k.family_id, c.client_id
         FROM penfii.oauth_codes k JOIN penfii.oauth_clients c ON c.id = k.client_pk
         WHERE k.code_hash = $1 FOR UPDATE OF k",
    )
    .bind(digest(code))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| OAuthError::invalid_grant("the code is not valid"))?;
    let used_at: Option<DateTime<Utc>> = row.try_get("used_at")?;
    let grant_id: Uuid = row.try_get("grant_id")?;
    if used_at.is_some() {
        // A second use revokes everything issued from the first.
        let family: Option<Uuid> = row.try_get("family_id")?;
        if let Some(family) = family {
            revoke_family(&mut tx, family).await?;
        }
        tx.commit().await?;
        return Err(OAuthError::invalid_grant("the code was already used"));
    }
    let expires_at: DateTime<Utc> = row.try_get("expires_at")?;
    let stored_client: String = row.try_get("client_id")?;
    let stored_redirect: String = row.try_get("redirect_uri")?;
    let challenge: String = row.try_get("code_challenge")?;
    let resource: String = row.try_get("resource")?;
    // Stored times are judged with the database's clock.
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *tx)
        .await?;
    if expires_at <= now
        || stored_client != client_id
        || stored_redirect != redirect_uri
        || !pkce_matches(verifier, &challenge)
    {
        return Err(OAuthError::invalid_grant("the code is not valid"));
    }
    if let Some(requested) = request.resource.as_deref()
        && requested != resource
    {
        return Err(OAuthError::new(400, "invalid_target", "unknown resource"));
    }
    if !grant_usable(&mut tx, grant_id).await? {
        return Err(OAuthError::invalid_grant("the grant is no longer active"));
    }
    let scope: Vec<String> = row.try_get("scope")?;
    let family = Uuid::new_v4();
    sqlx::query(
        "UPDATE penfii.oauth_codes SET used_at = now(), family_id = $2 WHERE code_hash = $1",
    )
    .bind(digest(code))
    .bind(family)
    .execute(&mut *tx)
    .await?;
    let db_now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *tx)
        .await?;
    let absolute = db_now + config.refresh_absolute_ttl;
    let response = issue_pair(
        &mut tx, config, grant_id, family, &scope, &resource, absolute, None,
    )
    .await?;
    tx.commit().await?;
    Ok(response)
}

async fn grant_usable(conn: &mut PgConnection, grant_id: Uuid) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.oauth_grants g
                        JOIN penfii.users u ON u.id = g.user_id
                        WHERE g.id = $1 AND g.revoked_at IS NULL AND u.disabled_at IS NULL)",
    )
    .bind(grant_id)
    .fetch_one(conn)
    .await
}

/// Whoever changes more than one token of a grant holds the grant's row first: a rotation, a reuse and a revocation that
/// meet follow each other. Without it two of them could wait for each other's tokens, or a revocation could miss the
/// pair that a rotation was just adding.
async fn lock_family(conn: &mut PgConnection, family: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT 1 FROM penfii.oauth_grants
         WHERE id IN (SELECT grant_id FROM penfii.oauth_tokens WHERE family_id = $1)
         ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(family)
    .execute(conn)
    .await?;
    Ok(())
}

/// Revokes every token of a family and says whether there was one left to revoke. A grant left with no token that works
/// is revoked with them: the client can do nothing with it, so it is not a connected application any more.
async fn revoke_family(conn: &mut PgConnection, family: Uuid) -> Result<bool, sqlx::Error> {
    lock_family(&mut *conn, family).await?;
    let revoked = sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now()
         WHERE family_id = $1 AND revoked_at IS NULL",
    )
    .bind(family)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    sqlx::query(
        "UPDATE penfii.oauth_grants g SET revoked_at = now(), revoked_reason = 'tokens_revoked'
         WHERE g.id IN (SELECT grant_id FROM penfii.oauth_tokens WHERE family_id = $1)
           AND g.revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM penfii.oauth_tokens t
                           WHERE t.grant_id = g.id AND t.revoked_at IS NULL)",
    )
    .bind(family)
    .execute(conn)
    .await?;
    Ok(revoked > 0)
}

#[allow(clippy::too_many_arguments)]
async fn issue_pair(
    conn: &mut PgConnection,
    config: &OAuthConfig,
    grant_id: Uuid,
    family: Uuid,
    scope: &[String],
    resource: &str,
    absolute: DateTime<Utc>,
    parent: Option<Uuid>,
) -> Result<TokenResponse, OAuthError> {
    let access = random_token("pfa_");
    let refresh = random_token("pfr_");
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *conn)
        .await?;
    let refresh_expires = (now + config.refresh_idle_ttl).min(absolute);
    let refresh_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.oauth_tokens
            (id, grant_id, family_id, kind, token_hash, scope, resource, expires_at, parent_id)
         VALUES ($1, $2, $3, 'access', $4, $5, $6, $7, $8)",
    )
    .bind(Uuid::new_v4())
    .bind(grant_id)
    .bind(family)
    .bind(digest(&access))
    .bind(scope)
    .bind(resource)
    .bind(now + config.access_ttl)
    .bind(parent)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO penfii.oauth_tokens
            (id, grant_id, family_id, kind, token_hash, scope, resource, expires_at,
             absolute_expires_at, parent_id)
         VALUES ($1, $2, $3, 'refresh', $4, $5, $6, $7, $8, $9)",
    )
    .bind(refresh_id)
    .bind(grant_id)
    .bind(family)
    .bind(digest(&refresh))
    .bind(scope)
    .bind(resource)
    .bind(refresh_expires)
    .bind(absolute)
    .bind(parent)
    .execute(&mut *conn)
    .await?;
    Ok(TokenResponse {
        access_token: access,
        token_type: "Bearer",
        expires_in: config.access_ttl.num_seconds(),
        refresh_token: refresh,
        scope: scope.join(" "),
    })
}

/// The scopes a refresh asks for: it can narrow what the token has, never widen it.
fn refreshed_scope(stored: Vec<String>, asked: Option<&str>) -> Result<Vec<String>, OAuthError> {
    let Some(asked) = asked.filter(|asked| !asked.trim().is_empty()) else {
        return Ok(stored);
    };
    let asked: Vec<&str> = asked.split_whitespace().collect();
    if asked
        .iter()
        .any(|scope| *scope != "offline_access" && !stored.iter().any(|has| has == scope))
    {
        return Err(OAuthError::new(
            400,
            "invalid_scope",
            "scope exceeds the original grant",
        ));
    }
    Ok(stored
        .into_iter()
        .filter(|scope| asked.contains(&scope.as_str()))
        .collect())
}

/// The answer that the used refresh token `parent` got, once more, while it can still be the same request sent twice:
/// used at most [`REFRESH_REPLAY_SECONDS`] ago, the same scopes, what it was exchanged for not used in turn, not revoked
/// and not expired, and not too many rotations in a row repeated. `None`: a reuse. Other scopes are one too: the first
/// request may have been a thief's, and only refusing the second would hide that. So is an answer this process does not
/// have. The pair is the same one, never a second one, so a family has one valid refresh token at any time and a copy of
/// it is found: by the first use after the window, or by [`REFRESH_REPLAYS_IN_A_ROW`] when its holder follows every
/// rotation within it.
///
/// The memory has the answer; whether it may be given, the database says. The caller holds the grant's row, so nothing
/// here changes meanwhile. The request's time is when its transaction began: one that waited for the first answer is not
/// late.
async fn same_answer(
    conn: &mut PgConnection,
    config: &OAuthConfig,
    parent: Uuid,
    family: Uuid,
    scope: Result<Vec<String>, OAuthError>,
) -> Result<Option<TokenResponse>, OAuthError> {
    let (Some(kept), Ok(scope)) = (config.recent.find(family, parent), scope) else {
        return Ok(None);
    };
    let row = sqlx::query(
        "SELECT next.id, next.grant_id, next.replay_run, parent.replay_run + 1 AS run
         FROM penfii.oauth_tokens parent
         JOIN penfii.oauth_tokens next ON next.parent_id = parent.id AND next.family_id = parent.family_id
         JOIN penfii.oauth_tokens access ON access.parent_id = parent.id AND access.family_id = parent.family_id
         WHERE parent.id = $1 AND parent.family_id = $2
           AND parent.used_at >= now() - make_interval(secs => $3) AND parent.replay_run < $4
           AND next.kind = 'refresh' AND next.token_hash = $5 AND next.scope = $6
           AND next.used_at IS NULL AND next.revoked_at IS NULL AND next.expires_at > now()
           AND access.kind = 'access' AND access.token_hash = $7
           AND access.revoked_at IS NULL AND access.expires_at > now()",
    )
    .bind(parent)
    .bind(family)
    .bind(REFRESH_REPLAY_SECONDS as f64)
    .bind(REFRESH_REPLAYS_IN_A_ROW)
    .bind(digest(&kept.refresh_token))
    .bind(scope)
    .bind(digest(&kept.access_token))
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    // The first repeat of this rotation is counted and leaves a trace; more of them add nothing.
    if row.try_get::<i32, _>("replay_run")? == 0 {
        let run: i32 = row.try_get("run")?;
        sqlx::query("UPDATE penfii.oauth_tokens SET replay_run = $2 WHERE id = $1")
            .bind(row.try_get::<Uuid, _>("id")?)
            .bind(run)
            .execute(&mut *conn)
            .await?;
        crate::audit::write(
            &mut *conn,
            crate::audit::Entry {
                workspace_id: None,
                actor: None,
                action: "oauth.refresh_repeated",
                outcome: "OK",
                target_kind: "oauth_grant",
                target_id: Some(row.try_get("grant_id")?),
                command_id: None,
                data: json!({"inARow": run}),
            },
        )
        .await?;
        tracing::warn!(
            in_a_row = run,
            "oauth refresh token sent twice; answered with the same tokens again"
        );
    }
    Ok(Some(kept))
}

async fn refresh_grant(
    pool: &PgPool,
    config: &OAuthConfig,
    request: TokenRequest,
) -> Result<TokenResponse, OAuthError> {
    let (Some(presented), Some(client_id)) = (
        request.refresh_token.as_deref(),
        request.client_id.as_deref(),
    ) else {
        return Err(OAuthError::invalid_request(
            "refresh_token and client_id are required",
        ));
    };
    let mut tx = pool.begin().await?;
    // The grant's row before the token's, see `lock_family`; the statement after it sees what the one before did.
    sqlx::query(
        "SELECT 1 FROM penfii.oauth_grants
         WHERE id = (SELECT grant_id FROM penfii.oauth_tokens WHERE token_hash = $1 AND kind = 'refresh')
         FOR NO KEY UPDATE",
    )
    .bind(digest(presented))
    .execute(&mut *tx)
    .await?;
    let row = sqlx::query(
        "SELECT t.id, t.grant_id, t.family_id, t.scope, t.resource, t.expires_at,
                t.absolute_expires_at, t.used_at, t.revoked_at, c.client_id
         FROM penfii.oauth_tokens t
         JOIN penfii.oauth_grants g ON g.id = t.grant_id
         JOIN penfii.oauth_clients c ON c.id = g.client_pk
         WHERE t.token_hash = $1 AND t.kind = 'refresh' FOR UPDATE OF t",
    )
    .bind(digest(presented))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| OAuthError::invalid_grant("the refresh token is not valid"))?;
    let family: Uuid = row.try_get("family_id")?;
    let used_at: Option<DateTime<Utc>> = row.try_get("used_at")?;
    let revoked_at: Option<DateTime<Utc>> = row.try_get("revoked_at")?;
    let token_id: Uuid = row.try_get("id")?;
    let grant_id: Uuid = row.try_get("grant_id")?;
    let stored_client: String = row.try_get("client_id")?;
    let scope = refreshed_scope(row.try_get("scope")?, request.scope.as_deref());
    if used_at.is_some() {
        if revoked_at.is_none()
            && stored_client == client_id
            && grant_usable(&mut tx, grant_id).await?
            && let Some(response) = same_answer(&mut tx, config, token_id, family, scope).await?
        {
            tx.commit().await?;
            return Ok(response);
        }
        // A used refresh token presented again means a copy exists somewhere.
        // Only what ended something is written down: whoever holds a dead token could fill the log with it.
        if revoke_family(&mut tx, family).await? {
            crate::audit::write(
                &mut *tx,
                crate::audit::Entry {
                    workspace_id: None,
                    actor: None,
                    action: "oauth.refresh_reused",
                    outcome: "OK",
                    target_kind: "oauth_grant",
                    target_id: Some(grant_id),
                    command_id: None,
                    data: json!({}),
                },
            )
            .await?;
        }
        tx.commit().await?;
        config.recent.forget_family(family);
        tracing::warn!(%family, "oauth refresh token reuse; token family revoked");
        return Err(OAuthError::invalid_grant(
            "the refresh token was already used",
        ));
    }
    let expires_at: DateTime<Utc> = row.try_get("expires_at")?;
    let absolute: DateTime<Utc> = row
        .try_get::<Option<DateTime<Utc>>, _>("absolute_expires_at")?
        .unwrap_or(expires_at);
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *tx)
        .await?;
    if revoked_at.is_some()
        || expires_at <= now
        || stored_client != client_id
        || !grant_usable(&mut tx, grant_id).await?
    {
        return Err(OAuthError::invalid_grant("the refresh token is not valid"));
    }
    let scope = scope?;
    let resource: String = row.try_get("resource")?;
    sqlx::query("UPDATE penfii.oauth_tokens SET used_at = now() WHERE id = $1")
        .bind(token_id)
        .execute(&mut *tx)
        .await?;
    // The old access tokens of this family stop working at rotation.
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now()
         WHERE family_id = $1 AND kind = 'access' AND revoked_at IS NULL",
    )
    .bind(family)
    .execute(&mut *tx)
    .await?;
    let response = issue_pair(
        &mut tx,
        config,
        grant_id,
        family,
        &scope,
        &resource,
        absolute,
        Some(token_id),
    )
    .await?;
    // Before the commit: when its answer is lost, or this request is dropped meanwhile, the app asks again.
    let kept = config.recent.keep(family, token_id, response.clone());
    if let Err(error) = tx.commit().await {
        // The database answered with a refusal. After a lost connection nobody knows, and the answer stays: whether it may
        // be given is asked there anyway.
        if error.as_database_error().is_some() {
            config.recent.forget(family, kept);
        }
        return Err(error.into());
    }
    Ok(response)
}

/// RFC 7009: the answer never says whether the token existed. Revoking a refresh token ends its
/// whole family; revoking an access token ends that token.
pub async fn revoke_token(pool: &PgPool, token: &str) -> Result<(), CoreError> {
    let row =
        sqlx::query("SELECT id, kind, family_id FROM penfii.oauth_tokens WHERE token_hash = $1")
            .bind(digest(token))
            .fetch_optional(pool)
            .await?;
    if let Some(row) = row {
        let kind: String = row.try_get("kind")?;
        if kind == "refresh" {
            let family: Uuid = row.try_get("family_id")?;
            let mut tx = pool.begin().await?;
            revoke_family(&mut tx, family).await?;
            tx.commit().await?;
        } else {
            let id: Uuid = row.try_get("id")?;
            sqlx::query("UPDATE penfii.oauth_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL")
                .bind(id)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Bearer authentication (Resource Server)
// ---------------------------------------------------------------------------------------------

/// The person acting through a client. There is no MCP user.
#[derive(Debug, Clone)]
pub struct Principal {
    pub user_id: Uuid,
    pub grant_id: Uuid,
    /// The access token this call was made with (its row, not its value).
    pub token_id: Uuid,
    /// When the access token ends. A stream that outlives a call never outlives this.
    pub expires_at: DateTime<Utc>,
    pub client_pk: Uuid,
    pub client_id: String,
    pub client_name: String,
    pub scopes: Vec<String>,
    pub workspace_filter: Option<Vec<Uuid>>,
}

/// Not expired, not revoked, grant live, user enabled, resource matches. `None` for any
/// failure; the caller answers 401.
pub async fn authenticate_bearer(
    pool: &PgPool,
    config: &OAuthConfig,
    token: &str,
) -> Result<Option<Principal>, CoreError> {
    if !token.starts_with("pfa_") {
        return Ok(None);
    }
    let row = sqlx::query(
        "SELECT t.id, t.scope, t.expires_at, g.id AS grant_id, g.user_id, g.client_pk, g.workspace_ids,
                c.client_id, c.client_name,
                EXTRACT(EPOCH FROM (now() - t.last_used_at))::float8 AS used_age_seconds
         FROM penfii.oauth_tokens t
         JOIN penfii.oauth_grants g ON g.id = t.grant_id
         JOIN penfii.oauth_clients c ON c.id = g.client_pk
         JOIN penfii.users u ON u.id = g.user_id
         WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL
           AND t.expires_at > now() AND g.revoked_at IS NULL AND u.disabled_at IS NULL
           AND t.resource = $2",
    )
    .bind(digest(token))
    .bind(config.resource())
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let token_id: Uuid = row.try_get("id")?;
    let grant_id: Uuid = row.try_get("grant_id")?;
    let used_age: Option<f64> = row.try_get("used_age_seconds")?;
    if used_age.is_none_or(|age| age > 60.0) {
        // One statement for both rows. A row another transaction holds is skipped, not waited for: of requests that
        // come together one writes, and a revocation, which takes the two rows in either order, cannot deadlock with it.
        let _ = sqlx::query(
            "WITH token AS (
                 SELECT id FROM penfii.oauth_tokens
                 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
                 FOR NO KEY UPDATE SKIP LOCKED),
             granted AS (
                 SELECT id FROM penfii.oauth_grants
                 WHERE id = $2 AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
                 FOR NO KEY UPDATE SKIP LOCKED),
             touched AS (
                 UPDATE penfii.oauth_tokens SET last_used_at = now() WHERE id IN (SELECT id FROM token))
             UPDATE penfii.oauth_grants SET last_used_at = now() WHERE id IN (SELECT id FROM granted)",
        )
        .bind(token_id)
        .bind(grant_id)
        .execute(pool)
        .await;
    }
    Ok(Some(Principal {
        user_id: row.try_get("user_id")?,
        grant_id,
        token_id,
        expires_at: row.try_get("expires_at")?,
        client_pk: row.try_get("client_pk")?,
        client_id: row.try_get("client_id")?,
        client_name: row.try_get("client_name")?,
        scopes: row.try_get("scope")?,
        workspace_filter: row.try_get("workspace_ids")?,
    }))
}

/// Whether the access token `token_id` still stands: not expired, not revoked, its grant live and the person's
/// account enabled. The same conditions as [`authenticate_bearer`], asked by row id, so a stream that is open
/// for longer than one request can ask again without holding the token itself.
pub async fn token_still_valid(pool: &PgPool, token_id: Uuid) -> Result<bool, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM penfii.oauth_tokens t
             JOIN penfii.oauth_grants g ON g.id = t.grant_id
             JOIN penfii.users u ON u.id = g.user_id
             WHERE t.id = $1 AND t.kind = 'access' AND t.revoked_at IS NULL
               AND t.expires_at > now() AND g.revoked_at IS NULL AND u.disabled_at IS NULL)",
    )
    .bind(token_id)
    .fetch_one(pool)
    .await?)
}

// ---------------------------------------------------------------------------------------------
// Grants ("connected apps")
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantInfo {
    pub id: Uuid,
    pub client_name: String,
    pub client_id: String,
    pub scopes: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
}

pub async fn list_grants(pool: &PgPool, user_id: Uuid) -> Result<Vec<GrantInfo>, CoreError> {
    let rows = sqlx::query(
        "SELECT g.id, g.scope, g.created_at, g.last_used_at, c.client_name, c.client_id
         FROM penfii.oauth_grants g JOIN penfii.oauth_clients c ON c.id = g.client_pk
         WHERE g.user_id = $1 AND g.revoked_at IS NULL ORDER BY g.created_at DESC",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(GrantInfo {
                id: row.try_get("id")?,
                client_name: row.try_get("client_name")?,
                client_id: row.try_get("client_id")?,
                scopes: row.try_get("scope")?,
                created_at: row.try_get("created_at")?,
                last_used_at: row.try_get("last_used_at")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(Into::into)
}

/// Revokes one grant and, in the same transaction, every token of it.
pub async fn revoke_grant(
    pool: &PgPool,
    user_id: Uuid,
    grant_id: Uuid,
    reason: &str,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let done = sqlx::query(
        "UPDATE penfii.oauth_grants SET revoked_at = now(), revoked_reason = $3
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
    )
    .bind(grant_id)
    .bind(user_id)
    .bind(reason)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() != 1 {
        return Err(CoreError::NotFound);
    }
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now() WHERE grant_id = $1 AND revoked_at IS NULL",
    )
    .bind(grant_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    policy::audit(
        pool,
        policy::AuditRow {
            user_id,
            workspace_id: None,
            action_code: "oauth.grant_revoked",
            outcome_code: "OK",
            target_kind: "oauth_grant",
            target_id: Some(grant_id),
            command_id: None,
            data: json!({"reason": reason}),
        },
    )
    .await;
    Ok(())
}

/// The grants of a person before their tokens, see [`lock_family`].
pub(crate) async fn lock_grants_of(
    conn: &mut PgConnection,
    user_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT 1 FROM penfii.oauth_grants WHERE user_id = $1 AND revoked_at IS NULL
         ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(user_id)
    .execute(conn)
    .await?;
    Ok(())
}

/// "Disconnect all apps": its own action, needs recent authentication at the route.
pub async fn revoke_all_grants(pool: &PgPool, user_id: Uuid) -> Result<u64, CoreError> {
    let mut tx = pool.begin().await?;
    lock_grants_of(&mut tx, user_id).await?;
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND grant_id IN
            (SELECT id FROM penfii.oauth_grants WHERE user_id = $1 AND revoked_at IS NULL)",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    let done = sqlx::query(
        "UPDATE penfii.oauth_grants SET revoked_at = now(), revoked_reason = 'user_all'
         WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    policy::audit(
        pool,
        policy::AuditRow {
            user_id,
            workspace_id: None,
            action_code: "oauth.grants_revoked_all",
            outcome_code: "OK",
            target_kind: "user",
            target_id: Some(user_id),
            command_id: None,
            data: json!({"count": done.rows_affected()}),
        },
    )
    .await;
    Ok(done.rows_affected())
}

// ---------------------------------------------------------------------------------------------
// Dynamic Client Registration (compatibility only)
// ---------------------------------------------------------------------------------------------

/// Public clients only, behind `PENFII_MCP_DCR_ENABLED`, bounded in number and age.
pub async fn register_client(
    pool: &PgPool,
    config: &OAuthConfig,
    body: &Value,
) -> Result<Value, OAuthError> {
    let invalid = |message: &str| OAuthError::new(400, "invalid_client_metadata", message);
    if !config.dcr_enabled {
        return Err(OAuthError::new(
            404,
            "invalid_request",
            "registration is not enabled",
        ));
    }
    let uris: Vec<String> = body
        .get("redirect_uris")
        .and_then(Value::as_array)
        .map(|all| {
            all.iter()
                .filter_map(|uri| uri.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if uris.is_empty() || uris.len() > 10 || !uris.iter().all(|uri| client::valid_redirect_uri(uri))
    {
        return Err(invalid(
            "redirect_uris must be https or loopback http addresses",
        ));
    }
    if let Some(method) = body
        .get("token_endpoint_auth_method")
        .and_then(Value::as_str)
        && method != "none"
    {
        return Err(invalid("only token_endpoint_auth_method none is supported"));
    }
    let name: String = body
        .get("client_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Unnamed application")
        .chars()
        .take(100)
        .collect();
    let recent: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.oauth_clients
         WHERE kind = 'dcr' AND fetched_at > now() - interval '1 hour'",
    )
    .fetch_one(pool)
    .await?;
    if recent >= 100 {
        return Err(OAuthError::new(
            429,
            "temporarily_unavailable",
            "too many registrations",
        ));
    }
    // Unused registrations expire.
    let _ = sqlx::query(
        "DELETE FROM penfii.oauth_clients c WHERE c.kind = 'dcr' AND c.fetched_at < now() - interval '7 days'
           AND NOT EXISTS (SELECT 1 FROM penfii.oauth_grants g WHERE g.client_pk = c.id)
           AND NOT EXISTS (SELECT 1 FROM penfii.oauth_authorization_requests r WHERE r.client_pk = c.id)",
    )
    .execute(pool)
    .await;
    let client_id = random_token("pfi_");
    sqlx::query(
        "INSERT INTO penfii.oauth_clients (id, client_id, kind, client_name, redirect_uris)
         VALUES ($1, $2, 'dcr', $3, $4)",
    )
    .bind(Uuid::new_v4())
    .bind(&client_id)
    .bind(&name)
    .bind(json!(uris))
    .execute(pool)
    .await?;
    Ok(json!({
        "client_id": client_id,
        "client_name": name,
        "redirect_uris": uris,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_s256_check() {
        // RFC 7636 appendix B.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert!(pkce_matches(verifier, challenge));
        assert!(!pkce_matches(
            verifier,
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cX"
        ));
        assert!(!pkce_matches("short", challenge));
    }

    #[test]
    fn tokens_have_scanner_prefixes_and_enough_entropy() {
        let access = random_token("pfa_");
        assert!(access.starts_with("pfa_"));
        assert_eq!(access.len(), 4 + 43);
        assert_ne!(access, random_token("pfa_"));
    }
}
