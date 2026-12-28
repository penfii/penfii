use axum::extract::path::ErrorKind;
use axum::extract::rejection::PathRejection;
use axum::extract::{
    FromRequest, FromRequestParts, MatchedPath, OptionalFromRequestParts, Request,
};
use axum::http::request::Parts;
use futures_util::StreamExt;
use http::HeaderMap;
use penfii_contracts::User;
use penfii_core::{CoreError, identity};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;

/// The body as `serde_json::Value`, for the handlers whose idempotency key is a hash of the body as it came (the
/// conversation commands): the hash needs the document itself, unknown fields and number spellings included, so
/// it cannot be rebuilt from a typed value. Refused like [`Body`] when it is not JSON, is not
/// `Content-Type: application/json`, is too large, or names a key twice in one object.
pub struct RawJson(pub Value);

impl<S> FromRequest<S> for RawJson
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = json_bytes(req, state).await?;
        serde_json::from_slice::<Value>(&bytes)
            .map(Self)
            .map_err(|error| ApiError::validation(format!("invalid json: {error}")))
    }
}

/// The JSON body of a request, read into `T` directly: the bytes are read once into the type, not first into a
/// `serde_json::Value` and then converted. Used by every handler that has no use for the body as JSON text.
///
/// A body is refused with `400 validation` when it is not JSON, is not `Content-Type: application/json`, is
/// too large (the default limit of the `Json` extractor), does not fit `T`, **or names the same key twice in
/// one object, anywhere in it** (inside a free-form value too). A repeated key has no one meaning, and the
/// last one used to win silently.
pub struct Body<T>(pub T);

impl<S, T> FromRequest<S> for Body<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = json_bytes(req, state).await?;
        serde_json::from_slice::<T>(&bytes)
            .map(Body)
            .map_err(|error| ApiError::validation(error.to_string()))
    }
}

/// A JSON body a route does not need: an empty one is the default value; one that is sent is held to the rules of
/// [`Body`] (JSON content type, no repeated key, no unknown field the type refuses).
pub struct OptionalBody<T>(pub T);

impl<S, T> FromRequest<S> for OptionalBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Default,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let (parts, body) = req.into_parts();
        let RawBytes(bytes) =
            RawBytes::from_request(Request::from_parts(parts.clone(), body), state).await?;
        if bytes.is_empty() {
            return Ok(Self(T::default()));
        }
        let req = Request::from_parts(parts, axum::body::Body::from(bytes));
        let bytes = json_bytes(req, state).await?;
        serde_json::from_slice::<T>(&bytes)
            .map(Self)
            .map_err(|error| ApiError::validation(error.to_string()))
    }
}

/// What a request body may weigh when the route says nothing else.
const DEFAULT_BODY_LIMIT: usize = 2 * 1024 * 1024;

/// How much of a refused body is still read and thrown away. An answer given while the sender is still sending
/// closes the connection under it, and a proxy then answers 502 instead of passing the refusal on.
const DRAIN_LIMIT: usize = 32 * 1024 * 1024;

/// A route's own body limit, as a layer on the route.
#[derive(Clone, Copy)]
pub enum BodyLimit {
    Bytes(usize),
    /// The route takes the text of a Doc page or a template: the limit follows [`DocBodyLimit`].
    DocText,
}

/// The body limit of the [`BodyLimit::DocText`] routes, a layer on the whole router.
#[derive(Clone, Copy)]
pub struct DocBodyLimit(pub usize);

impl DocBodyLimit {
    /// Room for a text of the configured size as JSON: a newline or quote takes two bytes for one, and a client that
    /// escapes everything beyond ASCII writes up to three bytes for one; 64 KiB for the other fields.
    pub fn for_text(max_content_bytes: u64) -> Self {
        let max = usize::try_from(max_content_bytes).unwrap_or(usize::MAX);
        Self(
            max.saturating_mul(3)
                .saturating_add(64 * 1024)
                .max(DEFAULT_BODY_LIMIT),
        )
    }
}

/// The whole body of a request within the route's limit; over it, `413 body_too_large`.
pub struct RawBytes(pub axum::body::Bytes);

