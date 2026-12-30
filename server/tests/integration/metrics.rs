//! PFI-339: what `/metrics` of the operator listener counts. Each test makes the trouble and reads the page.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::{FutureExt, StreamExt};
use http_body_util::BodyExt;
use penfii_core::events::{EventRow, HandlerFuture, PgConsumer, Registry, run_until_idle};
use penfii_core::fairness::{Surface, UserGates};
use penfii_core::health::ReceiptHealth;
use penfii_core::metrics::{CLASSES, CONSUMERS, DB_ERRORS, GROUPS, MCP_OUTCOMES, SOCKETS};
use penfii_core::{ChangeNotice, CoreError};
use serde_json::json;
use sqlx::{PgConnection, PgPool, postgres::PgPoolOptions};
use tower::ServiceExt;
use uuid::Uuid;

use crate::common;
use crate::mcp_oauth::{Env, api, modern_call, setup_with, token_for};

/// An API, and the operator listener of the same process.
struct Process {
    env: Env,
    ops: Router,
    health: Arc<ReceiptHealth>,
    metrics: Arc<penfii_core::metrics::Metrics>,
    turns: Arc<UserGates>,
}

async fn process(pool: PgPool) -> Process {
    let mut ops = None;
    let health = ReceiptHealth::new();
    let env = setup_with(pool, |config| {
        config.turns = Arc::new(UserGates::new(1));
        ops = Some(penfii_http_api::OpsState {
            pool: config.pool.clone(),
            open_sockets: config.open_sockets.clone(),
            mailer: None,
            push: None,
            health: health.clone(),
            started_at: chrono::Utc::now(),
            objects: None,
            database_full: config.database_full.clone(),
            metrics: config.metrics.clone(),
            turns: config.turns.clone(),
        });
    })
    .await;
    let ops = ops.unwrap();
    Process {
        env,
        health,
        metrics: ops.metrics.clone(),
        turns: ops.turns.clone(),
        ops: penfii_http_api::ops_router(ops),
    }
}

async fn text_of(app: &Router, path: &str) -> (StatusCode, String) {
    let request = Request::get(path).body(Body::empty()).unwrap();
    let answer = app.clone().oneshot(request).await.unwrap();
    let status = answer.status();
    let bytes = answer.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

impl Process {
    async fn page(&self) -> String {
        let (status, page) = text_of(&self.ops, "/metrics").await;
        assert_eq!(status, StatusCode::OK);
        page
    }

    /// The value of one series, written as in the page without its prefix.
    async fn value(&self, series: &str) -> f64 {
        let page = self.page().await;
        let line = page
            .lines()
            .find_map(|line| line.strip_prefix(&format!("penfii_{series} ")));
        let line = line.unwrap_or_else(|| panic!("no {series} in\n{page}"));
        line.parse().unwrap()
    }
}

/// Fails for the events of one kind.
struct Picky(&'static str);

impl PgConsumer for Picky {
    fn name(&self) -> &'static str {
        "inbox"
    }
    fn accepts(&self, _event_kind: &str) -> bool {
        true
    }
    fn handle<'a>(&'a self, _conn: &'a mut PgConnection, event: &'a EventRow) -> HandlerFuture<'a> {
        let failed = event.kind == self.0;
        Box::pin(async move {
            if failed {
                Err(CoreError::Internal("no".into()))
            } else {
                Ok(())
            }
        })
    }
}

