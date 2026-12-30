//! HTTP adapter. Converts JSON contracts into core commands.

#![forbid(unsafe_code)]

mod admin;
mod diag;
mod error;
mod extract;
mod knowledge;
mod mcp_routes;
mod measure;
mod ops;
mod origin;
mod routes;
mod ticket_files;
mod turns;
mod write_id;
mod ws;

use std::time::Duration;

pub use diag::Diag;
pub use error::DatabaseFullMark;
pub use ops::{OpsState, ops_router};

use axum::extract::{MatchedPath, Request};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Router, middleware};
use http::{HeaderName, HeaderValue, Method, header};
use penfii_core::files::ObjectStore;
use penfii_core::knowledge::KnowledgeConfig;
use penfii_core::{ChangeNotice, Limits};
use sqlx::PgPool;
use tokio::sync::broadcast;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::cors::CorsLayer;
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::{DefaultOnResponse, OnResponse, TraceLayer};
use tracing::{Level, Span};

use crate::error::ApiError;

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub limits: Limits,
    pub cookie_secure: bool,
    pub changes: broadcast::Sender<ChangeNotice>,
    pub objects: Option<ObjectStore>,
    pub search: Option<penfii_core::search::SearchEngine>,
    pub knowledge: KnowledgeConfig,
    /// Browser origins that may open the WebSockets besides the server's own (`PENFII_ALLOWED_ORIGINS`).
    pub allowed_origins: Vec<String>,
    /// External sign-in providers this instance offers.
    pub providers: std::sync::Arc<penfii_core::identity::provider::AuthProviders>,
    /// MCP Authorization Server and Resource Server; `None` while `PENFII_MCP_ENABLED` is off.
    pub mcp: Option<std::sync::Arc<penfii_mcp::McpContext>>,
    /// Web Push; `None` while no VAPID key is configured (the public-key endpoint then says so).
    pub push: Option<std::sync::Arc<penfii_core::push::PushService>>,
    /// Outgoing e-mail; `None` while no SMTP server is configured (everything then works without it).
    pub mailer: Option<std::sync::Arc<penfii_core::mail::Mailer>>,
    /// Where invitation links point: the configured service address, not the address of whoever invites.
    pub invite_links: penfii_core::invite_link::InviteLinks,
    /// How far the event consumers are behind (`/readyz` reports it); `None` leaves it out.
    pub health: Option<std::sync::Arc<penfii_core::health::ReceiptHealth>>,
    /// `PENFII_WEBHOOK_KEK`, read once when the process started: encrypts Signature-webhook secrets. `None`:
    /// Signature webhooks cannot be made or verified.
    pub webhook_kek: Option<[u8; 32]>,
    /// How often an open socket asks again whether its web session is still alive.
    pub ws_session_recheck: std::time::Duration,
    /// Bytes of file upload bodies that may be held in memory at once (see `routes::files`).
    pub upload_budget: std::sync::Arc<tokio::sync::Semaphore>,
    /// How long an upload waits for that budget before answering 503 `upload_busy`.
    pub upload_wait: std::time::Duration,
    /// How long an upload body may send nothing while it holds part of that budget.
    pub upload_idle: std::time::Duration,
    /// Live sockets that are open now (the operator listener reports them).
    pub open_sockets: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    pub metrics: std::sync::Arc<penfii_core::metrics::Metrics>,
    /// What the open sockets may tell of conversations, read once for all that ask at the same moment.
    pub socket_rights: std::sync::Arc<penfii_core::conversation::SharedRights>,
}

impl AppState {
    /// A session of `user_id` ended: the person's open sockets look at their own session now (see `ChangeNotice::Session`).
    /// Sent after the change is committed.
    pub(crate) fn session_ended(&self, user_id: uuid::Uuid) {
        self.publish([ChangeNotice::Session { user_id }]);
    }

    /// Tells open sockets (and the consumers sharing the broadcast) what changed. Nobody listening
    /// is not an error.
    fn publish(&self, changes: impl IntoIterator<Item = ChangeNotice>) {
        let mark = write_id::current();
        let marked = changes.into_iter().map(|mut change| {
            if let ChangeNotice::Project { write_id, .. } | ChangeNotice::Ticket { write_id, .. } =
                &mut change
            {
                write_id.clone_from(&mark);
            }
            change
        });
        penfii_core::platform::send_changes(&self.changes, marked);
    }
}