impl<S> FromRequest<S> for RawBytes
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, _: &S) -> Result<Self, Self::Rejection> {
        let limit = match req.extensions().get::<BodyLimit>() {
            Some(BodyLimit::Bytes(limit)) => *limit,
            Some(BodyLimit::DocText) => req
                .extensions()
                .get::<DocBodyLimit>()
                .map_or(DEFAULT_BODY_LIMIT, |limit| limit.0),
            None => DEFAULT_BODY_LIMIT,
        };
        let mut stream = req.into_body().into_data_stream();
        let mut bytes = Vec::new();
        let mut read = 0usize;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk
                .map_err(|error| ApiError::validation(format!("invalid request body: {error}")))?;
            read = read.saturating_add(chunk.len());
            if read <= limit {
                bytes.extend_from_slice(&chunk);
            } else if read > DRAIN_LIMIT {
                break;
            } else {
                bytes = Vec::new();
            }
        }
        if read > limit {
            return Err(ApiError::coded_with(
                http::StatusCode::PAYLOAD_TOO_LARGE,
                "body_too_large",
                "the request body is too large",
                serde_json::json!({"limitBytes": limit}),
            ));
        }
        Ok(Self(bytes.into()))
    }
}

/// The bytes of a JSON request body, checked to be JSON of the right content type that repeats no key.
async fn json_bytes<S: Send + Sync>(
    req: Request,
    state: &S,
) -> Result<axum::body::Bytes, ApiError> {
    let json = req
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })
        .is_some_and(|mime| {
            mime == "application/json"
                || (mime.starts_with("application/") && mime.ends_with("+json"))
        });
    if !json {
        return Err(ApiError::validation(
            "invalid json: expected `Content-Type: application/json`",
        ));
    }
    let RawBytes(bytes) = RawBytes::from_request(req, state).await?;
    serde_json::from_slice::<NoDuplicateKeys>(&bytes)
        .map_err(|error| ApiError::validation(format!("invalid json: {error}")))?;
    Ok(bytes)
}

/// Walks a JSON document and fails on an object that repeats a key. It keeps nothing but the keys of the object
/// it is in.
pub(crate) struct NoDuplicateKeys;

impl<'de> serde::Deserialize<'de> for NoDuplicateKeys {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(WalkJson)?;
        Ok(Self)
    }
}

struct WalkJson;

impl<'de> serde::de::Visitor<'de> for WalkJson {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("any JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element::<NoDuplicateKeys>()?.is_some() {}
        Ok(())
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut seen = std::collections::HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if seen.contains(&key) {
                return Err(serde::de::Error::custom(format!("duplicate key `{key}`")));
            }
            seen.insert(key);
            map.next_value::<NoDuplicateKeys>()?;
        }
        Ok(())
    }
}

/// A request that still uses a field of the JSON bodies (CONTRACT 6.1) is refused with the new name, never read
/// as the new shape: `renamed: [(old, new)]`.
pub fn refuse_renamed_fields(value: &Value, renamed: &[(&str, &str)]) -> Result<(), ApiError> {
    for (old, new) in renamed {
        if value.get(*old).is_some() {
            return Err(ApiError::coded_with(
                http::StatusCode::BAD_REQUEST,
                "content_field_renamed",
                format!("the field `{old}` is now `{new}` and holds a Markdown string"),
                serde_json::json!({"field": old, "hint": format!("send `{new}` as a Markdown string; see docs/api.md#markdown")}),
            ));
        }
    }
    Ok(())
}

/// A request body type that carries Markdown fields: `RENAMED` lists the old field names its route refuses.
pub trait Renamed {
    const RENAMED: &'static [(&'static str, &'static str)];
}

/// Like [`Body`], for a body whose old JSON text fields were renamed (CONTRACT 6.1): the old name is refused with
/// `content_field_renamed` before the body is read into `T`.
pub struct MdBody<T>(pub T);

impl<S, T> FromRequest<S> for MdBody<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Renamed,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let RawJson(value) = RawJson::from_request(req, state).await?;
        refuse_renamed_fields(&value, T::RENAMED)?;
        parse(value).map(MdBody)
    }
}

/// Refuses a key that `known` does not have, for a body whose type is also read where other keys are expected (an MCP
/// tool hands it all of its arguments), so the type itself cannot refuse them.
pub fn refuse_unknown_keys(value: &Value, known: &impl serde::Serialize) -> Result<(), ApiError> {
    let known =
        serde_json::to_value(known).map_err(|error| CoreError::Internal(error.to_string()))?;
    for key in value.as_object().into_iter().flat_map(|map| map.keys()) {
        if known.get(key).is_none() {
            return Err(ApiError::validation(format!("unknown field `{key}`")));
        }
    }
    Ok(())
}

