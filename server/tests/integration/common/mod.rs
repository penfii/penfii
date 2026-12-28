//! What every integration test shares: the guard against the development database, the owner
//! every test database starts with, and one way to call the router.
//!
//! Each test is a `#[sqlx::test(migrator = "crate::common::GUARD")]` function. sqlx creates a
//! database of its own for it on the server in `DATABASE_URL`, hands over a pool, and drops the
//! database when the test passes, so tests run side by side and nothing they write is seen by
//! another test.

pub mod contract;
pub mod smtp;
pub mod write_fixtures;

use std::borrow::Cow;
use std::sync::LazyLock;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use penfii_core::files::ObjectStore;
use penfii_core::identity::{self, BootstrapInput, BootstrapOutput};
use penfii_core::{Limits, apply_migrations};
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::migrate::Migrator;
use tokio::sync::Semaphore;
use tower::ServiceExt;
use uuid::Uuid;

/// Passed as `#[sqlx::test(migrator = ...)]`. sqlx reads it before it creates the test database,
/// which makes it the place to refuse the development database. It holds no migrations: [`setup`]
/// applies the real ones with [`apply_migrations`], so the history lands in
/// `penfii._sqlx_migrations` as in production.
pub static GUARD: LazyLock<Migrator> = LazyLock::new(|| {
    refuse_development_database();
    Migrator {
        migrations: Cow::Borrowed(&[]),
        locking: false,
        ..Migrator::DEFAULT
    }
});

/// The development database is PostgreSQL on port 5432 of this machine (`penfii-pg`). Tests
/// create and drop databases on the server they are given, so that server is refused.
fn refuse_development_database() {
    let url = std::env::var("DATABASE_URL").expect(
        "DATABASE_URL is not set: run `make integration`, or `make test` with a throwaway server",
    );
    let parsed = url::Url::parse(&url).expect("DATABASE_URL is a URL");
    let local = matches!(
        parsed.host_str(),
        None | Some("localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0" | "penfii-pg")
    );
    assert!(
        !(local && parsed.port().unwrap_or(5432) == 5432),
        "refusing DATABASE_URL on port 5432 of this machine: that is the development database"
    );
}

/// The URL of the test database behind `pool`, for code that opens connections of its own.
pub fn database_url(pool: &PgPool) -> String {
    let mut url = url::Url::parse(&std::env::var("DATABASE_URL").unwrap()).unwrap();
    url.set_path(
        pool.connect_options()
            .get_database()
            .expect("test database"),
    );
    url.to_string()
}

pub const OWNER_EMAIL: &str = "owner@penfii.test";
pub const OWNER_PASSWORD: &str = "owner-test-passphrase";

/// A migration locks every table it creates until it commits, and PostgreSQL keeps those locks in one
/// table for the whole server (`max_locks_per_transaction` x `max_connections`, 6400 by default), so a
/// few dozen test databases migrating at once run out of it ("out of shared memory"). They take turns,
/// a few at a time.
pub static MIGRATING: Semaphore = Semaphore::const_new(4);

/// Every search test builds its own OpenSearch indices (a delete and about a dozen creates and alias changes). OpenSearch
/// runs them one after the other on its single cluster-state queue, and with 30 tests starting together the last ones wait
/// past the request timeout and fail as `search_unavailable`. Taking turns on the build keeps the queue short: the order is
/// controlled, no timeout is stretched and nothing is retried.
pub static SEARCH_INDEX_BUILD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Applies the real migrations to a fresh test database.
pub async fn migrate(pool: &PgPool) {
    let _turn = MIGRATING
        .acquire()
        .await
        .expect("semaphore is never closed");
    apply_migrations(pool).await.expect("migrate");
}

/// Migrates the test database and makes the first account, which owns the first Workspace ("W").
/// The public URL every test router is given (invitation links) and the one absolute Doc links are counted against.
pub const PUBLIC_ORIGIN: &str = "https://penfii.example.com";

