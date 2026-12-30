//! `admin-cli doctor` (PFI-268): one look at everything an operator of the server can do something about.
//!
//! The rules:
//! - it only reads. The database session is read only, and nothing is repaired;
//! - each check has its own time limit, and one that fails never stops the others. The command works while
//!   PostgreSQL or core-api is down;
//! - nothing about people or content is in the report: no address, name, file name, token, connection string or
//!   mail server reply. `summary` and `next_action` are fixed texts of this file, and the values are numbers,
//!   versions, switches and fixed words, so the output is safe to paste into a support request.

use std::future::Future;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Connection, Executor, PgConnection, PgPool, Row};

use crate::files::ObjectStore;
use crate::mail::{MailSetup, Mailer};
use crate::search::client::{Method, OsClient};

/// The version of this build, which every crate of the server shares.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// What is looked at. An `Err` is a setting that is there and cannot be used; `None` is a part that is not
/// configured.
pub struct Targets {
    pub database: PgConnectOptions,
    pub objects: Result<Option<ObjectStore>, ()>,
    pub search: Result<Option<OsClient>, ()>,
    pub mail: Result<MailSetup, ()>,
    /// The base address of core-api's operator listener (`PENFII_OPS_URL`).
    pub ops_url: Option<String>,
    pub public_url: Option<String>,
    /// Whether the two keys and the Web Push key are set. Their values never come here.
    pub webhook_kek_set: bool,
    pub mfa_key_set: bool,
    pub push_configured: bool,
    /// The last successful backup may be this old before `backup` warns (PENFII_BACKUP_MAX_AGE_HOURS).
    pub backup_max_age_hours: u64,
    /// How long each check may take.
    pub limit: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Status {
    Skip,
    Ok,
    Warn,
    Fail,
}

impl Status {
    pub fn word(self) -> &'static str {
        match self {
            Status::Skip => "skip",
            Status::Ok => "ok",
            Status::Warn => "warn",
            Status::Fail => "fail",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Check {
    pub id: &'static str,
    pub status: Status,
    pub summary: &'static str,
    /// Only with `Warn` and `Fail`.
    pub next_action: Option<&'static str>,
    pub values: Map<String, Value>,
    /// The values the text output shows, in order: the few that explain the status.
    pub shown: &'static [&'static str],
}

impl Check {
    fn new(id: &'static str, status: Status, summary: &'static str) -> Self {
        Self {
            id,
            status,
            summary,
            next_action: None,
            values: Map::new(),
            shown: &[],
        }
    }
    fn ok(id: &'static str, summary: &'static str) -> Self {
        Self::new(id, Status::Ok, summary)
    }
    fn skip(id: &'static str, summary: &'static str) -> Self {
        Self::new(id, Status::Skip, summary)
    }
    fn warn(id: &'static str, summary: &'static str, next: &'static str) -> Self {
        let mut check = Self::new(id, Status::Warn, summary);
        check.next_action = Some(next);
        check
    }
    fn fail(id: &'static str, summary: &'static str, next: &'static str) -> Self {
        let mut check = Self::new(id, Status::Fail, summary);
        check.next_action = Some(next);
        check
    }
    fn value(mut self, name: &str, value: impl Into<Value>) -> Self {
        self.values.insert(name.to_owned(), value.into());
        self
    }
    fn show(mut self, names: &'static [&'static str]) -> Self {
        self.shown = names;
        self
    }
}

#[derive(Debug, Clone)]
pub struct Report {
    pub version: &'static str,
    pub taken_at: DateTime<Utc>,
    /// In the fixed order of the checks.
    pub checks: Vec<Check>,
}

impl Report {
    /// The worst of the checks; a skipped check says nothing.
    pub fn status(&self) -> Status {
        self.checks
            .iter()
            .map(|check| check.status)
            .max()
            .unwrap_or(Status::Ok)
            .max(Status::Ok)
    }

    pub fn check(&self, id: &str) -> Option<&Check> {
        self.checks.iter().find(|check| check.id == id)
    }

