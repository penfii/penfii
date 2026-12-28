//! Event pipeline: `domain_events` + `outbox` + a small dispatcher.
//!
//! A command writes its event and outbox row in its own transaction (`emit`). The dispatcher
//! fans an outbox row out to one receipt per interested consumer. Each consumer claims its own
//! receipts, so a slow or failing consumer never holds back another one. Delivery is at least
//! once: every consumer must give the same result when it sees an event again.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

use crate::error::CoreError;

pub type HandlerFuture<'a> = Pin<Box<dyn Future<Output = Result<(), CoreError>> + Send + 'a>>;

/// An event as a consumer reads it.
#[derive(Debug, Clone)]
pub struct EventRow {
    pub event_id: Uuid,
    pub seq: i64,
    pub workspace_id: Uuid,
    pub target_kind: String,
    pub target_id: Uuid,
    pub target_version: Option<i64>,
    pub kind: String,
    pub actor_user_id: Option<Uuid>,
    pub command_id: Uuid,
    pub facts: Value,
    pub security_context: Value,
    pub occurred_at: DateTime<Utc>,
}

impl EventRow {
    fn from_row(row: &PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            event_id: row.try_get("event_id")?,
            seq: row.try_get("seq")?,
            workspace_id: row.try_get("workspace_id")?,
            target_kind: row.try_get("target_kind")?,
            target_id: row.try_get("target_id")?,
            target_version: row.try_get("target_version")?,
            kind: row.try_get("event_kind")?,
            actor_user_id: row.try_get("actor_user_id")?,
            command_id: row.try_get("command_id")?,
            facts: row.try_get("facts")?,
            security_context: row.try_get("security_context")?,
            occurred_at: row.try_get("occurred_at")?,
        })
    }
}

/// What a command records. `actor_user_id: None` writes a SYSTEM event (for example a Reminder).
pub struct NewEvent<'a> {
    pub workspace_id: Uuid,
    pub target_kind: &'a str,
    pub target_id: Uuid,
    pub target_version: Option<i64>,
    pub kind: &'a str,
    pub actor_user_id: Option<Uuid>,
    pub command_id: Uuid,
    pub facts: Value,
    pub security_context: Value,
}

/// Writes the event and its outbox row. The caller owns the transaction.
pub async fn emit(conn: &mut PgConnection, event: NewEvent<'_>) -> Result<Uuid, CoreError> {
    // Inside an automation run, the command's actor is the rule's approver: the event records the logical
    // `AUTOMATION` actor and keeps the approver as the initiator.
    let (actor_kind, actor, initiated_by) = match event.actor_user_id {
        Some(actor) => {
            let (kind, actor, initiated_by) = crate::origin::recorded_actor(actor);
            (kind, Some(actor), Some(initiated_by))
        }
        None => ("SYSTEM", None, None),
    };
    insert_event(conn, event, actor_kind, actor, initiated_by).await
}

/// `emit` with an explicit `actor_kind`. Human commands stay on [`emit`] (`USER` / `SYSTEM`).
/// Incoming webhooks record `INTEGRATION`.
pub async fn emit_with_kind(
    conn: &mut PgConnection,
    event: NewEvent<'_>,
    actor_kind: &str,
) -> Result<Uuid, CoreError> {
    let actor = event.actor_user_id;
    insert_event(conn, event, actor_kind, actor, actor).await
}

async fn insert_event(
    conn: &mut PgConnection,
    event: NewEvent<'_>,
    actor_kind: &str,
    actor_user_id: Option<Uuid>,
    initiated_by: Option<Uuid>,
) -> Result<Uuid, CoreError> {
    let event_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,target_version,event_kind,actor_kind,actor_user_id,initiated_by_user_id,command_id,schema_version,facts,security_context)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$12,$9,1,$10,$11)",
    )
    .bind(event_id)
    .bind(event.workspace_id)
    .bind(event.target_kind)
    .bind(event.target_id)
    .bind(event.target_version)
    .bind(event.kind)
    .bind(actor_kind)
    .bind(actor_user_id)
    .bind(crate::origin::command_id(event.command_id))
    .bind(crate::origin::event_facts(event.facts))
    .bind(event.security_context)
    .bind(initiated_by)
    .execute(&mut *conn)
    .await?;
    sqlx::query!("INSERT INTO penfii.outbox(event_id) VALUES($1)", event_id)
        .execute(&mut *conn)
        .await?;
    Ok(event_id)
}

/// `emit` for events that have no version and carry only a few facts.
pub async fn emit_simple(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    target_kind: &str,
    target_id: Uuid,
    kind: &str,
    actor_user_id: Option<Uuid>,
    facts: Value,
) -> Result<Uuid, CoreError> {
    emit(
        conn,
        NewEvent {
            workspace_id,
            target_kind,
            target_id,
            target_version: None,
            kind,
            actor_user_id,
            command_id: Uuid::new_v4(),
            facts,
            security_context: Value::Object(Default::default()),
        },
    )
    .await
}

