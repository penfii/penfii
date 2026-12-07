//! Request ids and the diagnostic line of a failed MCP or OAuth request.
//!
//! Every request gets an id made by the server, before anything else looks at it. It is the
//! `X-Request-Id` answer header, a field of every log line of the request, and the `requestId` that
//! MCP puts in a tool result and in its call log row, so one id finds the request in the logs and the
//! call in the history. An id sent by the client is not read.
//!
//! A failed request of the MCP and OAuth routes also gets one `penfii::diag` line that says where it
//! stopped (see [`Stage`]). The line holds only fixed words: the id, the method, the route template
//! (never the raw address, which can hold an OAuth code or an invitation secret), the status, the
//! stage, the name of a tool of the catalog, an error code and the time taken. A client address and a
//! User-Agent are added only when the operator turns that on (`PENFII_DIAG_CLIENT_INFO=1`). Tokens,
//! headers, bodies and the text of the request are never in it.
//!
//! This is an operations log. It does not replace the audit log or the MCP call history, and a log
//! that cannot be written never fails a request.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, MatchedPath, Request, State};
use axum::middleware::Next;
use axum::response::Response;
use http::{HeaderName, HeaderValue, StatusCode, header};
use uuid::Uuid;

/// The answer header that carries the id.
pub(crate) const REQUEST_ID_HEADER: &str = "x-request-id";

/// The id the server made for this request, in its extensions.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RequestId(pub Uuid);

/// Where a request stopped that this layer knows of: the stages before the MCP gateway takes the
/// message (it names its own: `protocol`, `input`, `policy` and `core`, see `penfii_mcp::Diag`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    /// The connection itself: the Origin or Host the request came with is not allowed.
    Transport,
    /// Who is asking: a missing, unknown or expired token, a refused OAuth step.
    Auth,
    /// The shape of the message: not JSON, too large.
    Protocol,
    /// The work itself, or what it needs (database).
    Core,
}

impl Stage {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Transport => "transport",
            Self::Auth => "auth",
            Self::Protocol => "protocol",
            Self::Core => "core",
        }
    }
}

/// What a handler tells the diagnostic line about a failure, in the extensions of its answer.
#[derive(Debug, Clone)]
pub(crate) struct Failed {
    pub stage: &'static str,
    /// A tool of the catalog, never text the client sent.
    pub tool: Option<&'static str>,
    pub code: String,
}

/// Marks `response` as a failure that stopped at `stage`, with a fixed error `code`.
pub(crate) fn failed(mut response: Response, stage: Stage, code: &str) -> Response {
    response.extensions_mut().insert(Failed {
        stage: stage.as_str(),
        tool: None,
        code: code.to_string(),
    });
    response
}

/// The settings of the diagnostic line.
#[derive(Clone)]
pub struct Diag {
    client_info: bool,
    anonymous: Arc<Mutex<Window>>,
}

impl Diag {
    /// `client_info`: also write the client address and User-Agent (off unless the operator asks).
    pub fn new(client_info: bool) -> Self {
        Self {
            client_info,
            anonymous: Arc::new(Mutex::new(Window::new(Instant::now()))),
        }
    }

    /// From `PENFII_DIAG_CLIENT_INFO`; unset is off.
    pub fn from_env() -> Self {
        // A value that is not a switch was refused when the process started (`config::startup_checks`).
        let on = penfii_core::config::boolean(
            &penfii_core::config::process_env,
            "PENFII_DIAG_CLIENT_INFO",
        )
        .ok()
        .flatten()
        .unwrap_or(false);
        Self::new(on)
    }
}

impl Default for Diag {
    fn default() -> Self {
        Self::new(false)
    }
}

/// Failures of requests nobody has signed in for (a closed door, a wrong token) are logged up to a
/// limit per minute, so that a stream of them cannot grow the log without bound. The rest are counted
/// and the count is logged when the minute ends.
struct Window {
    started: Instant,
    logged: u32,
    dropped: u32,
}

const ANONYMOUS_LINES_PER_MINUTE: u32 = 60;
const WINDOW: Duration = Duration::from_secs(60);

impl Window {
    fn new(now: Instant) -> Self {
        Self {
            started: now,
            logged: 0,
            dropped: 0,
        }
    }

    /// Whether one more anonymous line may be written now; the second value is how many were held
    /// back in the minute that just ended.
    fn admit(&mut self, now: Instant) -> (bool, u32) {
        let mut summary = 0;
        if now.duration_since(self.started) >= WINDOW {
            summary = self.dropped;
            *self = Self::new(now);
        }
        if self.logged < ANONYMOUS_LINES_PER_MINUTE {
            self.logged += 1;
            (true, summary)
        } else {
            self.dropped += 1;
            (false, summary)
        }
    }
}

/// The routes whose failures get a diagnostic line.
fn diagnosed(route: &str) -> bool {
    route.starts_with("/mcp")
        || route.starts_with("/oauth")
        || route.starts_with("/.well-known")
        || route.starts_with("/v1/oauth")
        || route.starts_with("/v1/me/oauth-grants")
        || route.ends_with("/mcp-policy")
}

/// A User-Agent as one short line of printable text.
fn short_text(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect()
}