    pub fn json(&self) -> Value {
        let checks: Vec<Value> = self
            .checks
            .iter()
            .map(|check| {
                let mut object = json!({
                    "id": check.id,
                    "status": check.status.word(),
                    "summary": check.summary,
                    "values": check.values,
                });
                if let Some(next) = check.next_action {
                    object["nextAction"] = json!(next);
                }
                object
            })
            .collect();
        json!({
            "version": self.version,
            "takenAt": self.taken_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "status": self.status().word(),
            "checks": checks,
        })
    }
}

/// A query or request of a check that did not work. The reason is not kept: it can name hosts and accounts.
struct Unread;

impl From<sqlx::Error> for Unread {
    fn from(_: sqlx::Error) -> Self {
        Unread
    }
}

/// Runs one check within the limit.
async fn bounded(
    id: &'static str,
    limit: Duration,
    check: impl Future<Output = Result<Check, Unread>>,
) -> Check {
    match tokio::time::timeout(limit, check).await {
        Ok(Ok(check)) => check,
        Ok(Err(Unread)) => Check::fail(
            id,
            "could not be read",
            "docker compose logs core-api postgres",
        ),
        Err(_) => Check::fail(id, "did not answer in time", "docker compose ps"),
    }
}

/// The database, when it answers: a small pool whose sessions cannot write.
async fn open(options: &PgConnectOptions, limit: Duration) -> Option<PgPool> {
    // One plain connection first: a pool would keep trying until its time is up.
    let first = tokio::time::timeout(limit, PgConnection::connect_with(options)).await;
    first.ok()?.ok()?.close().await.ok()?;
    Some(
        PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(limit)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute("SET default_transaction_read_only = on")
                        .await?;
                    Ok(())
                })
            })
            .connect_lazy_with(options.clone()),
    )
}

/// Runs every check. The order of the result is the order of the documented table.
pub async fn run(targets: &Targets) -> Report {
    let limit = targets.limit;
    let pool = open(&targets.database, limit).await;
    let db = pool.as_ref();
    let needs_database = |id| Check::skip(id, "needs the database");
    let (
        database,
        schema,
        collation,
        api,
        storage,
        search,
        disk,
        deliveries,
        mail,
        push,
        background,
        backup,
        files,
    ) = tokio::join!(
        async {
            match db {
                Some(pool) => bounded("database", limit, database(pool)).await,
                None => Check::fail("database", "not reachable", "docker compose ps postgres"),
            }
        },
        async {
            match db {
                Some(pool) => bounded("schema", limit, schema(pool)).await,
                None => needs_database("schema"),
            }
        },
        async {
            match db {
                Some(pool) => bounded("collation", limit, collation(pool)).await,
                None => needs_database("collation"),
            }
        },
        bounded("api", limit, api(targets)),
        bounded("storage", limit, storage(targets, db)),
        bounded("search", limit, search(targets, db)),
        bounded("disk", limit, disk(targets)),
        async {
            match db {
                Some(pool) => bounded("deliveries", limit, deliveries(pool)).await,
                None => needs_database("deliveries"),
            }
        },
        bounded("mail", limit, mail(targets, db)),
        bounded("push", limit, push(targets, db)),
        async {
            match db {
                Some(pool) => bounded("background", limit, background(pool)).await,
                None => needs_database("background"),
            }
        },
        async {
            match db {
                Some(pool) => {
                    bounded("backup", limit, backup(pool, targets.backup_max_age_hours)).await
                }
                None => needs_database("backup"),
            }
        },
        async {
            match db {
                Some(pool) => bounded("files", limit, files(pool)).await,
                None => needs_database("files"),
            }
        },
    );
    if let Some(pool) = &pool {
        let _ = tokio::time::timeout(limit, pool.close()).await;
    }
    let storage = with_refusals(
        storage,
        &api,
        "storageFullSecondsAgo",
        "free space or grow the object store volume",
    );
    let database = with_refusals(
        database,
        &api,
        "databaseFullSecondsAgo",
        "free space or grow the database volume",
    );
    Report {
        version: VERSION,
        taken_at: Utc::now(),
        checks: vec![
            database,
            schema,
            collation,
            api,
            storage,
            search,
            disk,
            deliveries,
            mail,
            push,
            background,
            backup,
            files,
            config(targets),
        ],
    }
}

