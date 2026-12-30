//! `penfii_core::doctor` (PFI-268) against a real database with the runtime role, a fake object store, a fake
//! OpenSearch, a fake SMTP server and the operator listener: each fault shows in its own check and in no other.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use futures_util::StreamExt;
use penfii_core::doctor::{self, Report, Status, Targets};
use penfii_core::files::ObjectStore;
use penfii_core::mail::{MailSetup, Security, SmtpConfig};
use penfii_core::search::client::{OsClient, OsConfig};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::common;
use crate::common::smtp::{FakeSmtp, Mode};

const ORDER: [&str; 14] = [
    "database",
    "schema",
    "collation",
    "api",
    "storage",
    "search",
    "disk",
    "deliveries",
    "mail",
    "push",
    "background",
    "backup",
    "files",
    "config",
];

/// Just enough of OpenSearch: cluster health, the disk of the node and the index settings.
#[derive(Clone)]
struct Cluster {
    health: Arc<Mutex<&'static str>>,
    free_percent: Arc<Mutex<u64>>,
    read_only: Arc<Mutex<bool>>,
    /// Documents in the message index; `None` while the index does not exist.
    count: Arc<Mutex<Option<i64>>>,
}

impl Cluster {
    async fn start() -> (Cluster, String) {
        let cluster = Cluster {
            health: Arc::new(Mutex::new("green")),
            free_percent: Arc::new(Mutex::new(50)),
            read_only: Arc::new(Mutex::new(false)),
            count: Arc::new(Mutex::new(Some(0))),
        };
        let app = axum::Router::new()
            .fallback(
                |State(cluster): State<Cluster>, request: Request| async move {
                    let path = request.uri().path();
                    let body = if path == "/_cluster/health" {
                        json!({"status": *cluster.health.lock().unwrap()})
                    } else if path == "/_nodes/stats/fs" {
                        let free = *cluster.free_percent.lock().unwrap();
                        json!({"nodes": {"one": {"fs": {"total": {
                        "total_in_bytes": 100u64 << 30, "available_in_bytes": free << 30}}}}})
                    } else if path.ends_with("/_settings") {
                        let block = cluster.read_only.lock().unwrap().to_string();
                        json!({"penfii-messages-1": {"settings": {
                        "index.blocks.read_only_allow_delete": block}}})
                    } else if let Some(count) = cluster
                        .count
                        .lock()
                        .unwrap()
                        .filter(|_| path == "/penfii-message/_count")
                    {
                        json!({ "count": count })
                    } else {
                        return (StatusCode::NOT_FOUND, "{}").into_response();
                    };
                    axum::Json(body).into_response()
                },
            )
            .with_state(cluster.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (cluster, url)
    }
}

struct World {
    pool: PgPool,
    cluster: Cluster,
    search_url: String,
    smtp: FakeSmtp,
    objects: ObjectStore,
    ops_url: String,
    app_addr: std::net::SocketAddr,
    database_url: String,
    owner: uuid::Uuid,
    workspace: uuid::Uuid,
}

impl World {
    /// A migrated database read with the runtime role, as `admin-cli` reads it, and every service up.
    async fn new(pool: PgPool) -> World {
        let made = common::setup(&pool).await;
        let (owner_role, runtime_role) = common::role_names();
        common::provision_roles(&pool, &owner_role, &runtime_role).await;
        // A recent backup, so that each test sees only the fault it makes.
        record(
            &pool,
            "backup",
            true,
            Some(1),
            r#"{"class":"consistent","bytes":10,"offsite":"off"}"#,
        )
        .await;
        let database_url = common::url_as(&pool, &runtime_role, "runtime-pass");
        let (cluster, search_url) = Cluster::start().await;
        let smtp = FakeSmtp::start(Mode::Accept).await;
        let objects = ObjectStore::in_memory();

        let sockets = Arc::default();
        let metrics = Arc::<penfii_core::metrics::Metrics>::default();
        let turns = Arc::new(penfii_core::fairness::UserGates::new(1));
        let database_full = penfii_http_api::DatabaseFullMark::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let app_addr = listener.local_addr().unwrap();
        let app = penfii_http_api::router_from(penfii_http_api::RouterConfig {
            open_sockets: Arc::clone(&sockets),
            database_full: database_full.clone(),
            metrics: Arc::clone(&metrics),
            turns: Arc::clone(&turns),
            ..penfii_http_api::RouterConfig::new(pool.clone(), common::limits(), false)
        });
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let health = penfii_core::health::ReceiptHealth::new();
        health.refresh(&pool).await.unwrap();
        let ops = penfii_http_api::ops_router(penfii_http_api::OpsState {
            pool: pool.clone(),
            open_sockets: sockets,
            mailer: Some(Arc::new(smtp.mailer(Duration::from_secs(5)))),
            push: None,
            health,
            started_at: chrono::Utc::now(),
            objects: Some(objects.clone()),
            database_full,
            metrics,
            turns,
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ops_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, ops).await.unwrap() });
        World {
            pool,
            cluster,
            search_url,
            smtp,
            objects,
            ops_url,
            app_addr,
            database_url,
            owner: made.user_id,
            workspace: made.workspace_id,
        }
    }