pub fn parse<T: DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|error| ApiError::validation(error.to_string()))
}

/// Keeps "field omitted" (leave as is) apart from `null` (clear the value), which a plain
/// `Option<Option<T>>` would both read as omitted. Use with `#[serde(default, deserialize_with)]`.
pub fn present_or_null<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    <Option<T> as serde::Deserialize>::deserialize(deserializer).map(Some)
}

pub fn idempotency_key(headers: &HeaderMap) -> Result<String, ApiError> {
    let Some(value) = headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
    else {
        return Err(ApiError::validation("Idempotency-Key is required"));
    };
    let value = value.trim();
    if value.is_empty() || value.len() > 200 {
        return Err(ApiError::validation("Idempotency-Key is required"));
    }
    Ok(value.to_string())
}

/// An `Idempotency-Key` a route accepts but does not require: absent is `None`, present must be valid.
pub fn optional_idempotency_key(headers: &HeaderMap) -> Result<Option<String>, ApiError> {
    if headers.contains_key("idempotency-key") {
        idempotency_key(headers).map(Some)
    } else {
        Ok(None)
    }
}

/// The cookie that ties an external sign-in attempt to the browser that started it. It is only sent to
/// the sign-in endpoints (`Path=/v1/auth`), lives as long as the attempt, and is `Lax` so that the
/// provider's redirect back (a top-level GET) carries it.
pub const AUTH_BINDING_COOKIE: &str = "penfii_auth_bind";

pub fn auth_binding_cookie(value: &str, max_age: i64, secure: bool) -> String {
    let mut cookie = format!(
        "{AUTH_BINDING_COOKIE}={value}; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age={max_age}"
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

pub fn auth_binding(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(http::header::COOKIE)?.to_str().ok()?;
    let prefix = format!("{AUTH_BINDING_COOKIE}=");
    raw.split(';')
        .filter_map(|part| part.trim().strip_prefix(prefix.as_str()))
        .find(|value| !value.is_empty())
        .map(str::to_string)
}

pub fn session_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(http::header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(token) = part.strip_prefix("penfii_session=")
            && !token.is_empty()
        {
            return Some(token.to_string());
        }
    }
    None
}

/// The web client marks the requests the page makes by itself (a timer, a refresh nobody asked for) with
/// `X-Penfii-Background`. They are answered like any other, but do not count as activity of the person, so
/// they cannot keep a long ("keep me signed in") session alive. A request without the header is activity.
fn is_background(headers: &HeaderMap) -> bool {
    headers.contains_key("x-penfii-background")
}

async fn current_user(state: &AppState, headers: &HeaderMap) -> Result<User, ApiError> {
    let token = session_token(headers).ok_or(CoreError::Unauthenticated)?;
    Ok(if is_background(headers) {
        identity::authenticate_background(&state.pool, &token).await?
    } else {
        identity::authenticate(&state.pool, &token).await?
    })
}

async fn current_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<identity::AuthSession, ApiError> {
    let token = session_token(headers).ok_or(CoreError::Unauthenticated)?;
    Ok(if is_background(headers) {
        identity::authenticate_session_background(&state.pool, &token).await?
    } else {
        identity::authenticate_session(&state.pool, &token).await?
    })
}

// Session extractors. A handler that takes one of these requires a signed-in session: without a
// cookie, or with an expired or revoked one, it answers `401 unauthenticated` before the request
// body is read. Public handlers take none (or `Option<Session>`). The live sockets put
// `origin::AllowedOrigin` in front, so a foreign origin is refused before the cookie is looked at.

/// The signed-in person's id.
pub struct Actor(pub Uuid);

impl FromRequestParts<AppState> for Actor {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let user = current_user(state, &parts.headers).await?.id;
        crate::turns::enter(parts, user).await?;
        Ok(Self(user))
    }
}

/// The signed-in person's profile for opening a live socket. Opening or reopening one is the page's doing (a
/// reconnect after a dropped network, a restarted server), not the person's: it is answered like any request but does
/// not count as activity, so it cannot keep a long session alive. The browser cannot add the background header to a
/// socket upgrade, so this extractor always takes it as one.
pub struct SocketUser(pub User);