/// What `admin-cli backup-record` keeps for a backup made by another tool (PFI-304). The meaning is that of
/// `scripts/backup-run.sh`: a failure keeps the time of the last success, and the detail holds fixed words only.
pub async fn record_backup(
    pool: &PgPool,
    ok: bool,
    verified: bool,
    offsite: Offsite,
) -> Result<(), sqlx::Error> {
    let class = if verified {
        "external"
    } else {
        "external-unverified"
    };
    let offsite = match offsite {
        Offsite::Ok => "ok",
        Offsite::Failed => "failed",
        Offsite::Off => "off",
    };
    sqlx::query(
        "INSERT INTO penfii.operator_records (kind, ok, finished_at, last_ok_at, detail)
         VALUES ('backup', $1, now(), CASE WHEN $1 THEN now() END, $2)
         ON CONFLICT (kind) DO UPDATE SET ok = excluded.ok, finished_at = excluded.finished_at,
           last_ok_at = coalesce(excluded.last_ok_at, operator_records.last_ok_at), detail = excluded.detail",
    )
    .bind(ok)
    .bind(json!({"class": class, "offsite": offsite}))
    .execute(pool)
    .await?;
    Ok(())
}

/// The off-site copy of a recorded backup; `Off` when there is none.
#[derive(Clone, Copy)]
pub enum Offsite {
    Ok,
    Failed,
    Off,
}

/// The last backup of this install (`scripts/backup-run.sh` or `admin-cli backup-record`), and its last rehearsal.
async fn backup(pool: &PgPool, max_age_hours: u64) -> Result<Check, Unread> {
    let rows = sqlx::query(
        "SELECT kind, ok, finished_at, last_ok_at, detail,
                floor(extract(epoch FROM now() - last_ok_at) / 3600)::bigint AS age_hours
           FROM penfii.operator_records WHERE kind IN ('backup', 'backup_rehearsal')",
    )
    .fetch_all(pool)
    .await?;
    let mut last = None;
    let mut rehearsed: Option<DateTime<Utc>> = None;
    let mut rehearsal_failed = false;
    for row in &rows {
        if row.try_get::<String, _>("kind")? == "backup" {
            last = Some(row);
        } else {
            rehearsed = row.try_get("last_ok_at")?;
            rehearsal_failed = !row.try_get::<bool, _>("ok")?;
        }
    }
    let run = "scripts/backup-run.sh PARENT_DIR";
    let mut check = match last {
        None => Check::warn("backup", "no backup recorded", run),
        Some(row) => {
            let detail: serde_json::Value = row.try_get("detail")?;
            let age: Option<i64> = row.try_get("age_hours")?;
            let success: Option<DateTime<Utc>> = row.try_get("last_ok_at")?;
            let word = |key: &str| detail[key].as_str().unwrap_or_default().to_owned();
            let offsite = word("offsite");
            let class = word("class");
            // A backup another tool made is run again with that tool, and reported again.
            let external = class.starts_with("external");
            let run = if external {
                "back up again, then admin-cli backup-record --ok --verified"
            } else {
                run
            };
            let mut check = if !row.try_get::<bool, _>("ok")? {
                Check::fail("backup", "the last backup failed", run)
            } else if age.is_none_or(|age| age >= i64::try_from(max_age_hours).unwrap_or(i64::MAX))
            {
                Check::warn("backup", "the last backup is old", run)
            } else if offsite == "failed" {
                Check::warn("backup", "the off-site copy failed", run)
            } else if class == "external-unverified" {
                Check::warn(
                    "backup",
                    "the last backup was not verified",
                    "verify the backup, then admin-cli backup-record --ok --verified",
                )
            } else if external {
                Check::ok("backup", "recent (reported by another tool)")
            } else {
                Check::ok("backup", "recent")
            };
            if let Some(at) = success {
                check = check.value("lastSuccessAt", at.to_rfc3339());
            }
            if let Some(age) = age {
                check = check.value("ageHours", age);
            }
            check.value("class", class).value("offsite", offsite)
        }
    };
    // What is wrong with the backup itself is said first.
    if rehearsal_failed && check.status == Status::Ok {
        check.status = Status::Warn;
        check.summary = "the last restore rehearsal failed";
        check.next_action = Some("scripts/backup-run.sh --rehearse PARENT_DIR");
    }
    if let Some(at) = rehearsed {
        check = check.value("lastRehearsalAt", at.to_rfc3339());
    }
    Ok(check.show(&["ageHours", "offsite"]))
}