pub async fn setup(pool: &PgPool) -> BootstrapOutput {
    // One value for the whole test process (the first call wins), as core-api sets it once at startup.
    penfii_core::mdderive::configure_public_origin(Some(PUBLIC_ORIGIN));
    migrate(pool).await;
    identity::bootstrap(
        pool,
        BootstrapInput {
            email: OWNER_EMAIL.into(),
            password: OWNER_PASSWORD.into(),
            display_name: "Owner".into(),
            workspace_name: "W".into(),
            time_zone: "Asia/Seoul".into(),
        },
    )
    .await
    .expect("bootstrap")
}

/// A further Workspace owned by `owner`. The API creates only the first Workspace of an instance
/// (bootstrap), so further ones are written the way the operator paths write them.
pub async fn add_workspace(pool: &PgPool, owner: Uuid, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ($1, $2, 'Asia/Seoul')",
    )
    .bind(id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.workspace_members (workspace_id, user_id, role, state)
         VALUES ($1, $2, 'OWNER', 'ACTIVE')",
    )
    .bind(id)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
    for table in ["workspace_auth_state", "workspace_graph_state"] {
        sqlx::query(&format!(
            "INSERT INTO penfii.{table} (workspace_id) VALUES ($1)"
        ))
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    }
    id
}

pub fn limits() -> Limits {
    Limits {
        session_ttl_seconds: Some(3600),
        long_session: penfii_core::LongSession::default(),
        message_body_max_bytes: Some(65536),
        invite_ttl_seconds: Some(604_800),
        file_max_bytes: Some(10 * 1024 * 1024),
        mcp_small_file_max_bytes: None,
        message_file_max_count: Some(10),
        message_file_max_bytes: Some(50 * 1024 * 1024),
        login_throttle: Default::default(),
    }
}

/// A rich-text body with one paragraph.
pub fn doc(text: &str) -> Value {
    json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]})
}

/// The Markdown of a legacy JSON text (a Doc or rich text), through the real converter: what a test that builds
/// its text as JSON sends as `contentMd` / `bodyMd` / `descriptionMd`.
pub fn md_doc(value: &Value, document: bool) -> Value {
    use penfii_core::legacy_markdown::{
        MarkdownContext, doc_v1_to_markdown, richtext_v1_to_markdown,
    };
    if value.is_null() || value.as_object().is_some_and(serde_json::Map::is_empty) {
        return json!("");
    }
    if value.is_string() {
        return value.clone();
    }
    let context = if document {
        MarkdownContext::Document
    } else {
        MarkdownContext::Conversation
    };
    let converted = if value.get("blocks").is_some() {
        doc_v1_to_markdown(value, context)
    } else {
        richtext_v1_to_markdown(value, context)
    };
    json!(converted.expect("a legacy test text converts").markdown)
}

pub struct Reply {
    pub status: StatusCode,
    /// `Null` for an empty body, `{"raw": text}` for one that is not JSON.
    pub body: Value,
    pub bytes: Vec<u8>,
    /// The `name=value` part of `set-cookie`.
    pub cookie: Option<String>,
    pub location: Option<String>,
    pub headers: HeaderMap,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok())
    }

    pub fn parts(self) -> (StatusCode, Value, Option<String>) {
        (self.status, self.body, self.cookie)
    }
}

/// Every JSON answer of success that passes here is held against its operation in `openapi.json` ([`contract`]).
pub async fn send(app: &axum::Router, request: Request<Body>) -> Reply {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let response = app.clone().oneshot(request).await.expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&bytes)}))
    };
    contract::check_reply(&method, &path, status, &headers, &body);
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    Reply {
        status,
        body,
        // The session cookie (the sign-in attempt's own binding cookie is another one).
        cookie: headers
            .get_all("set-cookie")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find(|value| value.starts_with("penfii_session="))
            .map(|value| value.split(';').next().unwrap().to_string()),
        location: header("location"),
        bytes,
        headers,
    }
}

