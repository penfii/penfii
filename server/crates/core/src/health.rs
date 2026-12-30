//! How far the event consumers are behind, for `/readyz` and the operator.
//!
//! The numbers come from `consumer_receipts`, which keeps delivered receipts for weeks (`crate::retention`), so they
//! are not read per request:
//! a background pass computes them every [`REFRESH`] and keeps the last answer ([`ReceiptHealth`]). The
//! age of the oldest waiting receipt uses the partial index of the receipts that still have work to do;
//! the count of `DEAD` ones reads the table once per pass (a delivery gives up after twelve attempts, and
//! an operator brings it back with `admin-cli events-retry`).

use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};

use crate::error::CoreError;
use crate::search::drift::IndexCheck;

/// How often the numbers are computed.
pub const REFRESH: Duration = Duration::from_secs(60);
/// A receipt that is due and has waited longer than this makes the instance `degraded`.
pub const STALE_AFTER_SECONDS: i64 = 300;

/// The oldest receipt of one consumer that is due and not yet done.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsumerWait {
    pub consumer: String,
    pub oldest_waiting_seconds: i64,
    /// How many are due and not yet done.
    pub due: i64,
}

/// Events whose deliveries are not made yet, of those that are due.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Undispatched {
    pub events: i64,
    pub oldest_seconds: i64,
}

/// One reading.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub taken_at: DateTime<Utc>,
    /// Consumers that have a due receipt, oldest first.
    pub consumers: Vec<ConsumerWait>,
    /// Receipts a consumer gave up on (`DEAD`).
    pub dead: i64,
    pub outbox: Undispatched,
    /// When the last backup that succeeded ended, if one is recorded.
    pub last_backup: Option<DateTime<Utc>>,
}

impl Snapshot {
    pub fn oldest_waiting_seconds(&self) -> Option<i64> {
        self.consumers
            .iter()
            .map(|c| c.oldest_waiting_seconds)
            .max()
    }

    /// Something is stuck or given up on: a due receipt is older than [`STALE_AFTER_SECONDS`], or a
    /// receipt is `DEAD`.
    pub fn degraded(&self) -> bool {
        self.dead > 0
            || self
                .oldest_waiting_seconds()
                .is_some_and(|age| age > STALE_AFTER_SECONDS)
    }
}

/// The last reading, shared between the pass that makes it and `/readyz`.
#[derive(Default)]
pub struct ReceiptHealth {
    last: RwLock<Option<Snapshot>>,
    index: RwLock<Option<IndexCheck>>,
}

impl ReceiptHealth {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// The last comparison of the search index with PostgreSQL (`search::drift`); `None` when there is none.
    pub fn index_check(&self) -> Option<IndexCheck> {
        self.index.read().ok().and_then(|index| index.clone())
    }

    /// Keeps a comparison, or forgets the last one when it could not be made again.
    pub fn set_index_check(&self, check: Option<IndexCheck>) {
        if let Ok(mut index) = self.index.write() {
            *index = check;
        }
    }

    /// The last reading; `None` before the first pass has finished.
    pub fn current(&self) -> Option<Snapshot> {
        self.last.read().ok().and_then(|last| last.clone())
    }

    /// Reads the receipts and keeps the answer.
    pub async fn refresh(&self, pool: &PgPool) -> Result<Snapshot, CoreError> {
        let snapshot = read(pool).await?;
        if let Ok(mut last) = self.last.write() {
            *last = Some(snapshot.clone());
        }
        Ok(snapshot)
    }
}

/// Reads the receipts once.
pub async fn read(pool: &PgPool) -> Result<Snapshot, CoreError> {
    // Due and not done: PENDING past `available_at` (waiting or not), RUNNING past its lease, and what was given back
    // for an outage (`held_since`). Each arm is within the
    // predicate of one of the claim indexes.
    let rows = sqlx::query(
        "SELECT consumer, count(*) AS due,
                extract(epoch FROM now() - min(COALESCE(held_since, CASE WHEN state = 'PENDING' THEN available_at ELSE lease_until END)))::bigint AS waited
         FROM penfii.consumer_receipts
         WHERE (state = 'PENDING' AND NOT waiting AND available_at <= now()) OR (waiting AND (available_at <= now() OR held_since IS NOT NULL))
            OR (state = 'RUNNING' AND (lease_until <= now() OR held_since IS NOT NULL))
         GROUP BY consumer
         ORDER BY waited DESC, consumer",
    )
    .fetch_all(pool)
    .await?;
    let mut consumers = Vec::with_capacity(rows.len());
    for row in &rows {
        consumers.push(ConsumerWait {
            consumer: row.try_get("consumer")?,
            oldest_waiting_seconds: row.try_get::<Option<i64>, _>("waited")?.unwrap_or(0).max(0),
            due: row.try_get("due")?,
        });
    }
    let dead: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.consumer_receipts WHERE state = 'DEAD'")
            .fetch_one(pool)
            .await?;
    // What is due at a later time (the clean-up of an upload) is not waiting.
    let (events, oldest_seconds): (i64, i64) = sqlx::query_as(
        "SELECT count(*), coalesce(extract(epoch FROM now() - min(available_at)), 0)::bigint
         FROM penfii.outbox WHERE dispatched_at IS NULL AND available_at <= now()",
    )
    .fetch_one(pool)
    .await?;
    let last_backup: Option<Option<DateTime<Utc>>> =
        sqlx::query_scalar("SELECT last_ok_at FROM penfii.operator_records WHERE kind = 'backup'")
            .fetch_optional(pool)
            .await?;
    Ok(Snapshot {
        taken_at: Utc::now(),
        consumers,
        dead,
        outbox: Undispatched {
            events,
            oldest_seconds,
        },
        last_backup: last_backup.flatten(),
    })
}

/// Computes the reading every [`REFRESH`] for the life of the process.
pub fn spawn(pool: PgPool, health: Arc<ReceiptHealth>) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("receipt health", async move {
        while !crate::lifecycle::stopping() {
            if let Err(error) =
                crate::lifecycle::guarded("receipt health", health.refresh(&pool)).await
            {
                tracing::warn!(?error, "receipt health could not be read");
            }
            crate::lifecycle::pause(REFRESH).await;
        }
    })
}
