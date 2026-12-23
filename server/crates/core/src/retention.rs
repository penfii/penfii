//! How long the records that only serve processing are kept (PFI-217). None of them is history.
//!
//! | Data | Kept |
//! |---|---|
//! | `consumer_receipts` of an event that is delivered to every consumer | 30 days after its last delivery |
//! | `outbox` rows that were dispatched | 30 days |
//! | `commands` (idempotency records) | 7 days, then the key is a new request again |
//! | `sessions` that ran out or were revoked (and their sign-in attempts) | 30 days |
//!
//! "Delivered" means the event's outbox row is dispatched (or gone) and none of its receipts is `PENDING`, `RUNNING`
//! or `DEAD`. Nothing makes work out of an event without a receipt (a new consumer gets the events from its
//! registration on), so removing the receipts of a delivered event repeats nothing. The idempotency record of an
//! Automation step (`auto:<run>:<step>`) is what keeps the step from being applied twice, and is kept as long as the
//! run is (`automation::retention`).
//!
//! `domain_events`, the change feeds, activity, revisions and the audit log are history and are not touched. A delete
//! frees space for reuse; it does not give it back to the file system.

use std::time::Duration;

use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::CoreError;

pub const EVENT_DAYS_SETTING: &str = "PENFII_EVENT_RECORD_RETENTION_DAYS";
pub const IDEMPOTENCY_DAYS_SETTING: &str = "PENFII_IDEMPOTENCY_RETENTION_DAYS";
pub const SESSION_DAYS_SETTING: &str = "PENFII_SESSION_RETENTION_DAYS";
pub const BATCH_SETTING: &str = "PENFII_RETENTION_BATCH";

/// The promise made to clients: a retry with the same key is recognised for at least this long.
const MIN_IDEMPOTENCY_DAYS: i64 = 7;
/// Most batches of one table in one pass; what is left goes on the next one.
const BATCHES_PER_PASS: i64 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub event_days: i64,
    pub idempotency_days: i64,
    pub session_days: i64,
    /// Most rows one statement removes.
    pub batch: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            event_days: 30,
            idempotency_days: MIN_IDEMPOTENCY_DAYS,
            session_days: 30,
            batch: 5_000,
        }
    }
}

impl Settings {
    /// Not set or `0` is the default, a positive number is taken, anything that is not a number is an error.
    pub fn from_lookup(lookup: crate::config::Lookup<'_>) -> Result<Self, String> {
        let number = |name: &str, default: i64| -> Result<i64, String> {
            Ok(crate::config::integer(lookup, name, 0)?
                .filter(|value| *value > 0)
                .unwrap_or(default))
        };
        let default = Self::default();
        Ok(Self {
            event_days: number(EVENT_DAYS_SETTING, default.event_days)?,
            idempotency_days: number(IDEMPOTENCY_DAYS_SETTING, default.idempotency_days)?
                .max(MIN_IDEMPOTENCY_DAYS),
            session_days: number(SESSION_DAYS_SETTING, default.session_days)?,
            batch: number(BATCH_SETTING, default.batch)?,
        })
    }
}

/// What one pass removed, and the rows of each delete statement in the order they ran.
#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub receipts: u64,
    pub outbox: u64,
    pub commands: u64,
    pub sessions: u64,
    pub sign_in_attempts: u64,
    #[serde(skip)]
    pub statements: Vec<u64>,
}

impl Report {
    pub fn total(&self) -> u64 {
        self.receipts + self.outbox + self.commands + self.sessions + self.sign_in_attempts
    }
}