/// The last `admin-cli files-verify`.
async fn files(pool: &PgPool) -> Result<Check, Unread> {
    let Some(row) = sqlx::query(
        "SELECT finished_at, detail FROM penfii.operator_records WHERE kind = 'files_verify'",
    )
    .fetch_optional(pool)
    .await?
    else {
        return Ok(Check::skip("files", "no files-verify record yet"));
    };
    let at: DateTime<Utc> = row.try_get("finished_at")?;
    let detail: serde_json::Value = row.try_get("detail")?;
    let (missing, orphans) = (
        detail["missing"].as_u64().unwrap_or(0),
        detail["orphans"].as_u64().unwrap_or(0),
    );
    let again = "admin-cli files-verify --list -";
    let check = if missing > 0 {
        Check::fail("files", "files are missing or damaged", again)
    } else if orphans > 0 {
        Check::warn("files", "objects nothing needs", again)
    } else {
        Check::ok("files", "agreed with the database")
    };
    Ok(check
        .value("lastVerifiedAt", at.to_rfc3339())
        .value("orphans", orphans)
        .value("missing", missing)
        .show(&["missing", "orphans"]))
}

async fn database(pool: &PgPool) -> Result<Check, Unread> {
    // The ping is measured on an open connection.
    let mut conn = pool.acquire().await?;
    let started = Instant::now();
    sqlx::query("SELECT 1").execute(&mut *conn).await?;
    let ping = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    // The runtime role sees when the queries of its own role (core-api's) began, not those of other roles.
    let row = sqlx::query(
        "SELECT current_setting('server_version') AS version,
                (SELECT count(*) FROM pg_stat_activity) AS connections,
                current_setting('max_connections')::bigint AS max_connections,
                (SELECT COALESCE(extract(epoch FROM max(now() - query_start)), 0)::bigint FROM pg_stat_activity
                  WHERE state = 'active' AND datname = current_database() AND pid <> pg_backend_pid()) AS longest,
                pg_database_size(current_database()) AS size",
    )
    .fetch_one(&mut *conn)
    .await?;
    let version: String = row.try_get("version")?;
    Ok(Check::ok("database", "reachable")
        .value("pingMs", ping)
        .value(
            "serverVersion",
            version.split_whitespace().next().unwrap_or_default(),
        )
        .value("connections", row.try_get::<i64, _>("connections")?)
        .value("maxConnections", row.try_get::<i64, _>("max_connections")?)
        .value("longestQuerySeconds", row.try_get::<i64, _>("longest")?)
        .value("sizeBytes", row.try_get::<i64, _>("size")?)
        .show(&["pingMs", "connections", "maxConnections"]))
}

async fn schema(pool: &PgPool) -> Result<Check, Unread> {
    let applied: Option<i64> =
        sqlx::query_scalar("SELECT max(version) FROM penfii._sqlx_migrations WHERE success")
            .fetch_one(pool)
            .await
            .or_else(|error| {
                // A database that was never migrated has no history at all.
                match error.as_database_error().and_then(|e| e.code()).as_deref() {
                    Some("42P01" | "3F000") => Ok(None),
                    _ => Err(error),
                }
            })?;
    let applied = applied.unwrap_or(0);
    let expected = crate::latest_migration();
    let check = if applied > expected {
        Check::fail(
            "schema",
            "newer than this version",
            "run the version that migrated it, or restore a backup",
        )
    } else if crate::require_current_schema(pool).await.is_err() {
        Check::fail(
            "schema",
            "does not match this version",
            "docker compose run --rm db-setup",
        )
    } else {
        Check::ok("schema", "matches this version")
    };
    Ok(check
        .value("applied", applied)
        .value("expected", expected)
        .show(&["applied", "expected"]))
}