impl FromRequestParts<AppState> for SocketUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let token = session_token(&parts.headers).ok_or(CoreError::Unauthenticated)?;
        Ok(Self(
            identity::authenticate_background(&state.pool, &token).await?,
        ))
    }
}

/// [`SocketUser`] when only the id is needed.
pub struct SocketActor(pub Uuid);

impl FromRequestParts<AppState> for SocketActor {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        Ok(Self(
            SocketUser::from_request_parts(parts, state).await?.0.id,
        ))
    }
}

/// The signed-in session itself, for routes that look at how or when it signed in.
pub struct Session(pub identity::AuthSession);

impl FromRequestParts<AppState> for Session {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let session = current_session(state, &parts.headers).await?;
        crate::turns::enter(parts, session.user.id).await?;
        Ok(Self(session))
    }
}

/// `Option<Session>`: no cookie or a dead one is `None`; any other failure is still an error.
impl OptionalFromRequestParts<AppState> for Session {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Option<Self>, ApiError> {
        let Some(token) = session_token(&parts.headers) else {
            return Ok(None);
        };
        let found = if is_background(&parts.headers) {
            identity::authenticate_session_background(&state.pool, &token).await
        } else {
            identity::authenticate_session(&state.pool, &token).await
        };
        match found {
            Ok(session) => {
                crate::turns::enter(parts, session.user.id).await?;
                Ok(Some(Self(session)))
            }
            Err(CoreError::Unauthenticated) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}

/// The person's id, after checking that they signed in recently (`403 reauth_required`
/// otherwise). For destructive administration.
pub struct RecentActor(pub Uuid);

impl FromRequestParts<AppState> for RecentActor {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let session = current_session(state, &parts.headers).await?;
        identity::require_recent_authentication(&state.pool, &session).await?;
        crate::turns::enter(parts, session.user.id).await?;
        Ok(Self(session.user.id))
    }
}

pub fn session_cookie(token: &str, max_age: i64, secure: bool) -> String {
    let mut value =
        format!("penfii_session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}");
    if secure {
        value.push_str("; Secure");
    }
    value
}

pub fn clear_cookie(secure: bool) -> String {
    session_cookie("", 0, secure)
}

/// `axum::extract::Query`, refused like every other input: `400 validation` naming the parameter.
pub struct Q<T>(pub T);

#[allow(clippy::disallowed_types)]
impl<S, T> FromRequestParts<S> for Q<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match axum::extract::Query::<T>::from_request_parts(parts, state).await {
            Ok(axum::extract::Query(value)) => Ok(Self(value)),
            Err(error) => Err(ApiError::validation(query_message(&error.body_text()))),
        }
    }
}

/// Names the query parameter that was refused and nothing else: the rest of the rejection is the deserializer's
/// own sentence. It reads `…: missing field `name``, or `…: name: <why>`.
fn query_message(rejection: &str) -> String {
    let detail = rejection
        .split_once(": ")
        .map_or(rejection, |(_, detail)| detail);
    if let Some(name) = detail
        .strip_prefix("missing field `")
        .and_then(|rest| rest.split('`').next())
    {
        return format!("the query parameter `{name}` is required");
    }
    match detail.split_once(": ") {
        Some((name, _))
            if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') =>
        {
            format!("invalid query parameter `{name}`")
        }
        _ => "invalid query string".to_string(),
    }
}

/// The name of the `index`th parameter of the route that matched, for a tuple of parameters.
fn parameter_at(parts: &Parts, index: usize) -> Option<String> {
    parts
        .extensions
        .get::<MatchedPath>()?
        .as_str()
        .split('/')
        .filter_map(|segment| segment.strip_prefix('{')?.strip_suffix('}'))
        .nth(index)
        .map(str::to_string)
}

/// `axum::extract::Path`, refusing a value that does not fit with `400 validation` like any other bad input,
/// not with the framework's `text/plain` sentence.
pub struct Path<T>(pub T);