    fn targets(&self) -> Targets {
        Targets {
            database: self.database_url.parse().unwrap(),
            objects: Ok(Some(self.objects.clone())),
            search: Ok(Some(
                OsClient::new(OsConfig::with_prefix(&self.search_url, "penfii")).unwrap(),
            )),
            mail: Ok(MailSetup::On(SmtpConfig {
                host: "127.0.0.1".into(),
                port: self.smtp.port,
                security: Security::None,
                credentials: None,
                from: "Penfii <penfii@example.com>".into(),
                public_url: common::PUBLIC_ORIGIN.into(),
                timeout: Duration::from_secs(5),
            })),
            ops_url: Some(self.ops_url.clone()),
            public_url: Some(common::PUBLIC_ORIGIN.into()),
            webhook_kek_set: true,
            mfa_key_set: false,
            push_configured: true,
            backup_max_age_hours: 48,
            limit: Duration::from_secs(10),
        }
    }

    async fn report(&self) -> Report {
        doctor::run(&self.targets()).await
    }
}

/// An operator job's record, finished (and, when it went well, last successful) this many hours ago.
async fn record(pool: &PgPool, kind: &str, ok: bool, hours: Option<i64>, detail: &str) {
    sqlx::query(
        "INSERT INTO penfii.operator_records (kind, ok, finished_at, last_ok_at, detail)
         VALUES ($1, $2, now(), now() - make_interval(hours => $3::int), $4::jsonb)
         ON CONFLICT (kind) DO UPDATE SET ok = excluded.ok, last_ok_at = excluded.last_ok_at, detail = excluded.detail",
    )
    .bind(kind)
    .bind(ok)
    .bind(hours)
    .bind(detail)
    .execute(pool)
    .await
    .unwrap();
}

/// The checks that are not `ok` or `skip`.
fn troubled(report: &Report) -> Vec<(&'static str, Status)> {
    report
        .checks
        .iter()
        .filter(|check| check.status > Status::Ok)
        .map(|check| (check.id, check.status))
        .collect()
}