async fn collation(pool: &PgPool) -> Result<Check, Unread> {
    let row = sqlx::query(
        "SELECT datname::text AS name, datcollversion AS recorded,
                pg_database_collation_actual_version(oid) AS actual
           FROM pg_database WHERE datname = current_database()",
    )
    .fetch_one(pool)
    .await?;
    let recorded: Option<String> = row.try_get("recorded")?;
    let actual: Option<String> = row.try_get("actual")?;
    let check = if recorded == actual {
        Check::ok("collation", "recorded and actual versions agree")
    } else {
        Check::fail(
            "collation",
            "the collation library has changed",
            "docker compose down && docker compose up -d (docs/operations.md, Collation)",
        )
    };
    Ok(check
        .value("database", row.try_get::<String, _>("name")?)
        .value("recorded", recorded)
        .value("actual", actual)
        .show(&[]))
}

async fn api(targets: &Targets) -> Result<Check, Unread> {
    let Some(base) = &targets.ops_url else {
        return Ok(Check::skip("api", "PENFII_OPS_URL is not set"));
    };
    let status = async {
        let client = crate::net::http_client()
            .connect_timeout(targets.limit)
            .timeout(targets.limit)
            .no_proxy()
            .build()
            .ok()?;
        let response = client
            .get(format!("{}/status", base.trim_end_matches('/')))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        serde_json::from_slice::<Value>(&response.bytes().await.ok()?).ok()
    }
    .await;
    let Some(status) = status else {
        return Ok(
            Check::fail("api", "not reachable", "docker compose logs core-api")
                .value("reachable", false)
                .value("toolVersion", VERSION)
                .show(&["reachable"]),
        );
    };
    // The version is text of another process: only something that looks like one is repeated.
    let version = status["version"]
        .as_str()
        .filter(|v| {
            v.len() <= 32
                && v.chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        })
        .unwrap_or("unknown")
        .to_owned();
    let number = |value: &Value| value.as_u64().map_or(Value::Null, Value::from);
    let mut check = if version == VERSION {
        Check::ok("api", "running the same version")
    } else {
        Check::warn(
            "api",
            "runs another version than this tool",
            "docker compose up -d, then run doctor from the same files",
        )
    };
    // Only there once it happened.
    for name in ["storageFullSecondsAgo", "databaseFullSecondsAgo"] {
        if status[name].is_u64() {
            check = check.value(name, status[name].clone());
        }
    }
    Ok(check
        .value("reachable", true)
        .value("version", version)
        .value("toolVersion", VERSION)
        .value("openSockets", number(&status["openSockets"]))
        .value("poolSize", number(&status["dbPool"]["size"]))
        .value("poolIdle", number(&status["dbPool"]["idle"]))
        .value("mailFailures", number(&status["mailSendFailures"]))
        .value("pushFailures", number(&status["pushSendFailures"]))
        .show(&["version", "openSockets"]))
}

/// The object store and the database answer reads when they have no room, and nothing here writes: a refusal
/// the running API met in the last day is what says so.
fn with_refusals(mut check: Check, api: &Check, name: &str, action: &'static str) -> Check {
    let recent = api
        .values
        .get(name)
        .and_then(Value::as_u64)
        .is_some_and(|seconds| seconds < 24 * 60 * 60);
    if recent && check.status == Status::Ok {
        check.status = Status::Warn;
        check.summary = "a write was refused as full (24 h)";
        check.next_action = Some(action);
    }
    check
}

async fn storage(targets: &Targets, db: Option<&PgPool>) -> Result<Check, Unread> {
    let store = match &targets.objects {
        Ok(Some(store)) => store,
        Ok(None) => return Ok(Check::skip("storage", "object storage is not configured")),
        Err(()) => {
            return Ok(Check::fail(
                "storage",
                "the settings cannot be used",
                "check PENFII_S3_* in .env",
            ));
        }
    };
    let reachable = store.probe(targets.limit).await.is_ok();
    let recorded: Option<i64> = match db {
        Some(pool) => sqlx::query_scalar(
            "SELECT COALESCE(sum(byte_size), 0)::bigint FROM penfii.files
              WHERE deleted_at IS NULL AND state <> 'UPLOADING'",
        )
        .fetch_one(pool)
        .await
        .ok(),
        None => None,
    };
    let check = if reachable {
        Check::ok("storage", "reachable")
    } else {
        Check::fail("storage", "not reachable", "docker compose ps minio")
    };
    Ok(check
        .value("reachable", reachable)
        .value("recordedBytes", recorded)
        .show(&["reachable"]))
}