// The one place that may name axum's extractor: it is what this one wraps.
#[allow(clippy::disallowed_types)]
impl<S, T> FromRequestParts<S> for Path<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match <axum::extract::Path<T> as FromRequestParts<S>>::from_request_parts(parts, state)
            .await
        {
            Ok(axum::extract::Path(value)) => Ok(Self(value)),
            Err(PathRejection::FailedToDeserializePathParams(error)) => {
                Err(ApiError::validation(match error.kind() {
                    ErrorKind::ParseErrorAtKey { key, .. }
                    | ErrorKind::InvalidUtf8InPathParam { key }
                    | ErrorKind::DeserializeError { key, .. } => {
                        format!("invalid path parameter `{key}`")
                    }
                    ErrorKind::ParseErrorAtIndex { index, .. } => parameter_at(parts, *index)
                        .map_or_else(
                            || "invalid path parameter".to_string(),
                            |name| format!("invalid path parameter `{name}`"),
                        ),
                    _ => "invalid path parameter".to_string(),
                }))
            }
            // The route and its handler disagree about the parameters: the server's mistake, not the caller's.
            Err(error) => Err(CoreError::Internal(error.body_text()).into()),
        }
    }
}

type Ranges = Vec<(std::net::IpAddr, u8)>;

/// What `PENFII_TRUSTED_PROXIES` means when it is not set: only a proxy on the same machine.
/// Anything else (a reverse proxy in another container, a load balancer) has to be named.
const DEFAULT_TRUSTED_PROXIES: &str = "127.0.0.0/8,::1/128";

/// Parses comma-separated CIDRs (a bare address means one host). An empty value trusts nobody.
/// A malformed entry is an error, not something to skip: a typo would silently change who may
/// set `X-Forwarded-For`.
pub fn parse_trusted_proxies(raw: &str) -> Result<Ranges, String> {
    let mut ranges = Vec::new();
    for part in raw
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        let (addr, bits) = part.split_once('/').unwrap_or((part, ""));
        let addr: std::net::IpAddr = addr
            .parse()
            .map_err(|_| format!("{part:?} is not an IP address or CIDR"))?;
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let bits = if bits.is_empty() {
            max
        } else {
            bits.parse::<u8>()
                .ok()
                .filter(|bits| *bits <= max)
                .ok_or_else(|| format!("{part:?} has an invalid prefix length"))?
        };
        ranges.push((addr, bits));
    }
    Ok(ranges)
}

fn configured_trusted_proxies() -> Result<Ranges, String> {
    match std::env::var("PENFII_TRUSTED_PROXIES") {
        Ok(raw) => parse_trusted_proxies(&raw),
        Err(_) => parse_trusted_proxies(DEFAULT_TRUSTED_PROXIES),
    }
}

/// Fails when `PENFII_TRUSTED_PROXIES` is malformed. core-api calls it before it listens.
pub fn validate_trusted_proxies() -> Result<(), String> {
    configured_trusted_proxies()
        .map(|_| ())
        .map_err(|error| format!("PENFII_TRUSTED_PROXIES: {error}"))
}

fn trusted_ranges() -> &'static Ranges {
    static RANGES: std::sync::OnceLock<Ranges> = std::sync::OnceLock::new();
    RANGES.get_or_init(|| {
        // A bad value was already refused at start-up; trusting nobody is the safe fallback.
        configured_trusted_proxies().unwrap_or_default()
    })
}

fn is_trusted(ranges: &Ranges, ip: std::net::IpAddr) -> bool {
    ranges.iter().any(|(net, bits)| match (ip, net) {
        (std::net::IpAddr::V4(ip), std::net::IpAddr::V4(net)) => {
            let mask = if *bits == 0 {
                0
            } else {
                u32::MAX << (32 - bits)
            };
            u32::from(ip) & mask == u32::from(*net) & mask
        }
        (std::net::IpAddr::V6(ip), std::net::IpAddr::V6(net)) => {
            let mask = if *bits == 0 {
                0
            } else {
                u128::MAX << (128 - bits)
            };
            u128::from(ip) & mask == u128::from(*net) & mask
        }
        _ => false,
    })
}

/// The client address for throttling. `X-Forwarded-For` counts only when the TCP peer is a
/// trusted proxy; then the rightmost entry that is not itself a trusted proxy is the client.
/// `None` when the peer is unknown.
pub fn client_address(peer: Option<std::net::SocketAddr>, headers: &HeaderMap) -> Option<String> {
    let ranges = trusted_ranges();
    if let Some(hop) = untrusted_private_hop(ranges, peer, headers) {
        warn_untrusted_hop(hop);
    }
    client_address_with(ranges, peer, headers)
}