/// A consumer whose whole effect is rows in PostgreSQL. The effect and the receipt's DONE are
/// committed together, so a crash redoes both and a duplicate is impossible.
pub trait PgConsumer: Send + Sync {
    fn name(&self) -> &'static str;
    fn accepts(&self, event_kind: &str) -> bool;
    fn handle<'a>(&'a self, conn: &'a mut PgConnection, event: &'a EventRow) -> HandlerFuture<'a>;
    /// Called after a batch was committed, for work that must not happen inside the transaction
    /// (telling a connected client to look again).
    fn committed(&self) {}
}

/// A consumer with an effect outside PostgreSQL (the search index). It runs without holding a
/// transaction and must be idempotent.
pub trait ExternalConsumer: Send + Sync {
    fn name(&self) -> &'static str;
    fn accepts(&self, event_kind: &str) -> bool;
    fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a>;
    /// Handles a claimed batch in one go, with one result per event in the order given: a failure is its own event's,
    /// and costs only that event an attempt. `None` (the default): the events are handled one at a time, each
    /// reported before the next starts.
    fn handle_batch<'a>(
        &'a self,
        _pool: &'a PgPool,
        _events: &'a [EventRow],
    ) -> Option<BatchFuture<'a>> {
        None
    }
    /// `true`: the error says that what the consumer writes to cannot be used now (unreachable, overloaded, refusing
    /// everyone), and nothing about the event. Such a delivery is given back without costing an attempt, however long
    /// that lasts.
    fn is_outage(&self, _error: &CoreError) -> bool {
        false
    }
    /// `true` while what the consumer writes to cannot be used at all. An outage found while it is `false` is one of a
    /// part (one document, one index): what is given back then is also delayed, so that it does not stay at the head
    /// of the queue.
    fn is_down(&self) -> bool {
        false
    }
    /// Asked before each claim; `false`: nothing is claimed this round.
    fn ready(&self) -> ReadyFuture<'_> {
        Box::pin(async { true })
    }
}

pub type ReadyFuture<'a> = Pin<Box<dyn Future<Output = bool> + Send + 'a>>;

pub type BatchFuture<'a> = Pin<Box<dyn Future<Output = Vec<Result<(), CoreError>>> + Send + 'a>>;

#[derive(Clone)]
pub struct Registry {
    pub pg: Vec<Arc<dyn PgConsumer>>,
    pub external: Vec<Arc<dyn ExternalConsumer>>,
    /// First retry delay; it doubles up to `max_backoff_secs`.
    pub backoff_base_secs: i64,
    pub max_backoff_secs: i64,
    pub max_attempts: i32,
    pub lease_secs: i64,
    pub batch: i64,
    /// Restricts every step to one Workspace. Tests use it so parallel tests do not take each
    /// other's events; production leaves it empty.
    pub workspace: Option<Uuid>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            pg: Vec::new(),
            external: Vec::new(),
            backoff_base_secs: 5,
            max_backoff_secs: 900,
            max_attempts: 12,
            lease_secs: 60,
            batch: 50,
            workspace: None,
        }
    }
}

impl Registry {
    fn interested(&self, event_kind: &str) -> Vec<&'static str> {
        let mut names: Vec<&'static str> = self
            .pg
            .iter()
            .filter(|c| c.accepts(event_kind))
            .map(|c| c.name())
            .collect();
        names.extend(
            self.external
                .iter()
                .filter(|c| c.accepts(event_kind))
                .map(|c| c.name()),
        );
        names
    }

    fn backoff(&self, attempts: i32) -> i64 {
        let exp = u32::try_from(attempts.saturating_sub(1).clamp(0, 20)).unwrap_or(0);
        self.backoff_base_secs
            .saturating_mul(1i64 << exp)
            .min(self.max_backoff_secs)
    }

    /// How long a delivery that was given back for an outage of a part is left alone: 30 seconds with the defaults.
    fn hold_secs(&self) -> i64 {
        self.backoff_base_secs
            .saturating_mul(6)
            .min(self.max_backoff_secs)
    }
}

// The fan-out's claim. `outbox` has no `seq`, and one statement that joins it with `domain_events` in `seq` order is
// planned from the statistics: while they said that events waited when none did, it walked every event ever stored, at
// every poll. So each claim first looks, in the index of the undispatched rows, how much is due, at most
// `FAN_OUT_BOUND` rows and no join. Nothing due: done. Up to the bound: the events of those rows are ordered by `seq`
// and then locked one at a time, so the history is not in the plan. More: that sorting would be paid again for every
// batch of a long backlog, so the joined statement is used, which stops as soon as it has its batch.