async fn search(targets: &Targets, db: Option<&PgPool>) -> Result<Check, Unread> {
    let client = match &targets.search {
        Ok(Some(client)) => client,
        Ok(None) => return Ok(Check::skip("search", "search is not configured")),
        Err(()) => {
            return Ok(Check::fail(
                "search",
                "the settings cannot be used",
                "check PENFII_OPENSEARCH_* in .env",
            ));
        }
    };
    let health = client
        .request(Method::GET, "/_cluster/health", None, targets.limit)
        .await;
    let cluster = match &health {
        Ok((200, body)) => match body["status"].as_str() {
            Some("green") => "green",
            Some("yellow") => "yellow",
            Some("red") => "red",
            _ => "unknown",
        },
        _ => "unreachable",
    };
    if !matches!(cluster, "green" | "yellow") {
        return Ok(Check::fail(
            "search",
            if cluster == "red" {
                "the cluster is red"
            } else {
                "not reachable"
            },
            "docker compose logs opensearch",
        )
        .value("status", cluster)
        .show(&["status"]));
    }
    let Some(pool) = db else {
        return Ok(Check::ok("search", "cluster is up")
            .value("status", cluster)
            .show(&["status"]));
    };
    let dead: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.consumer_receipts WHERE consumer = 'search' AND state = 'DEAD'",
    )
    .fetch_one(pool)
    .await?;
    let engine = crate::search::SearchEngine::new(pool.clone(), client.clone());
    let counted = match crate::search::drift::check_without_refresh(&engine.indexer).await {
        Ok(counted) => Some(counted),
        Err(crate::CoreError::Internal(code)) if code == "search_index_missing" => {
            return Ok(
                Check::warn("search", "an index is missing", "admin-cli search-reindex")
                    .value("status", cluster)
                    .value("dead", dead)
                    .show(&["status", "dead"]),
            );
        }
        // The cluster answers, so a count that could not be taken is not a failure of search.
        Err(_) => None,
    };
    let pending = counted.as_ref().map(|c| c.pending);
    let drift = counted
        .as_ref()
        .map(|c| i64::try_from(c.drift().count()).unwrap_or(i64::MAX));
    let check = if dead > 0 {
        Check::warn(
            "search",
            "changes could not be indexed",
            "admin-cli events-dead, then events-retry",
        )
    } else if drift.is_some_and(|kinds| kinds > 0) {
        Check::warn(
            "search",
            "the index differs from the database",
            "admin-cli search-status, then search-reindex",
        )
    } else {
        // Changes are normally indexed within seconds; "up to date" is not said while some are waiting.
        let summary = if pending.is_some_and(|waiting| waiting > 0) {
            "running, changes wait to be indexed"
        } else {
            "up to date"
        };
        Check::ok("search", summary)
    };
    Ok(check
        .value("status", cluster)
        .value("pending", pending)
        .value("drift", drift)
        .value("dead", dead)
        .show(&["pending", "drift", "dead"]))
}

/// The disk of the OpenSearch data only: a PostgreSQL or object store volume on another disk is not seen here.
async fn disk(targets: &Targets) -> Result<Check, Unread> {
    let Ok(Some(client)) = &targets.search else {
        return Ok(Check::skip("disk", "OpenSearch data disk: not configured"));
    };
    let unknown = || Check::skip("disk", "OpenSearch data disk: no answer");
    let Ok((200, stats)) = client
        .request(Method::GET, "/_nodes/stats/fs", None, targets.limit)
        .await
    else {
        return Ok(unknown());
    };
    // The fullest node counts.
    let fullest = stats["nodes"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(_, node)| {
            let total = node["fs"]["total"]["total_in_bytes"].as_u64()?;
            let free = node["fs"]["total"]["available_in_bytes"].as_u64()?;
            (total > 0).then_some((total, free))
        })
        .min_by_key(|(total, free)| u128::from(*free) * 10_000 / u128::from(*total));
    let Some((total, free)) = fullest else {
        return Ok(unknown());
    };
    let settings = client
        .request(
            Method::GET,
            &format!(
                "/{}-*/_settings?flat_settings=true&allow_no_indices=true",
                client.config.prefix
            ),
            None,
            targets.limit,
        )
        .await;
    let read_only = matches!(&settings, Ok((200, body)) if body.as_object().is_some_and(|indices| {
        indices.values().any(|index| {
            ["index.blocks.read_only", "index.blocks.read_only_allow_delete"]
                .iter()
                .any(|key| index["settings"][*key] == "true")
        })
    }));
    let below = |percent: u128| u128::from(free) * 100 < u128::from(total) * percent;
    let action = "free space or grow the volume";
    let check = if read_only {
        Check::fail("disk", "OpenSearch data disk: index is read only", action)
    } else if below(5) {
        Check::fail("disk", "OpenSearch data disk is almost full", action)
    } else if below(15) {
        Check::warn("disk", "OpenSearch data disk is getting full", action)
    } else {
        Check::ok("disk", "OpenSearch data disk has room")
    };
    Ok(check
        .value("totalBytes", total)
        .value("availableBytes", free)
        .show(&["availableBytes", "totalBytes"]))
}