/// A private or loopback address that `X-Forwarded-For` shows forwarding for someone else, but that is
/// not a trusted proxy: most likely a reverse proxy on another machine of the network that was not
/// added to `PENFII_TRUSTED_PROXIES`, so every visitor behind it is counted as that one address.
fn untrusted_private_hop(
    ranges: &Ranges,
    peer: Option<std::net::SocketAddr>,
    headers: &HeaderMap,
) -> Option<std::net::IpAddr> {
    if !is_trusted(ranges, peer?.ip()) {
        return None;
    }
    let forwarded = headers.get("x-forwarded-for")?.to_str().ok()?;
    let mut entries = forwarded.rsplit(',').map(str::trim);
    let client = entries.find_map(|entry| {
        entry
            .parse::<std::net::IpAddr>()
            .ok()
            .filter(|ip| !is_trusted(ranges, *ip))
    })?;
    // Only when the address is itself forwarding: something stands to the left of it.
    let forwards_for_someone = entries.any(|entry| !entry.is_empty());
    (forwards_for_someone && is_private(client)).then_some(client)
}

fn is_private(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
    }
}

/// Logs the hint once per address for the life of the process (a bounded number of addresses).
fn warn_untrusted_hop(hop: std::net::IpAddr) {
    static SEEN: std::sync::Mutex<Vec<std::net::IpAddr>> = std::sync::Mutex::new(Vec::new());
    let Ok(mut seen) = SEEN.lock() else {
        return;
    };
    if seen.contains(&hop) || seen.len() >= 32 {
        return;
    }
    seen.push(hop);
    tracing::warn!(
        address = %hop,
        "a private address forwards requests for other clients but is not a trusted proxy, so every \
         client behind it is counted as this one address (shared sign-in throttle, audit address); \
         if it is your reverse proxy, add it to PENFII_TRUSTED_PROXIES (and PENFII_EDGE_PROXIES)"
    );
}

fn client_address_with(
    ranges: &Ranges,
    peer: Option<std::net::SocketAddr>,
    headers: &HeaderMap,
) -> Option<String> {
    let peer = peer?.ip();
    if is_trusted(ranges, peer)
        && let Some(forwarded) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
    {
        for entry in forwarded.rsplit(',') {
            if let Ok(ip) = entry.trim().parse::<std::net::IpAddr>()
                && !is_trusted(ranges, ip)
            {
                return Some(ip.to_string());
            }
        }
    }
    Some(peer.to_string())
}