/// The outermost layer: makes the id, hands it to everything inside, puts it on the answer and writes
/// the diagnostic line of a failed MCP or OAuth request.
pub(crate) async fn trace(State(diag): State<Diag>, mut request: Request, next: Next) -> Response {
    let id = Uuid::new_v4();
    request.extensions_mut().insert(RequestId(id));
    let started = Instant::now();
    let method = request.method().clone();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|path| path.as_str().to_string());
    let client = diag.client_info.then(|| {
        let peer = request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0);
        let address = crate::extract::client_address(peer, request.headers());
        let agent = request
            .headers()
            .get(header::USER_AGENT)
            .and_then(|value| value.to_str().ok())
            .map(short_text);
        (address, agent)
    });

    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&id.to_string()) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(REQUEST_ID_HEADER), value);
    }

    let status = response.status();
    // A failure is an error status, or an answer a handler marked as one: MCP reports a refused tool
    // call and an unknown tool in a 200 answer, as the protocol says.
    if status.as_u16() >= 400 || response.extensions().get::<Failed>().is_some() {
        // MatchedPath is known only after routing, so it may be missing from the request seen above.
        let route = route.or_else(|| {
            response
                .extensions()
                .get::<MatchedPath>()
                .map(|path| path.as_str().to_string())
        });
        if route.as_deref().is_some_and(diagnosed) {
            let note = response.extensions().get::<Failed>().cloned();
            write_line(
                &diag,
                id,
                &method,
                route.as_deref().unwrap_or("unmatched"),
                status,
                note,
                started.elapsed(),
                client,
            );
        }
    }
    response
}

#[allow(clippy::too_many_arguments)]
fn write_line(
    diag: &Diag,
    id: Uuid,
    method: &http::Method,
    route: &str,
    status: StatusCode,
    note: Option<Failed>,
    elapsed: Duration,
    client: Option<(Option<String>, Option<String>)>,
) {
    let (stage, tool, code) = match &note {
        Some(note) => (note.stage, note.tool, note.code.as_str()),
        None => default_stage(status),
    };
    // Failures before anybody is signed in are limited; a signed-in person's failures are not.
    let anonymous = matches!(stage, "transport" | "auth");
    if anonymous {
        let (admitted, held_back) = diag
            .anonymous
            .lock()
            .map(|mut window| window.admit(Instant::now()))
            .unwrap_or((true, 0));
        if held_back > 0 {
            tracing::info!(
                target: "penfii::diag",
                held_back,
                "anonymous failures of the last minute were not logged one by one"
            );
        }
        if !admitted {
            return;
        }
    }
    let elapsed_ms = elapsed.as_millis().min(u128::from(u64::MAX)) as u64;
    match client {
        Some((address, agent)) => tracing::info!(
            target: "penfii::diag",
            request_id = %id,
            %method,
            route,
            status = status.as_u16(),
            stage,
            tool,
            code,
            elapsed_ms,
            client_ip = address.as_deref(),
            user_agent = agent.as_deref(),
            "request failed"
        ),
        None => tracing::info!(
            target: "penfii::diag",
            request_id = %id,
            %method,
            route,
            status = status.as_u16(),
            stage,
            tool,
            code,
            elapsed_ms,
            "request failed"
        ),
    }
}

/// The stage of a failure that no handler described, from the status alone.
fn default_stage(status: StatusCode) -> (&'static str, Option<&'static str>, &'static str) {
    match status.as_u16() {
        401 => ("auth", None, "unauthorized"),
        403 => ("policy", None, "forbidden"),
        429 => ("policy", None, "rate_limited"),
        400..=499 => ("protocol", None, "bad_request"),
        _ => ("core", None, "server_error"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anonymous_lines_are_limited_per_minute_and_the_rest_counted() {
        let start = Instant::now();
        let mut window = Window::new(start);
        for _ in 0..ANONYMOUS_LINES_PER_MINUTE {
            assert_eq!(window.admit(start), (true, 0));
        }
        assert_eq!(window.admit(start), (false, 0));
        assert_eq!(window.admit(start), (false, 0));
        // The next minute starts again and says how many were held back.
        assert_eq!(window.admit(start + WINDOW), (true, 2));
        assert_eq!(window.admit(start + WINDOW), (true, 0));
    }

    #[test]
    fn a_user_agent_is_one_short_printable_line() {
        let long = format!("agent\n\t{}", "x".repeat(500));
        let text = short_text(&long);
        assert!(!text.contains('\n') && !text.contains('\t'));
        assert_eq!(text.chars().count(), 200);
    }

    #[test]
    fn the_diagnosed_routes_are_the_mcp_and_oauth_ones() {
        for route in [
            "/mcp",
            "/oauth/token",
            "/.well-known/oauth-protected-resource",
            "/v1/oauth/requests/{id}",
            "/v1/workspaces/{id}/mcp-policy",
        ] {
            assert!(diagnosed(route), "{route}");
        }
        for route in [
            "/v1/workspaces/{id}/invitations",
            "/v1/invitations/preview",
            "/healthz",
        ] {
            assert!(!diagnosed(route), "{route}");
        }
    }
}