fn markdown_etag(
    mut response: axum::response::Response,
    content: Option<&str>,
) -> axum::response::Response {
    use axum::http::{HeaderValue, header};
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    if let Some(content) = content {
        let hash = penfii_core::markdown_migration::sha256_hex(content);
        let etag = HeaderValue::from_str(&format!("\"{hash}\""))
            .expect("a quoted hex digest is a header value");
        headers.insert(header::ETAG, etag);
    }
    response
}

fn markdown_json(
    status: axum::http::StatusCode,
    value: serde_json::Value,
    field: &str,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let content = value[field].as_str().map(str::to_owned);
    markdown_etag(
        (status, axum::Json(value)).into_response(),
        content.as_deref(),
    )
}

/// Fails when `PENFII_TRUSTED_PROXIES` is malformed. core-api calls it before it listens.
pub fn validate_trusted_proxies() -> Result<(), String> {
    extract::validate_trusted_proxies()
}

/// What the router is built from. [`RouterConfig::new`] takes what every deployment has; the rest
/// starts off and is set with struct update syntax:
///
/// ```text
/// RouterConfig { objects: Some(store), ..RouterConfig::new(pool, limits, false) }
/// ```
pub struct RouterConfig {
    pub pool: PgPool,
    pub limits: Limits,
    pub cookie_secure: bool,
    pub objects: Option<ObjectStore>,
    pub search: Option<penfii_core::search::SearchEngine>,
    /// Lets the process share one broadcast with the event consumers, so an Inbox item written by
    /// a consumer reaches the connected client. Without it the router makes its own.
    pub changes: Option<broadcast::Sender<ChangeNotice>>,
    pub knowledge: KnowledgeConfig,
    pub providers: penfii_core::identity::provider::AuthProviders,
    /// Turns the MCP Authorization Server, `/mcp` and the Workspace MCP Policy API on; without it
    /// those routes answer 404.
    pub oauth: Option<penfii_core::oauth::OAuthConfig>,
    /// Web Push (VAPID configured). The same service is given to the event consumers that send.
    pub push: Option<std::sync::Arc<penfii_core::push::PushService>>,
    /// SMTP (`PENFII_SMTP_*` configured): invitations are also e-mailed. Without it they are not.
    pub mailer: Option<std::sync::Arc<penfii_core::mail::Mailer>>,
    /// The base of invitation links (`PENFII_PUBLIC_URL`). Unset, no link can be made.
    pub invite_links: penfii_core::invite_link::InviteLinks,
    /// What the diagnostic line of a failed MCP or OAuth request may hold (`PENFII_DIAG_CLIENT_INFO`).
    pub diag: diag::Diag,
    /// The reading of the receipt backlog that `/readyz` shows. Without it `/readyz` says nothing about workers.
    pub health: Option<std::sync::Arc<penfii_core::health::ReceiptHealth>>,
    /// The key that encrypts Signature-webhook secrets (`PENFII_WEBHOOK_KEK`); the process reads it once at start.
    pub webhook_kek: Option<[u8; 32]>,
    /// The limits of MCP `subscriptions/listen` streams, and the signal that ends them when the process stops.
    pub mcp_listen: penfii_mcp::ListenTuning,
    /// How often an open live socket asks again whether its web session is still alive (a revoked or
    /// expired session ends its sockets within this time). Tests make it short.
    pub ws_session_recheck: std::time::Duration,
    /// The bytes of upload bodies held in memory at once; `None`: the larger of 256 MiB and twice the
    /// file size limit. Tests make it small.
    pub upload_budget_bytes: Option<u64>,
    /// How long an upload waits for the budget before it is refused as busy. Tests make it short.
    pub upload_wait: std::time::Duration,
    /// How long an upload body may stall (no bytes arrive) before it is refused and its share of the
    /// budget given back. Tests make it short.
    pub upload_idle: std::time::Duration,
    /// Counts the live sockets that are open; give the same one to [`ops_router`].
    pub open_sockets: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    /// When a write was refused because the database is full; the operator listener reports it.
    pub database_full: DatabaseFullMark,
    /// The turns of each person's requests (`PENFII_HTTP_USER_CONCURRENCY`); tests keep a handle to hold turns.
    pub turns: std::sync::Arc<penfii_core::fairness::UserGates>,
    /// What the process counts; give the same one to [`ops_router`].
    pub metrics: std::sync::Arc<penfii_core::metrics::Metrics>,
}