/// One pass. Each table is read once for what may go, which is then removed by key in batches, so that no statement
/// holds many row locks and no batch searches the table again.
pub async fn purge(pool: &PgPool, settings: Settings) -> Result<Report, CoreError> {
    let mut report = Report::default();
    let limit = settings.batch.saturating_mul(BATCHES_PER_PASS);
    let batch = usize::try_from(settings.batch).unwrap_or(usize::MAX).max(1);
    let event_days = settings.event_days as i32;

    // Receipts, of delivered events whose newest receipt is old enough.
    let receipts: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT r.event_id, r.consumer FROM penfii.consumer_receipts r
         WHERE r.state = 'DONE' AND r.updated_at < now() - make_interval(days => $1)
           AND NOT EXISTS (SELECT 1 FROM penfii.consumer_receipts o
                           WHERE o.event_id = r.event_id
                             AND (o.state <> 'DONE' OR o.updated_at >= now() - make_interval(days => $1)))
           AND NOT EXISTS (SELECT 1 FROM penfii.outbox b
                           WHERE b.event_id = r.event_id AND b.dispatched_at IS NULL)
         LIMIT $2",
    )
    .bind(event_days)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for chunk in receipts.chunks(batch) {
        let (events, consumers): (Vec<Uuid>, Vec<&str>) =
            chunk.iter().map(|(e, c)| (*e, c.as_str())).unzip();
        let removed = sqlx::query(
            "DELETE FROM penfii.consumer_receipts
             WHERE (event_id, consumer) IN (SELECT * FROM unnest($1::uuid[], $2::text[])) AND state = 'DONE'",
        )
        .bind(events)
        .bind(consumers)
        .execute(pool)
        .await?
        .rows_affected();
        report.receipts += removed;
        report.statements.push(removed);
    }

    let dispatched: Vec<Uuid> = sqlx::query_scalar(
        "SELECT b.event_id FROM penfii.outbox b
         WHERE b.dispatched_at < now() - make_interval(days => $1)
           AND NOT EXISTS (SELECT 1 FROM penfii.consumer_receipts r
                           WHERE r.event_id = b.event_id AND r.state <> 'DONE')
         LIMIT $2",
    )
    .bind(event_days)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for chunk in dispatched.chunks(batch) {
        let removed = sqlx::query(
            "DELETE FROM penfii.outbox WHERE event_id = ANY($1) AND dispatched_at IS NOT NULL",
        )
        .bind(chunk)
        .execute(pool)
        .await?
        .rows_affected();
        report.outbox += removed;
        report.statements.push(removed);
    }

    let commands: Vec<Uuid> = sqlx::query_scalar(
        "SELECT c.id FROM penfii.commands c
         WHERE c.created_at < now() - make_interval(days => $1)
           AND NOT (c.idempotency_key LIKE 'auto:%'
                    AND EXISTS (SELECT 1 FROM penfii.automation_runs a
                                WHERE a.id::text = split_part(c.idempotency_key, ':', 2)))
         LIMIT $2",
    )
    .bind(settings.idempotency_days as i32)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for chunk in commands.chunks(batch) {
        let removed = sqlx::query("DELETE FROM penfii.commands WHERE id = ANY($1)")
            .bind(chunk)
            .execute(pool)
            .await?
            .rows_affected();
        report.commands += removed;
        report.statements.push(removed);
    }

    // A session is over from the first of: idle expiry, absolute expiry, revocation.
    let sessions: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.sessions
         WHERE LEAST(expires_at, absolute_expires_at, revoked_at) < now() - make_interval(days => $1)
         LIMIT $2",
    )
    .bind(settings.session_days as i32)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for chunk in sessions.chunks(batch) {
        // The attempts that name the sessions go first: their foreign key would refuse the delete.
        let mut tx = pool.begin().await?;
        let attempts = sqlx::query("DELETE FROM penfii.auth_attempts WHERE session_id = ANY($1)")
            .bind(chunk)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        let removed = sqlx::query("DELETE FROM penfii.sessions WHERE id = ANY($1)")
            .bind(chunk)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        report.sign_in_attempts += attempts;
        report.sessions += removed;
        report.statements.push(removed);
    }
    Ok(report)
}

/// Hourly background pass, the first one shortly after start. A failure is logged and tried again on the next tick.
pub fn spawn(pool: PgPool) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("record retention", async move {
        // Checked when the process started (`config::startup_checks`), so this reads what was accepted there.
        let settings = Settings::from_lookup(&crate::config::process_env).unwrap_or_else(|error| {
            tracing::error!(%error, "record retention settings: using the defaults");
            Settings::default()
        });
        crate::lifecycle::pause(Duration::from_secs(60)).await;
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("record retention", purge(&pool, settings)).await {
                Ok(report) if report.total() > 0 => {
                    tracing::info!(
                        receipts = report.receipts,
                        outbox = report.outbox,
                        commands = report.commands,
                        sessions = report.sessions,
                        sign_in_attempts = report.sign_in_attempts,
                        "record retention purge"
                    );
                }
                Ok(_) => {}
                Err(error) => tracing::warn!(?error, "record retention purge failed"),
            }
            crate::lifecycle::pause(Duration::from_secs(3600)).await;
        }
    })
}