async fn deliveries(pool: &PgPool) -> Result<Check, Unread> {
    let snapshot = crate::health::read(pool).await.map_err(|_| Unread)?;
    let waiting = snapshot.oldest_waiting_seconds().unwrap_or(0);
    let check = if snapshot.dead > 0 {
        Check::warn(
            "deliveries",
            "deliveries were given up",
            "admin-cli events-dead, then events-retry",
        )
    } else if waiting > crate::health::STALE_AFTER_SECONDS {
        Check::warn(
            "deliveries",
            "deliveries are waiting too long",
            "docker compose logs core-api",
        )
    } else {
        Check::ok("deliveries", "none dead")
    };
    Ok(check
        .value("dead", snapshot.dead)
        .value("oldestWaitingSeconds", waiting)
        .show(if waiting > crate::health::STALE_AFTER_SECONDS {
            &["dead", "oldestWaitingSeconds"]
        } else {
            &["dead"]
        }))
}

async fn mail(targets: &Targets, db: Option<&PgPool>) -> Result<Check, Unread> {
    let action = "check PENFII_SMTP_* and the mail server";
    let config = match &targets.mail {
        Ok(MailSetup::On(config)) => config,
        Ok(MailSetup::Off(None)) => {
            return Ok(Check::skip("mail", "e-mail is not configured").value("configured", false));
        }
        Ok(MailSetup::Off(Some(_))) => {
            return Ok(
                Check::warn("mail", "e-mail is off: settings are incomplete", action)
                    .value("configured", false),
            );
        }
        Err(()) => {
            return Ok(Check::fail("mail", "the settings cannot be used", action)
                .value("configured", false));
        }
    };
    // Connects, negotiates TLS and signs in; sends nothing.
    let reachable = match Mailer::new(config) {
        Ok(mailer) => mailer.test_connection().await,
        Err(_) => false,
    };
    let failed: Option<i64> = match db {
        Some(pool) => sqlx::query_scalar(
            "SELECT count(*) FROM penfii.workspace_invitations
              WHERE email_status = 'FAILED' AND email_attempted_at > now() - interval '24 hours'",
        )
        .fetch_one(pool)
        .await
        .ok(),
        None => None,
    };
    let check = if !reachable {
        Check::fail("mail", "cannot connect or sign in", action)
    } else if failed.is_some_and(|count| count > 0) {
        Check::warn("mail", "invitations failed in the last 24 h", action)
    } else {
        Check::ok("mail", "connected and signed in")
    };
    Ok(check
        .value("configured", true)
        .value("reachable", reachable)
        .value("invitationsFailed24h", failed)
        .show(&["invitationsFailed24h"]))
}

async fn push(targets: &Targets, db: Option<&PgPool>) -> Result<Check, Unread> {
    if !targets.push_configured {
        return Ok(Check::skip("push", "Web Push is not configured").value("configured", false));
    }
    let Some(pool) = db else {
        return Ok(Check::skip("push", "needs the database").value("configured", true));
    };
    let failing: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.push_subscriptions
          WHERE last_failure_at IS NOT NULL AND (last_success_at IS NULL OR last_failure_at > last_success_at)",
    )
    .fetch_one(pool)
    .await?;
    let check = if failing > 0 {
        Check::warn(
            "push",
            "some subscriptions are failing",
            "docker compose logs core-api (push failed)",
        )
    } else {
        Check::ok("push", "no failing subscriptions")
    };
    Ok(check
        .value("configured", true)
        .value("failingSubscriptions", failing)
        .show(&["failingSubscriptions"]))
}