impl RouterConfig {
    pub fn new(pool: PgPool, limits: Limits, cookie_secure: bool) -> Self {
        Self {
            pool,
            limits,
            cookie_secure,
            objects: None,
            search: None,
            changes: None,
            knowledge: KnowledgeConfig::default(),
            providers: penfii_core::identity::provider::AuthProviders::default(),
            oauth: None,
            push: None,
            mailer: None,
            invite_links: penfii_core::invite_link::InviteLinks::from_public_url(None),
            diag: diag::Diag::default(),
            health: None,
            webhook_kek: None,
            mcp_listen: penfii_mcp::ListenTuning::default(),
            ws_session_recheck: std::time::Duration::from_secs(15),
            upload_budget_bytes: None,
            upload_wait: std::time::Duration::from_secs(30),
            upload_idle: std::time::Duration::from_secs(30),
            open_sockets: Default::default(),
            database_full: Default::default(),
            turns: std::sync::Arc::new(penfii_core::fairness::UserGates::new(
                penfii_core::fairness::DEFAULT_USER_CONCURRENCY,
            )),
            metrics: Default::default(),
        }
    }
}

pub fn router(
    pool: PgPool,
    limits: Limits,
    cookie_secure: bool,
    objects: Option<ObjectStore>,
) -> Router {
    router_with(pool, limits, cookie_secure, objects, None)
}

pub fn router_with(
    pool: PgPool,
    limits: Limits,
    cookie_secure: bool,
    objects: Option<ObjectStore>,
    search: Option<penfii_core::search::SearchEngine>,
) -> Router {
    router_from(RouterConfig {
        objects,
        search,
        ..RouterConfig::new(pool, limits, cookie_secure)
    })
}

/// The full router.
pub fn router_from(config: RouterConfig) -> Router {
    let RouterConfig {
        pool,
        limits,
        cookie_secure,
        objects,
        search,
        changes,
        knowledge,
        providers,
        oauth,
        push,
        mailer,
        invite_links,
        diag,
        health,
        webhook_kek,
        mcp_listen,
        ws_session_recheck,
        upload_budget_bytes,
        upload_wait,
        upload_idle,
        open_sockets,
        database_full,
        turns,
        metrics,
    } = config;
    let changes = changes.unwrap_or_else(|| broadcast::channel(256).0);
    let allowed_origins = origin::allowed_origins_from_env();
    let mcp = oauth.map(|config| {
        std::sync::Arc::new(penfii_mcp::McpContext::new(
            pool.clone(),
            config,
            search.clone(),
            changes.clone(),
            penfii_mcp::Services {
                knowledge: knowledge.clone(),
                objects: objects.clone(),
                limits: limits.clone(),
                mailer: mailer.clone(),
                invite_links: invite_links.clone(),
                turns: turns.clone(),
                metrics: metrics.clone(),
            },
            mcp_listen,
        ))
    });
    let upload_budget = routes::files::upload_budget(&limits, upload_budget_bytes);
    let state = AppState {
        pool,
        limits,
        cookie_secure,
        changes,
        objects,
        search,
        knowledge,
        allowed_origins: allowed_origins.clone(),
        providers: std::sync::Arc::new(providers),
        mcp,
        push,
        mailer,
        invite_links,
        health,
        webhook_kek,
        ws_session_recheck,
        upload_budget,
        upload_wait,
        upload_idle,
        open_sockets,
        metrics,
        socket_rights: Default::default(),
    };
    let doc_text = extract::DocBodyLimit::for_text(state.knowledge.doc_max_content_bytes);
    let routes = api_routes()
        .layer(middleware::from_fn_with_state(
            database_full,
            error::mark_database_full,
        ))
        .layer(middleware::from_fn_with_state(turns, turns::scope))
        .layer(axum::Extension(doc_text));
    assemble(routes, state, &allowed_origins, diag)
}