/// The most due rows that are sorted by the claim itself. About 2,000 buffers and a millisecond at the bound, at every claim.
#[doc(hidden)]
pub const FAN_OUT_BOUND: usize = 1000;

/// What is due, one more than the bound at most: limit.
#[doc(hidden)]
pub const FAN_OUT_DUE: &str = "SELECT event_id FROM penfii.outbox
     WHERE dispatched_at IS NULL AND available_at <= now()
     ORDER BY available_at, event_id
     LIMIT $1";

/// The claim of a short queue: limit, Workspace, what is due.
#[doc(hidden)]
pub const FAN_OUT_SHORT: &str = "WITH ordered AS MATERIALIZED (
        SELECT event_id, event_kind, seq FROM penfii.domain_events
        WHERE event_id = ANY($3) AND ($2::uuid IS NULL OR workspace_id = $2)
        ORDER BY seq
     )
     SELECT q.event_id, q.event_kind, q.seq FROM ordered q
     CROSS JOIN LATERAL (
        SELECT 1 FROM penfii.outbox l
        WHERE l.event_id=q.event_id AND l.dispatched_at IS NULL AND l.available_at <= now()
        FOR UPDATE SKIP LOCKED
     ) held
     LIMIT $1";

/// The claim of a long queue: limit, Workspace.
#[doc(hidden)]
pub const FAN_OUT_LONG: &str = "SELECT o.event_id, e.event_kind, e.seq
     FROM penfii.outbox o JOIN penfii.domain_events e ON e.event_id=o.event_id
     WHERE o.dispatched_at IS NULL AND o.available_at <= now()
       AND ($2::uuid IS NULL OR e.workspace_id = $2)
     ORDER BY e.seq
     FOR UPDATE OF o SKIP LOCKED
     LIMIT $1";