/// How late scheduled work may be before it counts as stuck.
const OVERDUE_SECONDS: i64 = 600;

async fn background(pool: &PgPool) -> Result<Check, Unread> {
    let row = sqlx::query(
        "SELECT
           (SELECT COALESCE(extract(epoch FROM now() - min(available_at)), 0)::bigint FROM penfii.outbox
             WHERE dispatched_at IS NULL AND available_at <= now()) AS outbox,
           (SELECT count(*) FROM penfii.reminders
             WHERE state = 'SCHEDULED' AND due_at < now() - make_interval(secs => $1)) AS reminders,
           (SELECT count(*) FROM penfii.sprint_archive_schedules
             WHERE state = 'SCHEDULED' AND due_at < now() - make_interval(secs => $1)
               AND project_id NOT IN (SELECT id FROM penfii.projects
                                       WHERE archived_at IS NOT NULL OR trashed_at IS NOT NULL)) AS archives,
           (SELECT count(*) FROM penfii.automation_runs
             WHERE (state = 'QUEUED' AND available_at < now() - make_interval(secs => $1))
                OR (state = 'RUNNING' AND lease_until < now() - make_interval(secs => $1))) AS automation",
    )
    .bind(OVERDUE_SECONDS as f64)
    .fetch_one(pool)
    .await?;
    let outbox: i64 = row.try_get("outbox")?;
    let reminders: i64 = row.try_get("reminders")?;
    let archives: i64 = row.try_get("archives")?;
    let automation: i64 = row.try_get("automation")?;
    let late = outbox > OVERDUE_SECONDS || reminders > 0 || archives > 0 || automation > 0;
    let check = if late {
        Check::warn(
            "background",
            "scheduled work is overdue",
            "docker compose logs core-api; restart it if stuck",
        )
    } else {
        Check::ok("background", "no overdue work")
    };
    Ok(check
        .value("outboxOldestSeconds", outbox)
        .value("remindersOverdue", reminders)
        .value("sprintArchivesOverdue", archives)
        .value("automationOverdue", automation)
        .show(if late {
            &[
                "outboxOldestSeconds",
                "remindersOverdue",
                "sprintArchivesOverdue",
                "automationOverdue",
            ]
        } else {
            &[]
        }))
}

/// An origin such as `https://penfii.example.com`, which links and sign-in are built from.
fn usable_origin(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn config(targets: &Targets) -> Check {
    let usable = targets.public_url.as_deref().is_some_and(usable_origin);
    let check = if usable {
        Check::ok("config", "complete")
    } else {
        Check::warn(
            "config",
            "PENFII_PUBLIC_URL is not a usable origin",
            "set it in .env, such as https://penfii.example.com",
        )
    };
    check
        .value("publicUrlUsable", usable)
        .value("webhookKekSet", targets.webhook_kek_set)
        .value("mfaKeySet", targets.mfa_key_set)
        .value("opsListener", targets.ops_url.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_origin_has_no_path_query_or_account() {
        for good in ["https://penfii.example.com", "http://127.0.0.1:8080/"] {
            assert!(usable_origin(good), "{good}");
        }
        for bad in [
            "penfii.example.com",
            "https://penfii.example.com/app",
            "https://user:secret@penfii.example.com",
            "https://penfii.example.com?x=1",
            "ftp://penfii.example.com",
        ] {
            assert!(!usable_origin(bad), "{bad}");
        }
    }

    #[test]
    fn a_skipped_check_does_not_make_the_report_worse_or_better() {
        let report = |statuses: &[Status]| Report {
            version: VERSION,
            taken_at: Utc::now(),
            checks: statuses
                .iter()
                .map(|status| Check::new("x", *status, "y"))
                .collect(),
        };
        assert_eq!(report(&[Status::Skip]).status(), Status::Ok);
        assert_eq!(
            report(&[Status::Skip, Status::Warn, Status::Ok]).status(),
            Status::Warn
        );
        assert_eq!(report(&[Status::Fail, Status::Warn]).status(), Status::Fail);
    }
}