fn names(value: &Value) -> Vec<&str> {
    let mut names: Vec<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    names.sort_unstable();
    names
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_healthy_installation_reports_every_check_with_its_documented_values(pool: PgPool) {
    let world = World::new(pool).await;
    record(
        &world.pool,
        "backup",
        true,
        Some(1),
        r#"{"class":"consistent","bytes":10,"offsite":"ok"}"#,
    )
    .await;
    record(&world.pool, "backup_rehearsal", true, Some(1), "{}").await;
    record(
        &world.pool,
        "files_verify",
        true,
        Some(1),
        r#"{"orphans":0,"missing":0}"#,
    )
    .await;
    let report = world.report().await;
    assert_eq!(troubled(&report), [], "{}", report.json());
    let json = report.json();
    assert_eq!(json["status"], "ok");
    assert_eq!(json["version"], doctor::VERSION);
    let checks = json["checks"].as_array().unwrap();
    assert_eq!(
        checks
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ORDER
    );
    assert!(checks.iter().all(|c| c.get("nextAction").is_none()));
    let fields: &[(&str, &[&str])] = &[
        (
            "database",
            &[
                "connections",
                "longestQuerySeconds",
                "maxConnections",
                "pingMs",
                "serverVersion",
                "sizeBytes",
            ],
        ),
        ("schema", &["applied", "expected"]),
        ("collation", &["actual", "database", "recorded"]),
        (
            "api",
            &[
                "mailFailures",
                "openSockets",
                "poolIdle",
                "poolSize",
                "pushFailures",
                "reachable",
                "toolVersion",
                "version",
            ],
        ),
        ("storage", &["reachable", "recordedBytes"]),
        ("search", &["dead", "drift", "pending", "status"]),
        ("disk", &["availableBytes", "totalBytes"]),
        ("deliveries", &["dead", "oldestWaitingSeconds"]),
        ("mail", &["configured", "invitationsFailed24h", "reachable"]),
        ("push", &["configured", "failingSubscriptions"]),
        (
            "background",
            &[
                "automationOverdue",
                "outboxOldestSeconds",
                "remindersOverdue",
                "sprintArchivesOverdue",
            ],
        ),
        (
            "backup",
            &[
                "ageHours",
                "class",
                "lastRehearsalAt",
                "lastSuccessAt",
                "offsite",
            ],
        ),
        ("files", &["lastVerifiedAt", "missing", "orphans"]),
        (
            "config",
            &[
                "mfaKeySet",
                "opsListener",
                "publicUrlUsable",
                "webhookKekSet",
            ],
        ),
    ];
    for (id, expected) in fields {
        let check = checks.iter().find(|c| c["id"] == *id).unwrap();
        assert_eq!(names(&check["values"]), *expected, "{id}");
        assert!(
            check["values"]
                .as_object()
                .unwrap()
                .values()
                .all(|v| !v.is_null()),
            "{id}: {check}"
        );
    }
    // The mail check signs in and sends nothing.
    assert!(world.smtp.received().is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_fault_of_one_service_shows_in_its_check_alone(pool: PgPool) {
    let world = World::new(pool).await;

    world.objects.simulate_outage(true);
    let report = world.report().await;
    assert_eq!(troubled(&report), [("storage", Status::Fail)]);
    world.objects.simulate_outage(false);

    *world.cluster.health.lock().unwrap() = "red";
    let report = world.report().await;
    assert_eq!(troubled(&report), [("search", Status::Fail)]);
    assert_eq!(report.check("disk").unwrap().status, Status::Ok);
    *world.cluster.health.lock().unwrap() = "yellow";

    for (free, status) in [
        (15, None),
        (14, Some(Status::Warn)),
        (4, Some(Status::Fail)),
    ] {
        *world.cluster.free_percent.lock().unwrap() = free;
        let expected: Vec<_> = status.map(|status| ("disk", status)).into_iter().collect();
        assert_eq!(troubled(&world.report().await), expected, "{free}% free");
    }
    *world.cluster.free_percent.lock().unwrap() = 50;
    *world.cluster.read_only.lock().unwrap() = true;
    assert_eq!(troubled(&world.report().await), [("disk", Status::Fail)]);
    *world.cluster.read_only.lock().unwrap() = false;

    // A ready message index: it holds what the database has, then one more, then it is gone.
    sqlx::query(
        "INSERT INTO penfii.search_index_state (kind, mapping_version, live_index, phase)
         VALUES ('message', 1, 'penfii-message-1', 'READY')",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    let report = world.report().await;
    assert_eq!(troubled(&report), []);
    assert_eq!(report.check("search").unwrap().values["drift"], 0);
    *world.cluster.count.lock().unwrap() = Some(1);
    let report = world.report().await;
    assert_eq!(troubled(&report), [("search", Status::Warn)]);
    assert_eq!(report.check("search").unwrap().values["drift"], 1);
    *world.cluster.count.lock().unwrap() = None;
    assert_eq!(troubled(&world.report().await), [("search", Status::Warn)]);
    *world.cluster.count.lock().unwrap() = Some(0);

    world.smtp.set(Mode::Reject);
    let report = world.report().await;
    assert_eq!(troubled(&report), [("mail", Status::Fail)]);
    assert!(!report.json().to_string().contains("marker-smtp-reply"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn stuck_and_failed_work_warns_in_its_own_check(pool: PgPool) {
    let world = World::new(pool).await;

    sqlx::query(
        "INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
         VALUES ($1, $2, 'WORKSPACE', $2, 'test.event', 'SYSTEM', $1)",
    )
    .bind(uuid::Uuid::from_u128(7))
    .bind(world.workspace)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.consumer_receipts (event_id, consumer, state, seq) VALUES ($1, 'inbox', 'DEAD', 1)",
    )
    .bind(uuid::Uuid::from_u128(7))
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        troubled(&world.report().await),
        [("deliveries", Status::Warn)]
    );
    sqlx::query("DELETE FROM penfii.consumer_receipts")
        .execute(&world.pool)
        .await
        .unwrap();

    sqlx::query(
        "INSERT INTO penfii.later_items (id, user_id, workspace_id, kind, target_id)
         VALUES ($1, $2, $3, 'MESSAGE', $1)",
    )
    .bind(uuid::Uuid::from_u128(8))
    .bind(world.owner)
    .bind(world.workspace)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.reminders (id, user_id, workspace_id, target_kind, target_id, later_id, due_at, time_zone)
         VALUES ($1, $2, $3, 'MESSAGE', $1, $1, now() - interval '11 minutes', 'UTC')",
    )
    .bind(uuid::Uuid::from_u128(8))
    .bind(world.owner)
    .bind(world.workspace)
    .execute(&world.pool)
    .await
    .unwrap();
    let report = world.report().await;
    assert_eq!(troubled(&report), [("background", Status::Warn)]);
    assert_eq!(
        report.check("background").unwrap().values["remindersOverdue"],
        1
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_backup_and_files_checks_follow_the_recorded_runs(pool: PgPool) {
    let world = World::new(pool).await;
    sqlx::query("DELETE FROM penfii.operator_records")
        .execute(&world.pool)
        .await
        .unwrap();
    let report = world.report().await;
    // A new installation: no backup yet is a warning, no comparison yet is not.
    assert_eq!(troubled(&report), [("backup", Status::Warn)]);
    assert_eq!(report.check("files").unwrap().status, Status::Skip);

    let good = r#"{"class":"consistent","bytes":10,"offsite":"off"}"#;
    let failed_copy = r#"{"class":"consistent","bytes":10,"offsite":"failed"}"#;
    for (ok, hours, detail, expected, summary) in [
        (true, Some(47), good, Status::Ok, "recent"),
        (true, Some(48), good, Status::Warn, "the last backup is old"),
        (
            true,
            Some(1),
            failed_copy,
            Status::Warn,
            "the off-site copy failed",
        ),
        (false, Some(1), good, Status::Fail, "the last backup failed"),
        (false, None, good, Status::Fail, "the last backup failed"),
    ] {
        record(&world.pool, "backup", ok, hours, detail).await;
        let report = world.report().await;
        let check = report.check("backup").unwrap();
        assert_eq!(
            (check.status, check.summary),
            (expected, summary),
            "{hours:?} {detail}"
        );
    }
    record(&world.pool, "backup", true, Some(1), good).await;

    // A rehearsal that failed shows, but not instead of what is wrong with the backup itself.
    record(&world.pool, "backup_rehearsal", false, None, "{}").await;
    let report = world.report().await;
    let check = report.check("backup").unwrap();
    assert_eq!(
        (check.status, check.summary),
        (Status::Warn, "the last restore rehearsal failed")
    );
    record(&world.pool, "backup", false, Some(1), good).await;
    let report = world.report().await;
    assert_eq!(
        report.check("backup").unwrap().summary,
        "the last backup failed"
    );
    record(&world.pool, "backup", true, Some(1), good).await;
    record(&world.pool, "backup_rehearsal", true, Some(1), "{}").await;

    for (detail, expected) in [
        (r#"{"orphans":0,"missing":0}"#, Status::Ok),
        (r#"{"orphans":2,"missing":0}"#, Status::Warn),
        (r#"{"orphans":2,"missing":1}"#, Status::Fail),
    ] {
        record(&world.pool, "files_verify", true, Some(0), detail).await;
        let report = world.report().await;
        assert_eq!(report.check("files").unwrap().status, expected, "{detail}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_backup_made_by_another_tool_is_reported_by_what_was_recorded(pool: PgPool) {
    use penfii_core::doctor::{Offsite, record_backup};
    let world = World::new(pool).await;
    // `admin-cli` records with the runtime role.
    let runtime = PgPool::connect(&world.database_url).await.unwrap();
    sqlx::query("DELETE FROM penfii.operator_records")
        .execute(&world.pool)
        .await
        .unwrap();
    let report = world.report().await;
    assert_eq!(
        report.check("backup").unwrap().summary,
        "no backup recorded"
    );

    record_backup(&runtime, true, true, Offsite::Off)
        .await
        .unwrap();
    let report = world.report().await;
    assert_eq!(troubled(&report), []);
    let check = report.check("backup").unwrap();
    assert_eq!(check.summary, "recent (reported by another tool)");
    let succeeded = check.values["lastSuccessAt"].clone();

    for (ok, verified, offsite, expected, summary) in [
        (
            true,
            false,
            Offsite::Off,
            Status::Warn,
            "the last backup was not verified",
        ),
        (
            true,
            true,
            Offsite::Failed,
            Status::Warn,
            "the off-site copy failed",
        ),
        (
            false,
            false,
            Offsite::Off,
            Status::Fail,
            "the last backup failed",
        ),
    ] {
        record_backup(&runtime, true, true, Offsite::Ok)
            .await
            .unwrap();
        record_backup(&runtime, ok, verified, offsite)
            .await
            .unwrap();
        let report = world.report().await;
        let check = report.check("backup").unwrap();
        assert_eq!((check.status, check.summary), (expected, summary));
        assert!(check.next_action.unwrap().contains("backup-record"));
    }

    // A failure keeps the time of the last success.
    record_backup(&runtime, true, true, Offsite::Off)
        .await
        .unwrap();
    let before = world.report().await.check("backup").unwrap().values["lastSuccessAt"].clone();
    assert_ne!(before, succeeded);
    record_backup(&runtime, false, false, Offsite::Off)
        .await
        .unwrap();
    let report = world.report().await;
    assert_eq!(
        report.check("backup").unwrap().values["lastSuccessAt"],
        before
    );

    sqlx::query("UPDATE penfii.operator_records SET ok = true, last_ok_at = now() - interval '48 hours', detail = '{\"class\":\"external\",\"offsite\":\"off\"}'")
        .execute(&world.pool)
        .await
        .unwrap();
    let report = world.report().await;
    assert_eq!(
        report.check("backup").unwrap().summary,
        "the last backup is old"
    );
    runtime.close().await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_database_ahead_of_this_build_fails_the_schema_check_alone(pool: PgPool) {
    let world = World::new(pool).await;
    sqlx::query(
        "INSERT INTO penfii._sqlx_migrations (version, description, success, checksum, execution_time)
         VALUES (9999, 'from a newer build', true, '\\x00', 0)",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    let report = world.report().await;
    assert_eq!(troubled(&report), [("schema", Status::Fail)]);
    assert_eq!(report.check("schema").unwrap().values["applied"], 9999);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn without_the_database_the_other_checks_still_answer(pool: PgPool) {
    let mut world = World::new(pool).await;
    // A port where nothing listens.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    world.database_url = format!("postgres://penfii_app:x@127.0.0.1:{port}/penfii");
    let report = world.report().await;
    assert_eq!(troubled(&report), [("database", Status::Fail)]);
    for id in ["schema", "collation", "deliveries", "background"] {
        assert_eq!(report.check(id).unwrap().status, Status::Skip, "{id}");
    }
    for id in ["api", "storage", "search", "disk", "mail"] {
        assert_eq!(report.check(id).unwrap().status, Status::Ok, "{id}");
    }

    let mut targets = world.targets();
    targets.ops_url = Some(format!("http://127.0.0.1:{port}"));
    let report = doctor::run(&targets).await;
    assert_eq!(
        troubled(&report),
        [("database", Status::Fail), ("api", Status::Fail)]
    );
}

/// Nothing about a person, a file or a secret is in the report, nor on the operator listener.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn neither_the_report_nor_the_operator_listener_names_anything(pool: PgPool) {
    let world = World::new(pool).await;
    sqlx::query(
        "UPDATE penfii.users SET display_name = 'marker-person', email = 'marker-mail@penfii.test'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.files (id, workspace_id, storage_key, filename, byte_size, state, created_by)
         VALUES ($1, $2, 'marker-key', 'marker-file.pdf', 5, 'AVAILABLE', $3)",
    )
    .bind(uuid::Uuid::from_u128(9))
    .bind(world.workspace)
    .bind(world.owner)
    .execute(&world.pool)
    .await
    .unwrap();
    let mut targets = world.targets();
    targets.public_url = Some("https://marker-user:marker-secret@penfii.example.com".into());
    let report = doctor::run(&targets).await;
    assert_eq!(report.check("storage").unwrap().values["recordedBytes"], 5);

    let get = |path: &str| {
        let url = format!("{}{path}", world.ops_url);
        async move { reqwest::get(url).await.unwrap().text().await.unwrap() }
    };
    let status = get("/status").await;
    let metrics = get("/metrics").await;
    let everything = format!("{} {status} {metrics}", report.json());
    for marker in ["marker-", "@penfii", "postgres://", "runtime-pass"] {
        assert!(!everything.contains(marker), "{marker} in {everything}");
    }
    assert!(
        metrics.contains("\npenfii_dead_deliveries 0\n"),
        "{metrics}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_write_the_api_was_refused_as_full_shows_as_a_storage_warning(pool: PgPool) {
    let world = World::new(pool).await;
    assert_eq!(troubled(&world.report().await), []);
    world.objects.fill_up(1);
    assert!(world.objects.put("any", vec![1u8]).await.is_err());
    assert_eq!(troubled(&world.report().await), [("storage", Status::Warn)]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_write_the_full_database_refused_shows_as_a_database_warning(pool: PgPool) {
    let world = World::new(pool).await;
    // As PostgreSQL answers when its volume has no room: SQLSTATE 53100 on the write.
    for statement in [
        "CREATE FUNCTION penfii.no_room() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE = '53100'; END $$",
        "CREATE TRIGGER no_room BEFORE INSERT ON penfii.sessions FOR EACH ROW EXECUTE FUNCTION penfii.no_room()",
    ] {
        sqlx::query(statement).execute(&world.pool).await.unwrap();
    }
    assert_eq!(troubled(&world.report().await), []);
    let refused = reqwest::Client::new()
        .post(format!("http://{}/v1/session/login", world.app_addr))
        .header("x-penfii-client", "1")
        .header("content-type", "application/json")
        .body(json!({"email": common::OWNER_EMAIL, "password": common::OWNER_PASSWORD}).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status().as_u16(), 507);
    assert_eq!(
        troubled(&world.report().await),
        [("database", Status::Warn)]
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_operator_listener_counts_open_sockets_and_the_public_router_has_no_status(
    pool: PgPool,
) {
    let world = World::new(pool).await;
    let app = penfii_http_api::router(world.pool.clone(), common::limits(), false, None);
    let cookie = common::sign_in(&app, common::OWNER_EMAIL, common::OWNER_PASSWORD).await;
    let mut request = format!("ws://{}/v1/ws/user", world.app_addr)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    request.headers_mut().insert(
        "origin",
        format!("http://{}", world.app_addr).parse().unwrap(),
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    // The first frame comes from the handler that holds the count.
    socket.next().await.unwrap().unwrap();
    let report = world.report().await;
    assert_eq!(report.check("api").unwrap().values["openSockets"], 1);

    for path in ["status", "metrics"] {
        let public = reqwest::get(format!("http://{}/{path}", world.app_addr))
            .await
            .unwrap();
        assert_eq!(public.status().as_u16(), 404, "{path}");
    }
}