/// Turns undispatched outbox rows into receipts. A crash before the commit leaves the rows
/// undispatched, so the step can simply run again.
///
/// Receipts are made here and nowhere else: nothing makes work out of an event that has none. That is why
/// `retention` may remove the receipts and the outbox row of a delivered event.
pub async fn fan_out(pool: &PgPool, registry: &Registry, limit: i64) -> Result<usize, CoreError> {
    let mut tx = pool.begin().await?;
    let due: Vec<Uuid> = sqlx::query_scalar(FAN_OUT_DUE)
        .bind(FAN_OUT_BOUND as i64 + 1)
        .fetch_all(&mut *tx)
        .await?;
    let claim = match due.len() {
        0 => return Ok(0),
        1..=FAN_OUT_BOUND => sqlx::query(FAN_OUT_SHORT)
            .bind(limit)
            .bind(registry.workspace)
            .bind(&due),
        _ => sqlx::query(FAN_OUT_LONG)
            .bind(limit)
            .bind(registry.workspace),
    };
    let rows = claim.fetch_all(&mut *tx).await?;
    for row in &rows {
        let event_id: Uuid = row.try_get("event_id")?;
        let kind: String = row.try_get("event_kind")?;
        let seq: i64 = row.try_get("seq")?;
        for name in registry.interested(&kind) {
            sqlx::query(
                "INSERT INTO penfii.consumer_receipts(event_id, consumer, seq) VALUES($1,$2,$3)
                 ON CONFLICT DO NOTHING",
            )
            .bind(event_id)
            .bind(name)
            .bind(seq)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query!(
            "UPDATE penfii.outbox SET dispatched_at=now() WHERE event_id=$1",
            event_id
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(rows.len())
}

// The claims (PFI-219). Each reads at most as many index entries as it takes, in `seq` order, whatever the history
// or the queue holds: a receipt in backoff is `waiting` and outside the index, a claimed one is `RUNNING` and outside
// it too. The events are fetched per claimed receipt (the lateral subquery), so that no plan reads the history.
// `$3`/`$5` is the Workspace filter of the tests; production binds NULL.

/// The receipts that are still to be delivered. Written as the predicates of the claim indexes, so that a query for
/// them reads those and not the history (`waiting` is only ever set on a PENDING receipt).
pub const UNFINISHED: &str =
    "((state = 'PENDING' AND NOT waiting) OR waiting OR state = 'RUNNING')";

/// Puts back the receipts whose backoff has passed. Each is updated once per failure.
#[doc(hidden)]
pub const PROMOTE_DUE: &str = "UPDATE penfii.consumer_receipts SET waiting = false
    WHERE consumer = $1 AND waiting AND available_at <= now()";

/// The claim of a PostgreSQL consumer: consumer, limit, Workspace.
#[doc(hidden)]
pub const PG_CLAIM: &str = "WITH picked AS (
        SELECT r.event_id, r.seq FROM penfii.consumer_receipts r
        WHERE r.consumer=$1 AND r.state='PENDING' AND NOT r.waiting AND r.available_at <= now()
          AND ($3::uuid IS NULL OR EXISTS(
               SELECT 1 FROM penfii.domain_events w WHERE w.event_id=r.event_id AND w.workspace_id=$3))
        ORDER BY r.seq
        FOR UPDATE OF r SKIP LOCKED
        LIMIT $2
     )
     SELECT e.* FROM picked p
     CROSS JOIN LATERAL (SELECT * FROM penfii.domain_events d WHERE d.event_id=p.event_id OFFSET 0) e
     ORDER BY p.seq";

/// The claim of an external consumer: consumer, limit, lease token, lease seconds, Workspace, max attempts.
/// `attempts` counts claims: every claim of a receipt, the first and a re-claim after its lease
/// ran out, adds one, in the same statement that takes the lease. A receipt that has already been
/// claimed `max_attempts` times and is claimed again (its worker never reported back, again and
/// again) is not handed out: it becomes DEAD, so a worker that keeps dying cannot go on forever.
#[doc(hidden)]
pub const EXTERNAL_CLAIM: &str = "WITH ready AS (
        SELECT r.event_id, r.seq FROM penfii.consumer_receipts r
        WHERE r.consumer=$1 AND r.state='PENDING' AND NOT r.waiting AND r.available_at <= now()
          AND ($5::uuid IS NULL OR EXISTS(
               SELECT 1 FROM penfii.domain_events w WHERE w.event_id=r.event_id AND w.workspace_id=$5))
        ORDER BY r.seq
        FOR UPDATE OF r SKIP LOCKED
        LIMIT $2
     ),
     expired AS (
        SELECT r.event_id, r.seq FROM penfii.consumer_receipts r
        WHERE r.consumer=$1 AND r.state='RUNNING' AND r.lease_until <= now()
          AND ($5::uuid IS NULL OR EXISTS(
               SELECT 1 FROM penfii.domain_events w WHERE w.event_id=r.event_id AND w.workspace_id=$5))
        ORDER BY r.lease_until
        FOR UPDATE OF r SKIP LOCKED
        LIMIT $2
     ),
     picked AS (
        SELECT event_id FROM (SELECT * FROM ready UNION ALL SELECT * FROM expired) c ORDER BY seq LIMIT $2
     ),
     marked AS (
        UPDATE penfii.consumer_receipts r
        SET state = CASE WHEN r.attempts >= $6 THEN 'DEAD' ELSE 'RUNNING' END,
            attempts = CASE WHEN r.attempts >= $6 THEN r.attempts ELSE r.attempts + 1 END,
            lease_token = CASE WHEN r.attempts >= $6 THEN NULL ELSE $3 END,
            lease_until = CASE WHEN r.attempts >= $6 THEN NULL
                               ELSE now() + make_interval(secs => $4::double precision) END,
            last_error_code = CASE WHEN r.attempts >= $6 THEN 'lease_expired' ELSE r.last_error_code END,
            updated_at = now()
        WHERE r.consumer=$1 AND r.event_id = ANY(ARRAY(SELECT event_id FROM picked))
        RETURNING r.event_id, r.state
     )
     SELECT e.* FROM marked m
     CROSS JOIN LATERAL (SELECT * FROM penfii.domain_events d WHERE d.event_id=m.event_id OFFSET 0) e
     WHERE m.state = 'RUNNING' ORDER BY e.seq";

async fn promote_due(pool: &PgPool, consumer: &str) -> Result<(), CoreError> {
    sqlx::query(PROMOTE_DUE)
        .bind(consumer)
        .execute(pool)
        .await?;
    Ok(())
}

/// What a consumer's panic is recorded as: an `Internal` error whose text starts with this, and whose code
/// is `panic`. The consumer's event then follows the ordinary failure path (attempts, backoff, `DEAD`).
const PANIC_PREFIX: &str = "panic: ";

fn panic_error(message: &str) -> CoreError {
    CoreError::Internal(format!("{PANIC_PREFIX}{message}"))
}

fn code_of(error: &CoreError) -> String {
    match error {
        CoreError::Internal(message) if message.starts_with(PANIC_PREFIX) => "panic".into(),
        // The search indexer's errors are codes already (`search_unavailable`, `search_bulk_item_failed`, ...).
        CoreError::Internal(message) if message.starts_with("search_") => message.clone(),
        CoreError::NotFound => "not_found".into(),
        CoreError::Unauthenticated => "unauthenticated".into(),
        CoreError::Validation(_) => "validation".into(),
        CoreError::Forbidden(_) => "forbidden".into(),
        CoreError::Conflict { code, .. }
        | CoreError::Rule { code, .. }
        | CoreError::Denied { code, .. } => (*code).into(),
        CoreError::ReauthRequired { .. } => "reauth_required".into(),
        CoreError::MfaRequired => "mfa_required".into(),
        CoreError::MfaCodeInvalid => "mfa_code_invalid".into(),
        CoreError::RateLimited { .. } => "rate_limited".into(),
        CoreError::DbUnavailable(_) => "db_unavailable".into(),
        CoreError::StorageUnavailable(_) => "storage_unavailable".into(),
        CoreError::StorageFull(_) | CoreError::DatabaseFull(_) => "storage_full".into(),
        CoreError::Internal(_) => "internal".into(),
    }
}

/// The failure of a PostgreSQL consumer's event. The receipt row is locked by the transaction that
/// handles it (`FOR UPDATE SKIP LOCKED` in [`run_pg_consumer`]), so nobody else can change it
/// meanwhile and no lease token is needed; the attempt is counted here, when it failed (a rolled
/// back transaction leaves no claim behind).
async fn record_pg_failure(
    conn: &mut PgConnection,
    registry: &Registry,
    event_id: Uuid,
    consumer: &str,
    error: &CoreError,
) -> Result<(), CoreError> {
    let current: i32 = sqlx::query_scalar(
        "SELECT attempts FROM penfii.consumer_receipts WHERE event_id=$1 AND consumer=$2",
    )
    .bind(event_id)
    .bind(consumer)
    .fetch_one(&mut *conn)
    .await?;
    let attempts = current + 1;
    let dead = attempts >= registry.max_attempts;
    // Only a code is stored. A payload could carry text the reader may not see.
    tracing::warn!(consumer, %event_id, attempts, code = %code_of(error), "event consumer failed");
    sqlx::query(
        "UPDATE penfii.consumer_receipts
         SET state=$3, attempts=$4, last_error_code=$5, lease_token=NULL, lease_until=NULL, waiting = ($3 = 'PENDING'),
             available_at = now() + make_interval(secs => $6::double precision), updated_at=now()
         WHERE event_id=$1 AND consumer=$2",
    )
    .bind(event_id)
    .bind(consumer)
    .bind(if dead { "DEAD" } else { "PENDING" })
    .bind(attempts)
    .bind(code_of(error))
    .bind(registry.backoff(attempts) as f64)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Runs one batch for a PostgreSQL consumer. Returns how many receipts were handled.
pub async fn run_pg_consumer(
    pool: &PgPool,
    registry: &Registry,
    consumer: &Arc<dyn PgConsumer>,
) -> Result<usize, CoreError> {
    promote_due(pool, consumer.name()).await?;
    let mut tx = pool.begin().await?;
    let rows = sqlx::query(PG_CLAIM)
        .bind(consumer.name())
        .bind(registry.batch)
        .bind(registry.workspace)
        .fetch_all(&mut *tx)
        .await?;
    let mut events = rows
        .iter()
        .map(EventRow::from_row)
        .collect::<Result<Vec<_>, _>>()?;
    // Held until the batch is committed, all at once and in one order: a permanent deletion waits for what is made
    // from these events and then removes it too. Read again under the lock, so that what a deletion that committed
    // after the claim emptied is not used.
    let ids: Vec<Uuid> = events.iter().map(|event| event.event_id).collect();
    let current: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT event_id, facts FROM penfii.domain_events WHERE event_id = ANY($1) ORDER BY event_id FOR SHARE",
    )
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    for (event_id, facts) in current {
        if let Some(event) = events.iter_mut().find(|event| event.event_id == event_id) {
            event.facts = facts;
        }
    }
    let mut handled = 0;
    for event in events {
        let mut savepoint = sqlx::Connection::begin(&mut *tx).await?;
        // A panic in the consumer is this event's failure, like an error: the savepoint is rolled back and the
        // attempt is counted, so one event that always panics ends as DEAD instead of taking the worker down.
        let result = match crate::lifecycle::contained(consumer.handle(&mut savepoint, &event))
            .await
        {
            Ok(result) => result,
            Err(message) => {
                tracing::error!(consumer = consumer.name(), event_id = %event.event_id, %message, "event consumer panicked");
                Err(panic_error(&message))
            }
        };
        match result {
            Ok(()) => {
                savepoint.commit().await?;
                sqlx::query(
                    "UPDATE penfii.consumer_receipts SET state='DONE', last_error_code=NULL, updated_at=now() WHERE event_id=$1 AND consumer=$2",
                )
                .bind(event.event_id)
                .bind(consumer.name())
                .execute(&mut *tx)
                .await?;
            }
            Err(error) => {
                savepoint.rollback().await?;
                record_pg_failure(&mut tx, registry, event.event_id, consumer.name(), &error)
                    .await?;
            }
        }
        handled += 1;
    }
    tx.commit().await?;
    if handled > 0 {
        consumer.committed();
    }
    Ok(handled)
}

/// Runs one batch for an external consumer using a lease instead of a long transaction.
pub async fn run_external_consumer(
    pool: &PgPool,
    registry: &Registry,
    consumer: &Arc<dyn ExternalConsumer>,
) -> Result<usize, CoreError> {
    if !consumer.ready().await {
        return Ok(0);
    }
    promote_due(pool, consumer.name()).await?;
    let token = Uuid::new_v4();
    let claimed = sqlx::query(EXTERNAL_CLAIM)
        .bind(consumer.name())
        .bind(registry.batch)
        .bind(token)
        .bind(registry.lease_secs as f64)
        .bind(registry.workspace)
        .bind(registry.max_attempts)
        .fetch_all(pool)
        .await?;
    let events = claimed
        .iter()
        .map(EventRow::from_row)
        .collect::<Result<Vec<_>, _>>()?;
    if events.is_empty() {
        return Ok(0);
    }
    // A consumer that is slow (an overloaded service) keeps its lease for as long as it works: a lease that runs out
    // is for a worker that died. Otherwise another instance would claim the same events again and again, and healthy
    // ones would end as `DEAD` with `lease_expired`.
    tokio::select! {
        handled = handle_claimed(pool, registry, consumer, token, &events) => handled,
        never = keep_lease(pool, registry, consumer.name(), token) => match never {},
    }
}

/// Extends the lease of what `token` still holds, three times in each lease, for as long as it is polled.
async fn keep_lease(
    pool: &PgPool,
    registry: &Registry,
    consumer: &str,
    token: Uuid,
) -> std::convert::Infallible {
    let every = Duration::from_millis((registry.lease_secs.max(1) as u64).saturating_mul(1000) / 3);
    loop {
        tokio::time::sleep(every).await;
        let renewed = sqlx::query(
            "UPDATE penfii.consumer_receipts SET lease_until = now() + make_interval(secs => $3::double precision)
             WHERE consumer=$1 AND lease_token=$2 AND state='RUNNING'",
        )
        .bind(consumer)
        .bind(token)
        .bind(registry.lease_secs as f64)
        .execute(pool)
        .await;
        if let Err(error) = renewed {
            tracing::warn!(?error, consumer, "event lease could not be renewed");
        }
    }
}

/// Handles claimed events and records each result. Returns how many were not given back for an outage.
async fn handle_claimed(
    pool: &PgPool,
    registry: &Registry,
    consumer: &Arc<dyn ExternalConsumer>,
    token: Uuid,
    events: &[EventRow],
) -> Result<usize, CoreError> {
    if let Some(batch) = consumer.handle_batch(pool, events) {
        match crate::lifecycle::contained(batch).await {
            Ok(results) if results.len() == events.len() => {
                let outage = report_batch(pool, registry, consumer, token, events, results).await?;
                return Ok(events.len() - outage);
            }
            // Nothing is known about any one event: they are handled one at a time, so that the failure finds its own.
            Ok(results) => {
                tracing::error!(
                    consumer = consumer.name(),
                    events = events.len(),
                    results = results.len(),
                    "event consumer answered for another number of events than it was given"
                );
            }
            Err(message) => {
                tracing::error!(consumer = consumer.name(), %message, "event consumer panicked on a batch");
            }
        }
    }
    let mut handled = 0;
    for (index, event) in events.iter().enumerate() {
        let result = match crate::lifecycle::contained(consumer.handle(pool, event)).await {
            Ok(result) => result,
            Err(message) => {
                tracing::error!(consumer = consumer.name(), event_id = %event.event_id, %message, "event consumer panicked");
                Err(panic_error(&message))
            }
        };
        let outage = report_batch(
            pool,
            registry,
            consumer,
            token,
            std::slice::from_ref(event),
            vec![result],
        )
        .await?;
        if outage == 0 {
            handled += 1;
        } else if consumer.is_down() {
            // The others would meet the same: they are given back untried.
            give_back(
                pool,
                consumer.name(),
                token,
                &events[index + 1..],
                "search_unavailable",
                None,
            )
            .await?;
            break;
        }
    }
    Ok(handled)
}

/// Returns claimed deliveries under the lease `token` with their attempt given back. Without `hold_secs` they are as
/// before the claim. With it they are not claimed again for that long, and `held_since` keeps the time they have been
/// due since, so what reports the age of waiting work keeps seeing it.
async fn give_back(
    pool: &PgPool,
    consumer: &str,
    token: Uuid,
    events: &[EventRow],
    code: &str,
    hold_secs: Option<i64>,
) -> Result<(), CoreError> {
    if events.is_empty() {
        return Ok(());
    }
    let ids: Vec<Uuid> = events.iter().map(|event| event.event_id).collect();
    sqlx::query(
        "UPDATE penfii.consumer_receipts
         SET state='PENDING', attempts=GREATEST(attempts - 1, 0), last_error_code=$4, lease_token=NULL, lease_until=NULL,
             waiting = $5::double precision IS NOT NULL,
             available_at = CASE WHEN $5::double precision IS NULL THEN available_at
                                 ELSE now() + make_interval(secs => $5) END,
             held_since = CASE WHEN $5::double precision IS NULL THEN held_since
                               ELSE COALESCE(held_since, available_at) END
         WHERE event_id = ANY($1) AND consumer=$2 AND lease_token=$3 AND state='RUNNING'",
    )
    .bind(&ids)
    .bind(consumer)
    .bind(token)
    .bind(code)
    .bind(hold_secs.map(|secs| secs as f64))
    .execute(pool)
    .await?;
    Ok(())
}

/// Records what became of claimed events. Every report is made under the lease token this worker was given: when the
/// lease ran out and another worker claimed the receipt, it changes nothing.
async fn report_batch(
    pool: &PgPool,
    registry: &Registry,
    handler: &Arc<dyn ExternalConsumer>,
    token: Uuid,
    events: &[EventRow],
    results: Vec<Result<(), CoreError>>,
) -> Result<usize, CoreError> {
    let consumer = handler.name();
    let mut done = Vec::new();
    // Events to give back because of an outage, by code.
    let mut given_back: BTreeMap<String, Vec<EventRow>> = BTreeMap::new();
    for (event, result) in events.iter().zip(results) {
        match result {
            Ok(()) => done.push(event.event_id),
            Err(error) if handler.is_outage(&error) => {
                given_back
                    .entry(code_of(&error))
                    .or_default()
                    .push(event.clone());
            }
            Err(error) => {
                if !fail_claimed(pool, registry, event.event_id, consumer, token, &error).await? {
                    stale_report(consumer, 1);
                }
            }
        }
    }
    let hold = (!handler.is_down()).then(|| registry.hold_secs());
    let mut outage = 0;
    for (code, events) in &given_back {
        give_back(pool, consumer, token, events, code, hold).await?;
        outage += events.len();
    }
    if done.is_empty() {
        return Ok(outage);
    }
    let applied = sqlx::query(
        "UPDATE penfii.consumer_receipts SET state='DONE', last_error_code=NULL, lease_token=NULL, lease_until=NULL, held_since=NULL, updated_at=now()
         WHERE event_id = ANY($1) AND consumer=$2 AND lease_token=$3 AND state='RUNNING'",
    )
    .bind(&done)
    .bind(consumer)
    .bind(token)
    .execute(pool)
    .await?
    .rows_affected();
    let stale = (done.len() as u64).saturating_sub(applied);
    if stale > 0 {
        stale_report(consumer, stale);
    }
    Ok(outage)
}

fn stale_report(consumer: &str, receipts: u64) {
    tracing::warn!(
        consumer,
        receipts,
        "stale consumer result ignored: the lease was taken over by another worker"
    );
}

/// The failure of an external consumer's event, reported by the worker that holds the lease `token`.
/// One statement: the attempts were counted when the receipt was claimed, so this only decides what
/// the receipt becomes (`DEAD` once `max_attempts` claims are used up, else `PENDING` after the
/// backoff of that attempt count) and releases the lease. `false` when the lease is no longer this
/// worker's (another worker claimed the receipt, or an operator reset it): nothing is changed.
async fn fail_claimed(
    pool: &PgPool,
    registry: &Registry,
    event_id: Uuid,
    consumer: &str,
    token: Uuid,
    error: &CoreError,
) -> Result<bool, CoreError> {
    // Only a code is stored. A payload could carry text the reader may not see.
    let code = code_of(error);
    let updated = sqlx::query(
        "UPDATE penfii.consumer_receipts
         SET state = CASE WHEN attempts >= $4 THEN 'DEAD' ELSE 'PENDING' END,
             last_error_code = $5, lease_token = NULL, lease_until = NULL, waiting = attempts < $4, held_since = NULL,
             available_at = now() + make_interval(secs =>
                 LEAST($7::double precision,
                       $6::double precision * power(2, LEAST(GREATEST(attempts - 1, 0), 20)))),
             updated_at = now()
         WHERE event_id = $1 AND consumer = $2 AND lease_token = $3 AND state = 'RUNNING'
         RETURNING attempts, state",
    )
    .bind(event_id)
    .bind(consumer)
    .bind(token)
    .bind(registry.max_attempts)
    .bind(&code)
    .bind(registry.backoff_base_secs as f64)
    .bind(registry.max_backoff_secs as f64)
    .fetch_optional(pool)
    .await?;
    let Some(row) = updated else {
        return Ok(false);
    };
    let attempts: i32 = row.try_get("attempts")?;
    let state: String = row.try_get("state")?;
    tracing::warn!(consumer, %event_id, attempts, %state, code = %code, "event consumer failed");
    Ok(true)
}

/// A delivery that failed too often and was given up on.
#[derive(Debug)]
pub struct DeadReceipt {
    pub event_id: Uuid,
    pub consumer: String,
    pub event_kind: String,
    pub attempts: i32,
    pub last_error_code: Option<String>,
}

pub async fn dead_receipts(pool: &PgPool, limit: i64) -> Result<Vec<DeadReceipt>, CoreError> {
    Ok(sqlx::query_as!(
        DeadReceipt,
        "SELECT r.event_id, r.consumer, e.event_kind, r.attempts, r.last_error_code
         FROM penfii.consumer_receipts r JOIN penfii.domain_events e ON e.event_id=r.event_id
         WHERE r.state='DEAD' ORDER BY e.seq LIMIT $1",
        limit
    )
    .fetch_all(pool)
    .await?)
}

/// Gives dead deliveries a fresh set of attempts. Only `DEAD` receipts change, so a delivery that
/// is pending, running or done is never touched. Consumers see the event again exactly as they
/// would after a crash, which they already have to tolerate.
pub async fn requeue_dead(
    pool: &PgPool,
    consumer: Option<&str>,
    event_id: Option<Uuid>,
) -> Result<u64, CoreError> {
    let done = sqlx::query(
        "UPDATE penfii.consumer_receipts
         SET state='PENDING', attempts=0, waiting=false, held_since=NULL, available_at=now(), lease_token=NULL, lease_until=NULL,
             last_error_code=NULL, updated_at=now()
         WHERE state='DEAD' AND ($1::text IS NULL OR consumer=$1) AND ($2::uuid IS NULL OR event_id=$2)",
    )
    .bind(consumer)
    .bind(event_id)
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// Fans out and runs every consumer until nothing is left to do. Tests and the admin CLI use it;
/// the background tasks use the same functions on a timer.
pub async fn run_until_idle(pool: &PgPool, registry: &Registry) -> Result<usize, CoreError> {
    let mut total = 0;
    for _ in 0..1000 {
        let mut round = fan_out(pool, registry, 100).await?;
        for consumer in &registry.pg {
            round += run_pg_consumer(pool, registry, consumer).await?;
        }
        for consumer in &registry.external {
            round += run_external_consumer(pool, registry, consumer).await?;
        }
        if round == 0 {
            break;
        }
        total += round;
    }
    Ok(total)
}

/// Starts one background task for the fan-out and one per consumer. Consumers are independent
/// tasks, which is what keeps a failing consumer from delaying the others.
pub fn spawn(pool: PgPool, registry: Registry) -> Vec<tokio::task::JoinHandle<()>> {
    let registry = Arc::new(registry);
    let mut handles = Vec::new();
    let idle = Duration::from_millis(500);
    {
        let (pool, registry) = (pool.clone(), registry.clone());
        handles.push(crate::lifecycle::spawn_worker(
            "event fan-out",
            async move {
                while !crate::lifecycle::stopping() {
                    match fan_out(&pool, &registry, 100).await {
                        Ok(0) => crate::lifecycle::pause(idle).await,
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(?error, "event fan-out failed");
                            crate::lifecycle::pause(Duration::from_secs(2)).await;
                        }
                    }
                }
            },
        ));
    }
    for consumer in registry.pg.clone() {
        let (pool, registry) = (pool.clone(), registry.clone());
        handles.push(crate::lifecycle::spawn_worker(
            "event consumer",
            async move {
                while !crate::lifecycle::stopping() {
                    match run_pg_consumer(&pool, &registry, &consumer).await {
                        Ok(0) => crate::lifecycle::pause(idle).await,
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(
                                ?error,
                                consumer = consumer.name(),
                                "consumer batch failed"
                            );
                            crate::lifecycle::pause(Duration::from_secs(2)).await;
                        }
                    }
                }
            },
        ));
    }
    for consumer in registry.external.clone() {
        let (pool, registry) = (pool.clone(), registry.clone());
        handles.push(crate::lifecycle::spawn_worker(
            "external event consumer",
            async move {
                while !crate::lifecycle::stopping() {
                    match run_external_consumer(&pool, &registry, &consumer).await {
                        Ok(0) => crate::lifecycle::pause(idle).await,
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(
                                ?error,
                                consumer = consumer.name(),
                                "consumer batch failed"
                            );
                            crate::lifecycle::pause(Duration::from_secs(2)).await;
                        }
                    }
                }
            },
        ));
    }
    handles
}