/// The route table with what every request goes through, and the state. Layers added later are outer: a
/// handler that panics is answered `500 internal` right at the handler, so the answer still carries the
/// CORS headers, is logged by the request line like any 5xx, and the process goes on (the connection is
/// not cut). WebSocket sessions run after the upgrade and are not covered.
fn assemble(
    routes: Router<AppState>,
    state: AppState,
    allowed_origins: &[String],
    diag: diag::Diag,
) -> Router {
    let metrics = state.metrics.clone();
    routes
        .layer(CatchPanicLayer::custom(panic_response))
        .layer(middleware::from_fn(csrf))
        .layer(middleware::from_fn(write_id::scope))
        .layer(cors_layer(allowed_origins))
        // What every response from core-api tells the browser, unless the handler said it already.
        // core-api answers with JSON, files and the odd error page, never with the web app, so the
        // policy is the strictest one: nothing may load, and no page may frame it. `nosniff` stops a
        // browser from treating a download as something other than its declared type. The web
        // app's own headers (the real CSP) are set by the web server that serves it, see
        // `docker/web/Caddyfile`.
        .layer(SetResponseHeaderLayer::if_not_present(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'"),
        ))
        // One `info` line per request: method, the matched route template (never the raw URI, whose
        // ids, query strings and OAuth codes stay out of the log), status and latency; 5xx answers
        // log at `error`. No header is recorded. The line of a health probe is `debug` (see `ProbeQuiet`):
        // probes come every few seconds and would be a sixth of the log.
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &Request| {
                    let route = request
                        .extensions()
                        .get::<MatchedPath>()
                        .map(MatchedPath::as_str);
                    // The id is made by the layer outside this one, so every line of the request has it.
                    let request_id = request
                        .extensions()
                        .get::<diag::RequestId>()
                        .map(|id| id.0.to_string());
                    tracing::info_span!("request", method = %request.method(), route, request_id)
                })
                .on_request(())
                .on_response(ProbeQuiet),
        )
        .layer(middleware::from_fn_with_state(metrics, measure::request))
        // Outside everything that keeps something for the request (the browser's mark, the person's turn, the log line),
        // so that a write goes on with all of it when the client has gone.
        .layer(middleware::from_fn(finish_writes))
        // The outermost layer: the server's own id for the request, the `X-Request-Id` answer header
        // and the diagnostic line of a failed MCP or OAuth request (see `diag`).
        .layer(middleware::from_fn_with_state(diag, diag::trace))
        .with_state(state)
}

/// A request that may write runs to its end although its client goes away: it sends its notices after the commit. Reads end
/// with their client. `/mcp` decides for each call (every one is a POST).
async fn finish_writes(request: Request, next: Next) -> Response {
    let reads = matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    );
    if reads || request.uri().path() == "/mcp" {
        return next.run(request).await;
    }
    penfii_core::lifecycle::finish_write(next.run(request)).await
}

/// Put on the answer of a health probe (`/healthz`, `/readyz`): its request line is logged at `debug`. A probe
/// answered with a 5xx still gets the `error` line of the trace layer.
#[derive(Clone, Copy)]
pub(crate) struct Probe;

#[derive(Clone, Copy)]
struct ProbeQuiet;

impl<B> OnResponse<B> for ProbeQuiet {
    fn on_response(self, response: &http::Response<B>, latency: Duration, span: &Span) {
        let level = if response.extensions().get::<Probe>().is_some() {
            Level::DEBUG
        } else {
            Level::INFO
        };
        DefaultOnResponse::new()
            .level(level)
            .on_response(response, latency, span);
    }
}

/// The limits of MCP subscription streams as the process runs them, ended by `drain` becoming `true`.
pub fn mcp_listen_tuning(drain: tokio::sync::watch::Receiver<bool>) -> penfii_mcp::ListenTuning {
    penfii_mcp::ListenTuning {
        drain: Some(drain),
        ..penfii_mcp::ListenTuning::default()
    }
}