async fn emit(env: &Env, kind: &str) {
    let mut conn = env.pool.acquire().await.unwrap();
    penfii_core::events::emit_simple(
        &mut conn,
        env.workspace_id,
        "WORKSPACE",
        env.workspace_id,
        kind,
        Some(env.owner_id),
        json!({}),
    )
    .await
    .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_label_is_a_word_of_a_fixed_list_and_the_page_stays_small(pool: PgPool) {
    let process = process(pool).await;
    let env = &process.env;
    let token = token_for(env, &env.owner_cookie, "workspace:read ticket:read").await;
    // Requests that carry ids, names and searches, known and unknown.
    let id = Uuid::new_v4();
    let workspace = env.workspace_id;
    for path in [
        "/v1/me".to_owned(),
        format!("/v1/tickets/{id}"),
        format!("/v1/workspaces/{workspace}/search?q=secret-word"),
        format!("/v1/nothing/{id}"),
        format!("/{id}"),
    ] {
        api(&env.app, "GET", &path, Some(&env.owner_cookie), None).await;
    }
    modern_call(&env.app, &token, "ticket_get", json!({"ticketId": id})).await;
    modern_call(&env.app, &token, "workspace_list", json!({})).await;
    // Everything that is only there after a first reading.
    emit(env, "ticket.created").await;
    sqlx::query("INSERT INTO penfii.operator_records(kind, ok, finished_at, last_ok_at, detail) VALUES ('backup', true, now(), now() - interval '1 hour', '{}')")
        .execute(&env.pool)
        .await
        .unwrap();
    process.health.refresh(&env.pool).await.unwrap();
    process.metrics.sample(&env.pool).await.unwrap();
    process.health.set_index_check(Some(index_check(0)));

    let page = process.page().await;
    let bounds = [
        "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "2.5", "5", "10", "+Inf",
    ];
    let mut series = std::collections::HashSet::new();
    let mut typed = std::collections::HashSet::new();
    for line in page.lines() {
        if let Some(kind) = line.strip_prefix("# TYPE ") {
            assert!(
                typed.insert(kind.split(' ').next().unwrap()),
                "twice: {line}"
            );
            continue;
        }
        let (name, value) = line.rsplit_once(' ').unwrap();
        assert!(value.parse::<f64>().is_ok(), "{line}");
        assert!(series.insert(name), "twice: {line}");
        let Some((_, labels)) = name.split_once('{') else {
            continue;
        };
        for label in labels.trim_end_matches('}').split(',') {
            let (label, word) = label.split_once('=').unwrap();
            let word = word.trim_matches('"');
            let known: &[&str] = match label {
                "group" => &GROUPS,
                "class" => &CLASSES,
                "consumer" => &CONSUMERS,
                "outcome" => &MCP_OUTCOMES,
                "surface" => &["web", "mcp"],
                "le" => &bounds,
                "version" => &[penfii_core::doctor::VERSION],
                "kind" if name.contains("db_errors") => &DB_ERRORS,
                "kind" if name.contains("_ws_") => &SOCKETS,
                "kind" => &["ticket", "doc"],
                _ => panic!("{line}"),
            };
            assert!(known.contains(&word), "{line}");
        }
    }
    for text in [
        &id.to_string(),
        &workspace.to_string(),
        "secret-word",
        common::OWNER_EMAIL,
    ] {
        assert!(!page.contains(text), "{text} in\n{page}");
    }
    println!("{} series, {} bytes", series.len(), page.len());
    assert!(series.len() <= 400, "{} series", series.len());
    assert!(page.len() <= 32 * 1024, "{} bytes", page.len());
    // The names of v0.8.0.
    for name in [
        "open_sockets",
        "db_pool_size",
        "db_pool_idle",
        "db_pool_max",
        "mail_send_failures_total",
        "push_send_failures_total",
        "start_time_seconds",
        "dead_deliveries",
        "oldest_waiting_delivery_seconds",
    ] {
        assert!(series.contains(format!("penfii_{name}").as_str()), "{name}");
    }

    let value = async |name: &str| process.value(name).await;
    assert!(value("http_requests_total{group=\"work\",class=\"4xx\"}").await >= 1.0);
    assert!(value("http_requests_total{group=\"other\",class=\"4xx\"}").await >= 2.0);
    assert!(value("http_request_duration_seconds_count{group=\"account\"}").await >= 1.0);
    assert_eq!(value("mcp_calls_total{outcome=\"ok\"}").await, 1.0);
    assert_eq!(value("mcp_calls_total{outcome=\"error\"}").await, 1.0);
    assert!(value("outbox_undispatched").await >= 1.0);
    assert!((3600.0..4000.0).contains(&value("backup_age_seconds").await));
    assert_eq!(value("search_index_difference{kind=\"ticket\"}").await, 2.0);
    // While changes are on their way, a difference says nothing.
    process.health.set_index_check(Some(index_check(1)));
    assert!(!process.page().await.contains("search_index_difference"));

    let (public, _) = text_of(&env.app, "/metrics").await;
    assert_eq!(public, StatusCode::NOT_FOUND);
}

fn index_check(pending: i64) -> penfii_core::search::drift::IndexCheck {
    let kind = |kind, expected, indexed| penfii_core::search::drift::KindCount {
        kind,
        expected,
        indexed,
    };
    penfii_core::search::drift::IndexCheck {
        checked_at: chrono::Utc::now(),
        pending,
        moved: false,
        kinds: vec![kind("ticket", 5, 3), kind("doc", 1, 1)],
    }
}

/// The consumers of the server are those the page has a label for.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_page_knows_every_consumer(pool: PgPool) {
    let client = penfii_core::search::client::OsClient::new(
        penfii_core::search::client::OsConfig::with_prefix("http://127.0.0.1:1", "penfii"),
    )
    .unwrap();
    let engine = penfii_core::search::SearchEngine::new(pool, client);
    let registry = penfii_core::consumers::registry_with_push(
        Some(&engine),
        Some(tokio::sync::broadcast::channel(1).0),
        None,
        Some(penfii_core::files::ObjectStore::in_memory()),
    );
    let pg = registry.pg.iter().map(|c| c.name());
    let mut names: Vec<_> = pg
        .chain(registry.external.iter().map(|c| c.name()))
        .collect();
    let mut known = CONSUMERS.to_vec();
    names.sort_unstable();
    known.sort_unstable();
    assert_eq!(names, known);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_delivery_that_is_given_up_counts_as_a_failure_and_the_others_as_done(pool: PgPool) {
    let process = process(pool).await;
    let env = &process.env;
    let registry = Registry {
        pg: vec![Arc::new(Picky("ticket.created"))],
        max_attempts: 1,
        metrics: process.metrics.clone(),
        ..Registry::default()
    };
    // What the setup wrote.
    run_until_idle(&env.pool, &registry).await.unwrap();
    let before = process
        .value("deliveries_done_total{consumer=\"inbox\"}")
        .await;
    emit(env, "ticket.created").await;
    emit(env, "ticket.updated").await;
    emit(env, "ticket.updated").await;
    run_until_idle(&env.pool, &registry).await.unwrap();
    process.health.refresh(&env.pool).await.unwrap();
    for (name, expected) in [
        ("deliveries_done_total{consumer=\"inbox\"}", before + 2.0),
        ("delivery_failures_total{consumer=\"inbox\"}", 1.0),
        ("delivery_failures_total{consumer=\"search\"}", 0.0),
        ("dead_deliveries", 1.0),
        ("deliveries_due{consumer=\"inbox\"}", 0.0),
        ("outbox_undispatched", 0.0),
    ] {
        assert_eq!(process.value(name).await, expected, "{name}");
    }

    // Brought back and not yet handled: it is due.
    sqlx::query("UPDATE penfii.consumer_receipts SET state='PENDING', available_at = now() - interval '7 seconds' WHERE state='DEAD'")
        .execute(&env.pool)
        .await
        .unwrap();
    process.health.refresh(&env.pool).await.unwrap();
    assert_eq!(
        process.value("deliveries_due{consumer=\"inbox\"}").await,
        1.0
    );
    let waited = "delivery_oldest_waiting_seconds{consumer=\"inbox\"}";
    assert!(process.value(waited).await >= 7.0);
}

/// The queue behind a person's one turn is full: the next request is refused, and counted where it came in.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_refused_request_is_counted_and_so_is_who_was_in_front(pool: PgPool) {
    let process = process(pool).await;
    let env = &process.env;
    let user = env.owner_id;
    for (surface, behind) in [(Surface::Web, 0.0), (Surface::Mcp, 1.0)] {
        let refused = process
            .value("request_turns_refused_total{surface=\"web\"}")
            .await;
        let held = process.turns.enter(user, surface).await.unwrap();
        let mut queue = Vec::new();
        while process.turns.waiting(user) < 128 {
            let mut place = Box::pin(process.turns.enter(user, Surface::Mcp));
            assert!((&mut place).now_or_never().is_none());
            queue.push(place);
        }
        let answer = api(&env.app, "GET", "/v1/me", Some(&env.owner_cookie), None).await;
        assert_eq!(answer.status, StatusCode::TOO_MANY_REQUESTS);
        let value = async |name: &str| process.value(name).await;
        assert_eq!(
            value("request_turns_refused_total{surface=\"web\"}").await,
            refused + 1.0
        );
        assert_eq!(
            value("request_turns_wait_seconds_count{surface=\"web\"}").await,
            refused + 1.0
        );
        assert_eq!(
            value("request_turns_web_waited_behind_mcp_total").await,
            behind
        );
        assert_eq!(
            value("http_requests_total{group=\"account\",class=\"429\"}").await,
            refused + 1.0
        );
        drop((queue, held));
    }
    let refused = process
        .value("request_turns_refused_total{surface=\"mcp\"}")
        .await;
    assert_eq!(refused, 0.0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_socket_that_fell_behind_is_counted(pool: PgPool) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let process = process(pool).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = process.env.app.clone();
    tokio::spawn(async move {
        let app = app.into_make_service_with_connect_info::<std::net::SocketAddr>();
        axum::serve(listener, app).await.unwrap()
    });
    let mut request = format!("ws://{address}/v1/ws/user")
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert("cookie", process.env.owner_cookie.parse().unwrap());
    headers.insert("origin", format!("http://{address}").parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    socket.next().await.unwrap().unwrap();
    assert_eq!(process.value("ws_opened_total{kind=\"user\"}").await, 1.0);
    assert_eq!(process.value("ws_lagged_total{kind=\"user\"}").await, 0.0);

    // More at once than the channel keeps, and nothing that is for this person: only the lag makes the socket speak.
    let changes = &process.env.changes;
    let nobody = ChangeNotice::Session {
        user_id: Uuid::new_v4(),
    };
    let flood = async {
        loop {
            for _ in 0..1000 {
                changes.send(nobody.clone()).unwrap();
            }
            tokio::task::yield_now().await;
        }
    };
    tokio::select! {
        frame = socket.next() => frame.unwrap().unwrap(),
        never = flood => never,
    };
    assert!(process.value("ws_lagged_total{kind=\"user\"}").await >= 1.0);
    let answered = "http_requests_total{group=\"ws\",class=\"2xx\"}";
    assert_eq!(process.value(answered).await, 1.0);
    let page = process.page().await;
    assert!(!page.contains("duration_seconds_count{group=\"ws\"}"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_probe_that_got_no_connection_is_counted_with_its_wait(pool: PgPool) {
    let process = process(pool.clone()).await;
    let busy = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let _held = busy.acquire().await.unwrap();
    // The clock stands still but for waiting, so the probe waits exactly as long as the pool lets it.
    // The errors are those of the whole process, and other tests make some too.
    let name = "db_errors_total{kind=\"pool_timeout\"}";
    let before = process.value(name).await;
    tokio::time::pause();
    let probed = process.metrics.sample(&busy).await;
    tokio::time::resume();
    assert!(probed.is_err());
    let after = process.value(name).await;
    assert!(after > before, "{before} {after}");
    assert_eq!(process.value("db_pool_probe_seconds_count").await, 1.0);
    for (bound, probes) in [("2.5", 0.0), ("5", 1.0)] {
        let bucket = format!("db_pool_probe_seconds_bucket{{le=\"{bound}\"}}");
        assert_eq!(process.value(&bucket).await, probes, "{bound}");
    }
    assert!(!process.page().await.contains("db_lock_waiting"));
}

/// The role core-api runs with sees its own connections wait for a lock.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_runtime_role_sees_how_many_of_its_connections_wait_for_a_lock(pool: PgPool) {
    let process = process(pool.clone()).await;
    let (owner_role, runtime_role) = common::role_names();
    common::provision_roles(&pool, &owner_role, &runtime_role).await;
    let url = common::url_as(&pool, &runtime_role, "runtime-pass");
    let runtime = PgPoolOptions::new().connect(&url).await.unwrap();
    process.metrics.sample(&runtime).await.unwrap();
    assert_eq!(process.value("db_lock_waiting").await, 0.0);

    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.workspaces IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    // One that waits as the runtime role, and one of another role, which is not core-api's.
    let waiting = [&runtime, &pool].map(|from| {
        let from = from.clone();
        tokio::spawn(async move {
            sqlx::query("SELECT count(*) FROM penfii.workspaces")
                .execute(&from)
                .await
        })
    });
    // The privileged connection sees both; only then the runtime role is asked.
    let both = "SELECT count(*) = 2 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    while !sqlx::query_scalar::<_, bool>(both)
        .fetch_one(&mut *lock)
        .await
        .unwrap()
    {
        assert!(waiting.iter().all(|reader| !reader.is_finished()));
    }
    // A waiting connection wakes for a moment to look for a deadlock: one of a few readings must see it.
    let mut seen = 0;
    for _ in 0..20 {
        process.metrics.sample(&runtime).await.unwrap();
        seen = seen.max(process.metrics.lock_waiting.load(Ordering::Relaxed));
    }
    assert_eq!(seen, 1);
    lock.rollback().await.unwrap();
    for reader in waiting {
        reader.await.unwrap().unwrap();
    }
}