/// A coarse "Browser on OS" label for the session list; never the raw User-Agent.
pub fn device_label(headers: &HeaderMap) -> Option<String> {
    let agent = headers.get(http::header::USER_AGENT)?.to_str().ok()?;
    let browser = ["Edg/", "OPR/", "Firefox/", "Chrome/", "Safari/"]
        .iter()
        .zip(["Edge", "Opera", "Firefox", "Chrome", "Safari"])
        .find(|(needle, _)| agent.contains(**needle))
        .map(|(_, name)| name)
        .unwrap_or("Browser");
    let os = [
        ("Android", "Android"),
        ("iPhone", "iOS"),
        ("iPad", "iOS"),
        ("Windows", "Windows"),
        ("Mac OS X", "macOS"),
        ("Linux", "Linux"),
    ]
    .iter()
    .find(|(needle, _)| agent.contains(needle))
    .map(|(_, name)| *name);
    Some(match os {
        Some(os) => format!("{browser} on {os}"),
        None => browser.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(
                http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.parse().unwrap(),
            );
        }
        map
    }

    fn ranges(raw: &str) -> Ranges {
        parse_trusted_proxies(raw).unwrap()
    }

    #[test]
    fn an_untrusted_private_proxy_in_forwarded_for_is_noticed() {
        let proxies = ranges("172.29.250.0/24");
        let web = Some("172.29.250.3:5000".parse().unwrap());
        // A proxy on another LAN machine forwards for a visitor: noticed.
        let behind_lan_proxy = headers(&[("x-forwarded-for", "203.0.113.7, 192.168.1.20")]);
        assert_eq!(
            untrusted_private_hop(&proxies, web, &behind_lan_proxy),
            Some("192.168.1.20".parse().unwrap())
        );
        // A LAN visitor opening the web container directly: one entry, nothing to say.
        let lan_visitor = headers(&[("x-forwarded-for", "192.168.1.50")]);
        assert_eq!(untrusted_private_hop(&proxies, web, &lan_visitor), None);
        // A public client address, or the proxy listed as trusted: nothing to say.
        let public = headers(&[("x-forwarded-for", "192.168.1.50, 203.0.113.7")]);
        assert_eq!(untrusted_private_hop(&proxies, web, &public), None);
        let listed = ranges("172.29.250.0/24,192.168.1.20");
        assert_eq!(untrusted_private_hop(&listed, web, &behind_lan_proxy), None);
        // A header from an untrusted peer is ignored altogether.
        let direct = Some("192.168.1.9:5000".parse().unwrap());
        assert_eq!(
            untrusted_private_hop(&proxies, direct, &behind_lan_proxy),
            None
        );
    }

    #[test]
    fn forwarded_for_counts_only_behind_a_trusted_proxy() {
        let proxies = ranges("10.0.0.0/8");
        let behind = Some("10.1.2.3:5000".parse().unwrap());
        let spoof = headers(&[("x-forwarded-for", "198.51.100.9, 203.0.113.7, 10.1.2.4")]);
        // Rightmost entry that is not a trusted proxy.
        assert_eq!(
            client_address_with(&proxies, behind, &spoof).as_deref(),
            Some("203.0.113.7")
        );
        // A public peer cannot choose its own address.
        let direct = Some("203.0.113.50:5000".parse().unwrap());
        assert_eq!(
            client_address_with(&proxies, direct, &spoof).as_deref(),
            Some("203.0.113.50")
        );
        assert_eq!(client_address_with(&proxies, None, &spoof), None);
        // Nothing forwarded: the peer itself.
        assert_eq!(
            client_address_with(&proxies, behind, &HeaderMap::new()).as_deref(),
            Some("10.1.2.3")
        );
    }

    #[test]
    fn by_default_only_loopback_may_set_forwarded_for() {
        let proxies = ranges(DEFAULT_TRUSTED_PROXIES);
        let spoof = headers(&[("x-forwarded-for", "198.51.100.9")]);
        // A neighbour on a private network (another container, another machine on the LAN) cannot
        // pick the address the throttle sees.
        for peer in [
            "10.1.2.3:5000",
            "172.18.0.5:5000",
            "192.168.1.9:5000",
            "[fd00::1]:5000",
        ] {
            assert_eq!(
                client_address_with(&proxies, Some(peer.parse().unwrap()), &spoof).as_deref(),
                Some(peer.rsplit_once(':').unwrap().0.trim_matches(['[', ']'])),
                "{peer}"
            );
        }
        // The proxy on the same machine is believed.
        for peer in ["127.0.0.1:5000", "[::1]:5000"] {
            assert_eq!(
                client_address_with(&proxies, Some(peer.parse().unwrap()), &spoof).as_deref(),
                Some("198.51.100.9"),
                "{peer}"
            );
        }
    }

    #[test]
    fn an_empty_list_trusts_nobody() {
        let proxies = ranges("");
        let spoof = headers(&[("x-forwarded-for", "198.51.100.9")]);
        assert_eq!(
            client_address_with(&proxies, Some("127.0.0.1:1".parse().unwrap()), &spoof).as_deref(),
            Some("127.0.0.1")
        );
    }

    #[test]
    fn a_malformed_proxy_list_is_an_error() {
        for bad in [
            "10.0.0.0/33",
            "::1/129",
            "10.0.0.0/x",
            "proxy.local",
            "10.0.0.0/8,oops",
            "10.0.0.0/-1",
        ] {
            assert!(parse_trusted_proxies(bad).is_err(), "{bad}");
        }
        assert_eq!(
            parse_trusted_proxies(" 10.0.0.0/8 , 192.0.2.7 ,, fc00::/7 ")
                .unwrap()
                .len(),
            3
        );
    }

    #[test]
    fn device_label_is_coarse() {
        let chrome = headers(&[(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
        )]);
        assert_eq!(device_label(&chrome).as_deref(), Some("Chrome on Windows"));
        assert_eq!(device_label(&HeaderMap::new()), None);
    }
}