/// What a request handler's panic is answered with: the same `{code, message}` as any internal error.
fn panic_response(payload: Box<dyn std::any::Any + Send + 'static>) -> Response {
    tracing::error!(
        message = %penfii_core::lifecycle::panic_message(&*payload),
        "a request handler panicked"
    );
    ApiError::coded(
        http::StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "internal error",
    )
    .into_response()
}

/// The route table. Each area lists its own routes next to its handlers; this is the index of them.
fn api_routes() -> Router<AppState> {
    Router::new()
        .merge(routes::routes())
        .merge(admin::routes())
        .merge(ticket_files::routes())
        .merge(knowledge::routes())
        .merge(mcp_routes::routes())
        .merge(ws::routes())
        .fallback(|uri: http::Uri| async move { unrouted(&uri, http::StatusCode::NOT_FOUND) })
        // After the routes: it is what each of them answers to a method it does not have. `Allow` is added to it.
        .method_not_allowed_fallback(|uri: http::Uri| async move {
            unrouted(&uri, http::StatusCode::METHOD_NOT_ALLOWED)
        })
}

/// The answer where no handler is: under `/v1` the usual `{code, message}`, elsewhere the status alone.
fn unrouted(uri: &http::Uri, status: http::StatusCode) -> Response {
    if uri.path() != "/v1" && !uri.path().starts_with("/v1/") {
        return status.into_response();
    }
    let (code, message) = if status == http::StatusCode::NOT_FOUND {
        ("not_found", "not found")
    } else {
        ("method_not_allowed", "method not allowed")
    };
    ApiError::coded(status, code, message).into_response()
}

fn cors_layer(origins: &[String]) -> CorsLayer {
    let list: Vec<HeaderValue> = origins
        .iter()
        .filter_map(|origin| HeaderValue::from_str(origin).ok())
        .collect();
    CorsLayer::new()
        .allow_origin(list)
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::COOKIE,
            HeaderName::from_static("x-penfii-client"),
            HeaderName::from_static("idempotency-key"),
            HeaderName::from_static(write_id::HEADER),
        ])
        .max_age(Duration::from_secs(600))
}

/// Paths with no cookie that authenticate by token or PKCE; they never read the session cookie
///, so the cookie-bound CSRF header rule does not apply to them.
fn csrf_exempt(path: &str) -> bool {
    matches!(
        path,
        "/oauth/token" | "/oauth/revoke" | "/oauth/register" | "/mcp"
    ) || path.starts_with("/v1/hooks/")
        // A transfer credential in the address is the authority; no cookie is read here.
        || path.starts_with("/v1/transfers/")
}