/// A request as the web client makes it: the client header, the session cookie and a JSON body.
pub fn request(
    method: &str,
    path: &str,
    cookie: Option<&str>,
    idempotency_key: Option<&str>,
    body: Option<Value>,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("x-penfii-client", "1");
    if let Some(cookie) = cookie {
        builder = builder.header("cookie", cookie);
    }
    if let Some(key) = idempotency_key {
        builder = builder.header("idempotency-key", key);
    }
    match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

/// [`request`] and [`send`]. Creating a message or a Ticket needs an `Idempotency-Key`; those
/// requests get a fresh one.
pub async fn call(
    app: &axum::Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> Reply {
    let key = (method == "POST" && (path.ends_with("/tickets") || path.contains("/messages")))
        .then(|| Uuid::new_v4().to_string());
    send(app, request(method, path, cookie, key.as_deref(), body)).await
}

/// Signs in and returns the session cookie.
pub async fn sign_in(app: &axum::Router, email: &str, password: &str) -> String {
    let reply = call(
        app,
        "POST",
        "/v1/session/login",
        None,
        Some(json!({"email": email, "password": password})),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    reply.cookie.expect("session cookie")
}

/// [`call`] as the `(status, body, cookie)` triple most tests read.
pub async fn call_parts(
    app: &axum::Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value, Option<String>) {
    call(app, method, path, cookie, body).await.parts()
}

/// One sign-in attempt: the status, and the session cookie when it worked.
pub async fn login(
    app: &axum::Router,
    email: &str,
    password: &str,
) -> (StatusCode, Option<String>) {
    let (status, _, cookie) = call_parts(
        app,
        "POST",
        "/v1/session/login",
        None,
        Some(json!({"email": email, "password": password})),
    )
    .await;
    (status, cookie)
}

/// The password every [`Env::person`] gets.
pub const MEMBER_PASSWORD: &str = "member-test-passphrase";

/// Someone signed in: who they are and the session cookie that speaks for them.
#[derive(Clone)]
pub struct Person {
    pub id: Uuid,
    pub email: String,
    pub cookie: String,
}

/// The audit entries whose action is `LIKE` the pattern, oldest first, with every column but the row's own id and time:
/// a test compares whole rows, so a writer that fills another column or leaves one out is noticed.
pub async fn audit_rows(pool: &PgPool, action: &str) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT to_jsonb(a) - 'id' - 'occurred_at' FROM penfii.audit_entries a
         WHERE action_code LIKE $1 ORDER BY occurred_at, id",
    )
    .bind(action)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// One row as [`audit_rows`] reads it, for an entry about an account: no Workspace, no command, outcome `OK`.
pub fn account_audit(action: &str, actor: Option<Uuid>, user: Uuid, data: Value) -> Value {
    serde_json::json!({
        "workspace_id": null, "actor_user_id": actor, "action_code": action, "outcome_code": "OK",
        "target_kind": "user", "target_id": user, "command_id": null, "data": data,
    })
}

/// Registers a device of `user` for Web Push, as the row the API writes.
pub async fn add_push_subscription(pool: &PgPool, user: Uuid) {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.push_subscriptions (id, user_id, endpoint, p256dh, auth)
         VALUES ($1, $2, $3, 'p256dh', 'auth')",
    )
    .bind(id)
    .bind(user)
    .bind(format!("https://push.example.com/{id}"))
    .execute(pool)
    .await
    .unwrap();
}

pub async fn push_subscriptions(pool: &PgPool, user: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.push_subscriptions WHERE user_id = $1")
        .bind(user)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A migrated database with the bootstrap owner signed in, and the router over it. A test file that
/// needs more (a Project helper, a different reply shape) wraps this in a type of its own and
/// dereferences to it; what is the same everywhere is here.
pub struct Env {
    pub pool: PgPool,
    pub app: axum::Router,
    /// The bootstrap Workspace.
    pub ws: Uuid,
    pub owner: Person,
}

impl Env {
    /// A router with no object storage (files and photos are refused).
    pub async fn new(pool: PgPool) -> Env {
        Env::build(pool, None).await
    }

    /// A router over `objects`.
    pub async fn with_objects(pool: PgPool, objects: ObjectStore) -> Env {
        Env::build(pool, Some(objects)).await
    }

    /// A router that sends e-mail through `mailer`.
    pub async fn with_mailer(pool: PgPool, mailer: penfii_core::mail::Mailer) -> Env {
        Env::build_with(pool, None, Some(std::sync::Arc::new(mailer))).await
    }

    /// A router whose invitation links start with `public_url` (`None`: no service address is set).
    pub async fn with_service_address(
        pool: PgPool,
        public_url: Option<&str>,
        mailer: Option<penfii_core::mail::Mailer>,
    ) -> Env {
        let links = penfii_core::invite_link::InviteLinks::from_public_url(public_url);
        Env::build_full(pool, None, mailer.map(std::sync::Arc::new), links).await
    }

    async fn build(pool: PgPool, objects: Option<ObjectStore>) -> Env {
        Env::build_with(pool, objects, None).await
    }

    async fn build_with(
        pool: PgPool,
        objects: Option<ObjectStore>,
        mailer: Option<std::sync::Arc<penfii_core::mail::Mailer>>,
    ) -> Env {
        let links = penfii_core::invite_link::InviteLinks::from_public_url(Some(
            "https://penfii.example.com",
        ));
        Env::build_full(pool, objects, mailer, links).await
    }

    async fn build_full(
        pool: PgPool,
        objects: Option<ObjectStore>,
        mailer: Option<std::sync::Arc<penfii_core::mail::Mailer>>,
        invite_links: penfii_core::invite_link::InviteLinks,
    ) -> Env {
        let boot = setup(&pool).await;
        let app = penfii_http_api::router_from(penfii_http_api::RouterConfig {
            objects,
            mailer,
            invite_links,
            webhook_kek: Some(webhook_kek()),
            ..penfii_http_api::RouterConfig::new(pool.clone(), limits(), false)
        });
        let cookie = sign_in(&app, OWNER_EMAIL, OWNER_PASSWORD).await;
        Env {
            pool,
            app,
            ws: boot.workspace_id,
            owner: Person {
                id: boot.user_id,
                email: OWNER_EMAIL.into(),
                cookie,
            },
        }
    }

    pub async fn call(&self, who: &Person, method: &str, path: &str, body: Option<Value>) -> Reply {
        call(&self.app, method, path, Some(&who.cookie), body).await
    }

    /// `by` invites `email` to the Workspace with `role`.
    pub async fn invite(&self, by: &Person, email: &str, role: &str) -> Reply {
        self.call(
            by,
            "POST",
            &format!("/v1/workspaces/{}/invitations", self.ws),
            Some(json!({"email": email, "role": role})),
        )
        .await
    }

    /// The owner invites `<name>@penfii.test`, the invitation is accepted, and the person signs in.
    pub async fn person(&self, name: &str, role: &str) -> Person {
        let email = format!("{name}@penfii.test");
        let invitation = self.invite(&self.owner, &email, role).await;
        assert_eq!(
            invitation.status,
            StatusCode::CREATED,
            "{}",
            invitation.body
        );
        let accepted = call(
            &self.app,
            "POST",
            "/v1/invitations/accept",
            None,
            Some(json!({
                "token": invitation.body["inviteToken"],
                "displayName": name,
                "password": MEMBER_PASSWORD
            })),
        )
        .await;
        assert_eq!(accepted.status, StatusCode::CREATED, "{}", accepted.body);
        let cookie = sign_in(&self.app, &email, MEMBER_PASSWORD).await;
        Person {
            id: accepted.body["user"]["id"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap(),
            email,
            cookie,
        }
    }

    /// A person who owns a second, unrelated Workspace called "Other" and is in no other.
    pub async fn outsider(&self) -> Person {
        let person = self.person("outsider", "MEMBER").await;
        sqlx::query("DELETE FROM penfii.workspace_members WHERE user_id = $1")
            .bind(person.id)
            .execute(&self.pool)
            .await
            .unwrap();
        add_workspace(&self.pool, person.id, "Other").await;
        person
    }
}

/// Two database role names no other test uses (roles belong to the server, not to a test database).
pub fn role_names() -> (String, String) {
    let id = Uuid::new_v4().simple().to_string();
    (format!("own_{}", &id[..12]), format!("app_{}", &id[..12]))
}

/// The URL of the test database behind `pool`, signed in as `role`.
pub fn url_as(pool: &PgPool, role: &str, password: &str) -> String {
    let mut url = url::Url::parse(&database_url(pool)).unwrap();
    url.set_username(role).unwrap();
    url.set_password(Some(password)).unwrap();
    url.to_string()
}

/// Provisions an owner role and a runtime role in the database behind `pool` (as the privileged test
/// connection does in `admin-cli db-provision`). Returns the plan that was used.
pub async fn provision_roles(
    pool: &PgPool,
    owner: &str,
    runtime: &str,
) -> penfii_core::provision::Provisioned {
    use sqlx::Connection;
    let mut conn = sqlx::PgConnection::connect(&database_url(pool))
        .await
        .expect("privileged connection");
    penfii_core::provision::provision(
        &mut conn,
        &penfii_core::provision::Provision {
            owner_role: owner.to_string(),
            owner_password: Some("owner-pass".into()),
            runtime_role: runtime.to_string(),
            runtime_password: Some("runtime-pass".into()),
        },
    )
    .await
    .expect("provision")
}

/// The key the test routers encrypt Signature-webhook secrets with (the server reads `PENFII_WEBHOOK_KEK` once, at start).
pub const WEBHOOK_KEK_HEX: &str =
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

pub fn webhook_kek() -> [u8; 32] {
    penfii_core::config::webhook_kek(&|name| {
        (name == "PENFII_WEBHOOK_KEK").then(|| WEBHOOK_KEK_HEX.to_owned())
    })
    .unwrap()
    .unwrap()
}

/// The six-digit code an authenticator app shows for `secret` (the Base32 text the setup answers with,
/// spaces allowed) in the 30-second step `offset` steps from now. RFC 6238 with SHA-1, written out here
/// so the tests do not lean on the server's own implementation.
pub fn totp_code(secret: &str, offset: i64) -> String {
    use hmac::{Hmac, Mac};
    let mut bits = 0u32;
    let mut buffer = 0u32;
    let mut key = Vec::new();
    for ch in secret.chars().filter(|ch| !ch.is_whitespace()) {
        let value = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            '2'..='7' => ch as u32 - '2' as u32 + 26,
            other => panic!("not Base32: {other}"),
        };
        buffer = (buffer << 5) | value;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            key.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    let step = chrono::Utc::now().timestamp() / 30 + offset;
    let mut mac = <Hmac<sha1::Sha1> as Mac>::new_from_slice(&key).unwrap();
    mac.update(&(step as u64).to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let at = (digest[19] & 0x0f) as usize;
    let number = u32::from_be_bytes([
        digest[at] & 0x7f,
        digest[at + 1],
        digest[at + 2],
        digest[at + 3],
    ]);
    format!("{:06}", number % 1_000_000)
}

/// Copies an archived Ticket `count` times straight in the database, for lists too long to make through the API:
/// keys `<prefix>-<first + n>`, titles `Archived <nnnn> <tag>`, in `channel_id` (or none), archived one second
/// apart going back from `newest` with every pair sharing a time (n = 1, 2, ...), every third one an Epic when it
/// has no channel. Returns the ids, n = 1 first.
pub async fn clone_archived(
    pool: &PgPool,
    template: Uuid,
    count: i64,
    first: i64,
    tag: &str,
    channel_id: Option<Uuid>,
    newest: chrono::DateTime<chrono::Utc>,
) -> Vec<Uuid> {
    sqlx::query_scalar(
        "INSERT INTO penfii.tickets
         SELECT (jsonb_populate_record(NULL::penfii.tickets, to_jsonb(t) || jsonb_build_object(
             'id', gen_random_uuid(),
             'public_key', split_part(t.public_key, '-', 1) || '-' || ($3 + g),
             'project_sequence', $3 + g,
             'title', format('Archived %s %s', lpad(g::text, 4, '0'), $4::text),
             'hierarchy_kind', CASE WHEN g % 3 = 0 AND $5::uuid IS NULL THEN 'EPIC' ELSE 'TASK' END,
             'channel_id', $5::uuid,
             'archived_at', $6::timestamptz - make_interval(secs => (g / 2)),
             'description', COALESCE(NULLIF(t.description, 'null'::jsonb), '{}'::jsonb),
             'trashed_at', NULL,
             'purged_at', NULL))).*
         FROM penfii.tickets t, generate_series(1, $2::bigint) g
         WHERE t.id = $1
         ORDER BY g
         RETURNING id",
    )
    .bind(template)
    .bind(count)
    .bind(first)
    .bind(tag)
    .bind(channel_id)
    .bind(newest)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// An S3 object store at `port` of this machine, with the settings the product reads.
pub fn s3_store_at(port: u16) -> ObjectStore {
    let env = std::collections::HashMap::from([
        ("PENFII_S3_ENDPOINT", format!("http://127.0.0.1:{port}")),
        ("PENFII_S3_BUCKET", "outage-test".to_owned()),
        ("PENFII_S3_ACCESS_KEY", "outage-key".to_owned()),
        ("PENFII_S3_SECRET_KEY", "outage-secret".to_owned()),
    ]);
    let lookup = move |name: &str| env.get(name).cloned();
    ObjectStore::from_lookup(&lookup).unwrap().unwrap()
}

/// An S3 object store where nothing listens, as when MinIO is stopped: every request fails to
/// connect.
pub fn stopped_store() -> ObjectStore {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    s3_store_at(port)
}

thread_local! {
    static STATEMENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// The log lines of the test that is capturing them on this thread (see [`capture_logs`]).
    static CAPTURED: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

/// Counts, on the thread that runs it, the SQL statements sqlx logs under `sqlx::query`.
struct StatementCounter;

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for StatementCounter {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        if event.metadata().target() == "sqlx::query" {
            STATEMENTS.with(|count| count.set(count.get() + 1));
        }
    }
}

/// Writes each event of a thread that is capturing as one line: `<level> <target> name=value ...`.
struct LogCapture;

struct Line(String);

impl tracing::field::Visit for Line {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        use std::fmt::Write;
        let _ = write!(self.0, " {}={:?}", field.name(), value);
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LogCapture {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        CAPTURED.with(|captured| {
            if let Some(lines) = captured.borrow_mut().as_mut() {
                let meta = event.metadata();
                let mut line = Line(format!("{} {}", meta.level(), meta.target()));
                event.record(&mut line);
                lines.push(line.0);
            }
        });
    }
}

/// Installs, once for the whole process, the subscriber that the statement counter and the log capture
/// use.
///
/// It is installed once instead of per call: a subscriber set and dropped per call makes tracing
/// recompute, for every callsite, whether anyone listens, and a callsite that other test threads had just
/// seen without a listener could answer "no one" for a moment, so a request counted 0 statements or a
/// captured log was empty. With one subscriber that never goes away the answer cannot change under a test.
fn install_tracing() {
    use tracing_subscriber::layer::SubscriberExt;
    static INSTALLED: std::sync::Once = std::sync::Once::new();
    INSTALLED.call_once(|| {
        let subscriber = tracing_subscriber::registry()
            .with(StatementCounter)
            .with(LogCapture);
        tracing::subscriber::set_global_default(subscriber)
            .expect("no other tracing subscriber is installed in the integration tests");
    });
}

/// What the log of this test says, read while the test runs; stops capturing when dropped.
pub struct LogCaptureGuard;

impl LogCaptureGuard {
    /// The lines captured so far on this thread (`sqlx::test` runs a test and everything it awaits on
    /// one thread, so they are this test's own).
    pub fn lines(&self) -> Vec<String> {
        CAPTURED.with(|captured| captured.borrow().clone().unwrap_or_default())
    }

    pub fn text(&self) -> String {
        self.lines().join("\n")
    }
}

impl Drop for LogCaptureGuard {
    fn drop(&mut self) {
        CAPTURED.with(|captured| *captured.borrow_mut() = None);
    }
}

/// Starts capturing the log lines of the current thread.
pub fn capture_logs() -> LogCaptureGuard {
    install_tracing();
    CAPTURED.with(|captured| *captured.borrow_mut() = Some(Vec::new()));
    LogCaptureGuard
}

/// Runs `request` and returns its answer with the number of PostgreSQL statements it ran. `sqlx::test` runs a test
/// and everything it awaits on one thread, so a per-thread count is that test's own. The subscriber is the one of
/// [`install_tracing`].
pub async fn count_statements<T>(request: impl std::future::Future<Output = T>) -> (T, usize) {
    install_tracing();
    let before = STATEMENTS.with(std::cell::Cell::get);
    let answer = request.await;
    let after = STATEMENTS.with(std::cell::Cell::get);
    (answer, after - before)
}