async fn csrf(request: Request, next: Next) -> Response {
    if !csrf_exempt(request.uri().path())
        && matches!(
            *request.method(),
            Method::POST | Method::PUT | Method::PATCH | Method::DELETE
        )
    {
        let header_ok = request
            .headers()
            .get("x-penfii-client")
            .and_then(|value| value.to_str().ok())
            == Some("1");
        if !header_ok {
            return ApiError::csrf().into_response();
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    #[tokio::test]
    async fn an_unknown_v1_address_and_a_wrong_method_answer_the_usual_error() {
        let app = assemble(api_routes(), state(), &[], diag::Diag::default());
        let ask = |method: &str, uri: &str| {
            Request::builder()
                .method(method)
                .uri(uri)
                .header("x-penfii-client", "1")
                .body(Body::empty())
                .unwrap()
        };
        for uri in ["/v1/nothing", "/v1/docs/x/y/z", "/v1"] {
            let (status, _, body) = call(&app, ask("GET", uri)).await;
            assert_eq!(status, http::StatusCode::NOT_FOUND, "{uri}");
            assert_eq!(
                body,
                serde_json::json!({"code": "not_found", "message": "not found"}),
                "{uri}"
            );
        }
        let (status, headers, body) = call(&app, ask("DELETE", "/v1/docs/x/versions/1")).await;
        assert_eq!(status, http::StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            body,
            serde_json::json!({"code": "method_not_allowed", "message": "method not allowed"})
        );
        assert_eq!(headers[header::ALLOW], "GET,HEAD");

        // Outside /v1 the answers stay bare.
        for (method, uri, wanted) in [
            ("GET", "/nothing", http::StatusCode::NOT_FOUND),
            (
                "DELETE",
                "/oauth/token",
                http::StatusCode::METHOD_NOT_ALLOWED,
            ),
        ] {
            let response = app.clone().oneshot(ask(method, uri)).await.unwrap();
            assert_eq!(response.status(), wanted, "{uri}");
            assert!(
                response.headers().get(header::CONTENT_TYPE).is_none(),
                "{uri}"
            );
        }
    }

    /// One handler for every path (the openapi test reads route tables out of the sources and this is no
    /// route of the API): the paths that start with `/boom` panic.
    async fn dispatch(uri: http::Uri) -> &'static str {
        if uri.path().starts_with("/boom") {
            panic!("this handler always panics");
        }
        "still here"
    }

    fn state() -> AppState {
        AppState {
            pool: PgPool::connect_lazy("postgres://nobody@127.0.0.1:1/none").unwrap(),
            limits: Limits::from_env().unwrap(),
            cookie_secure: false,
            changes: broadcast::channel(4).0,
            objects: None,
            search: None,
            knowledge: KnowledgeConfig::default(),
            allowed_origins: vec!["https://app.example".into()],
            providers: std::sync::Arc::new(Default::default()),
            mcp: None,
            push: None,
            mailer: None,
            invite_links: penfii_core::invite_link::InviteLinks::from_public_url(None),
            health: None,
            webhook_kek: None,
            ws_session_recheck: std::time::Duration::from_secs(15),
            upload_budget: std::sync::Arc::new(tokio::sync::Semaphore::new(1024)),
            upload_wait: std::time::Duration::from_secs(30),
            upload_idle: std::time::Duration::from_secs(30),
            open_sockets: Default::default(),
            metrics: Default::default(),
            socket_rights: Default::default(),
        }
    }

    async fn call(
        app: &Router,
        request: Request,
    ) -> (http::StatusCode, http::HeaderMap, serde_json::Value) {
        let response = app.clone().oneshot(request).await.expect("an answer");
        let (parts, body) = response.into_parts();
        let bytes = http_body_util::BodyExt::collect(body)
            .await
            .unwrap()
            .to_bytes();
        (
            parts.status,
            parts.headers,
            serde_json::from_slice(&bytes).unwrap_or_default(),
        )
    }

    #[tokio::test]
    async fn a_handler_that_panics_is_answered_500_with_the_cors_headers_and_the_server_goes_on() {
        let routes: Router<AppState> = Router::new().fallback(dispatch);
        let app = assemble(
            routes,
            state(),
            &["https://app.example".to_owned()],
            diag::Diag::default(),
        );
        let boom = || {
            Request::builder()
                .uri("/boom")
                .header(header::ORIGIN, "https://app.example")
                .body(Body::empty())
                .unwrap()
        };

        let (status, headers, body) = call(&app, boom()).await;
        assert_eq!(status, http::StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            body,
            serde_json::json!({"code": "internal", "message": "internal error"})
        );
        assert_eq!(
            headers
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .map(|v| v.to_str().unwrap()),
            Some("https://app.example"),
            "a browser can read the 500"
        );
        assert!(headers.contains_key(header::X_CONTENT_TYPE_OPTIONS));

        // The same router answers the next requests, including a second panic.
        let (status, _, _) = call(&app, boom()).await;
        assert_eq!(status, http::StatusCode::INTERNAL_SERVER_ERROR);
        let (status, _, _) = call(
            &app,
            Request::builder().uri("/fine").body(Body::empty()).unwrap(),
        )
        .await;
        assert_eq!(status, http::StatusCode::OK);

        // A state-changing request still needs the CSRF header first; with it, the panic is answered.
        let post = |client: Option<&str>| {
            let mut builder = Request::builder().method("POST").uri("/boom-post");
            if let Some(value) = client {
                builder = builder.header("x-penfii-client", value);
            }
            builder.body(Body::empty()).unwrap()
        };
        assert_eq!(call(&app, post(None)).await.0, http::StatusCode::FORBIDDEN);
        assert_eq!(
            call(&app, post(Some("1"))).await.0,
            http::StatusCode::INTERNAL_SERVER_ERROR
        );
    }
}
