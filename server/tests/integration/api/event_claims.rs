//! PFI-219: what a consumer's claim reads and in which order it delivers, and the search consumer's batches.

use std::sync::{Arc, Mutex};

use penfii_core::CoreError;
use penfii_core::events::{self, EventRow, ExternalConsumer, HandlerFuture, PgConsumer, Registry};
use penfii_core::search::client::{OsClient, OsConfig};
use penfii_core::search::index::{Indexer, SearchConsumer};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::{World, workspace};

/// Events of one Workspace, each on `target` or, without one, on an object of its own.
async fn events_of(pool: &PgPool, workspace: Uuid, kind: &str, target: Option<Uuid>, count: i64) {
    sqlx::query(
        "INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,command_id)
         SELECT gen_random_uuid(), $1, upper(split_part($2,'.',1)), COALESCE($3, gen_random_uuid()), $2, 'SYSTEM',
                gen_random_uuid()
         FROM generate_series(1,$4)",
    )
    .bind(workspace)
    .bind(kind)
    .bind(target)
    .bind(count)
    .execute(pool)
    .await
    .unwrap();
}

/// Receipts for the events of `kind` that have none yet, as fan-out would make them, in the given state.
async fn receipts(pool: &PgPool, kind: &str, consumer: &str, set: &str) {
    sqlx::query(
        "INSERT INTO penfii.consumer_receipts(event_id,consumer,seq)
         SELECT e.event_id, $2, e.seq FROM penfii.domain_events e WHERE e.event_kind=$1
         ON CONFLICT DO NOTHING",
    )
    .bind(kind)
    .bind(consumer)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(&format!(
        "UPDATE penfii.consumer_receipts r SET {set} FROM penfii.domain_events e
         WHERE e.event_id=r.event_id AND e.event_kind=$1 AND r.consumer=$2"
    ))
    .bind(kind)
    .bind(consumer)
    .execute(pool)
    .await
    .unwrap();
}

/// Vacuums `table`, and goes on only when none of its dead rows is left. A snapshot that is older than their
/// end keeps them, also in the indexes, where every claim then walks over them; an autovacuum worker that analyzes some
/// other table of this database holds one for a moment.
async fn vacuumed(pool: &PgPool, table: &str) {
    loop {
        sqlx::query(&format!("VACUUM penfii.{table}"))
            .execute(pool)
            .await
            .unwrap();
        let dead: i64 = sqlx::query_scalar(
            "SELECT pg_stat_get_dead_tuples(format('penfii.%I', $1::text)::regclass)",
        )
        .bind(table)
        .fetch_one(pool)
        .await
        .unwrap();
        if dead == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
}

async fn vacuumed_and_analyzed(pool: &PgPool, table: &str) {
    vacuumed(pool, table).await;
    sqlx::query(&format!("ANALYZE penfii.{table}"))
        .execute(pool)
        .await
        .unwrap();
}

/// Shared buffers a statement touched, with the plan PostgreSQL uses for any parameter values (the plan a
/// long-running process ends up with). The statement is rolled back.
async fn buffers(pool: &PgPool, sql: &str, bind: &[Bound]) -> (i64, i64) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL plan_cache_mode = force_generic_plan")
        .execute(&mut *tx)
        .await
        .unwrap();
    let explain = format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {sql}");
    let mut query = sqlx::query_scalar::<_, Value>(&explain);
    for value in bind {
        query = match value {
            Bound::Text(v) => query.bind(*v),
            Bound::Int(v) => query.bind(*v),
            Bound::Small(v) => query.bind(*v),
            Bound::Float(v) => query.bind(*v),
            Bound::Id(v) => query.bind(*v),
        };
    }
    let plan = query.fetch_one(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    let top = &plan[0]["Plan"];
    (
        top["Shared Hit Blocks"].as_i64().unwrap() + top["Shared Read Blocks"].as_i64().unwrap(),
        top["Actual Rows"].as_f64().unwrap() as i64,
    )
}

enum Bound {
    Text(&'static str),
    Int(i64),
    Small(i32),
    Float(f64),
    Id(Option<Uuid>),
}

/// The buffers and rows of the claims over a queue whose head is full of receipts that have nothing to do now.
async fn claim_costs(pool: &PgPool) -> [(i64, i64); 3] {
    vacuumed_and_analyzed(pool, "consumer_receipts").await;
    vacuumed_and_analyzed(pool, "domain_events").await;
    let promote = buffers(pool, events::PROMOTE_DUE, &[Bound::Text("inbox")]).await;
    let pg = buffers(
        pool,
        events::PG_CLAIM,
        &[Bound::Text("inbox"), Bound::Int(50), Bound::Id(None)],
    )
    .await;
    let external = buffers(
        pool,
        events::EXTERNAL_CLAIM,
        &[
            Bound::Text("search"),
            Bound::Int(50),
            Bound::Id(Some(Uuid::new_v4())),
            Bound::Float(60.0),
            Bound::Id(None),
            Bound::Small(12),
        ],
    )
    .await;
    [promote, pg, external]
}

/// History (DONE), then a head of receipts in backoff and under a live lease, then what is ready.
async fn queue(pool: &PgPool, workspace: Uuid, round: u32, ready: i64) {
    for consumer in ["inbox", "search"] {
        let kind = |what: &str| format!("probe.{consumer}_{what}_{round}");
        for (what, count, set) in [
            ("done", 10_000, "state='DONE', seq=NULL"),
            (
                "backoff",
                3_000,
                "waiting=true, available_at=now()+interval '1 hour'",
            ),
            (
                "leased",
                500,
                "state='RUNNING', lease_token=gen_random_uuid(), lease_until=now()+interval '1 hour'",
            ),
            ("ready", ready, "state='PENDING'"),
        ] {
            events_of(pool, workspace, &kind(what), None, count).await;
            receipts(pool, &kind(what), consumer, set).await;
        }
    }
}

/// The claim reads about what it takes: neither the history nor the receipts that wait at the head of the queue add
/// to it, and an idle claim reads next to nothing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_claim_reads_no_more_when_the_history_and_the_backoff_queue_grow(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "claims").await;

    queue(&world.pool, ws, 1, 0).await;
    let idle = claim_costs(&world.pool).await;
    for (i, (blocks, rows)) in idle.iter().enumerate() {
        assert_eq!(*rows, 0, "statement {i}");
        assert!(*blocks < 30, "idle statement {i} read {blocks} buffers");
    }

    queue(&world.pool, ws, 2, 200).await;
    let one = claim_costs(&world.pool).await;
    queue(&world.pool, ws, 3, 200).await;
    queue(&world.pool, ws, 4, 200).await;
    let more = claim_costs(&world.pool).await;
    println!("idle {idle:?}, busy {one:?}, with twice the history {more:?}");
    for i in [1, 2] {
        assert_eq!((one[i].1, more[i].1), (50, 50), "statement {i}");
        // Twice the rows can add one level to a primary key's B-tree, and no more: three lookups a claimed row.
        assert!(
            more[i].0 <= one[i].0 + 150,
            "statement {i}: {} then {} buffers",
            one[i].0,
            more[i].0
        );
    }
    assert!(one[1].0 < 1_000, "inbox claim read {} buffers", one[1].0);
    assert!(one[2].0 < 2_000, "search claim read {} buffers", one[2].0);
}

/// `count` more events with their outbox row, not yet fanned out.
async fn undispatched(pool: &PgPool, workspace: Uuid, kind: &str, count: i64) {
    events_of(pool, workspace, kind, None, count).await;
    sqlx::query(
        "INSERT INTO penfii.outbox(event_id, seq) SELECT event_id, seq FROM penfii.domain_events WHERE event_kind=$1",
    )
    .bind(kind)
    .execute(pool)
    .await
    .unwrap();
}

/// What a claim of the fan-out reads under the plan a long-running process ends up with, rolled back: shared buffers,
/// and the `seq` of the events it takes.
async fn fan_out_claim(pool: &PgPool, workspace: Option<Uuid>, limit: i64) -> (i64, Vec<i64>) {
    let (read, _) = buffers(
        pool,
        events::FAN_OUT_CLAIM,
        &[Bound::Int(limit), Bound::Id(workspace)],
    )
    .await;
    let mut tx = pool.begin().await.unwrap();
    let mut taken: Vec<i64> = sqlx::query(events::FAN_OUT_CLAIM)
        .bind(limit)
        .bind(workspace)
        .fetch_all(&mut *tx)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get("seq"))
        .collect();
    tx.rollback().await.unwrap();
    taken.sort_unstable();
    (read, taken)
}

async fn seqs(pool: &PgPool, kind: &str) -> Vec<i64> {
    sqlx::query_scalar("SELECT seq FROM penfii.domain_events WHERE event_kind=$1 ORDER BY seq")
        .bind(kind)
        .fetch_all(pool)
        .await
        .unwrap()
}

/// The statistics of `outbox` can say that events wait when none does: the last autoanalyze of a burst falls into its
/// end, and what is delivered after it is too little to cause another. The claim must not depend on that. Believing
/// them, it walked every event ever stored in `seq` order, twice a second, with an empty queue.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_fan_out_claim_does_not_read_the_history_when_the_statistics_are_old(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Queue").await;
    let pool = world.pool.clone();
    sqlx::query("UPDATE penfii.outbox SET dispatched_at=now()")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(
        "ALTER TABLE penfii.outbox SET (autovacuum_enabled = false);
         ALTER TABLE penfii.domain_events SET (autovacuum_enabled = false)",
    )
    .execute(&pool)
    .await
    .unwrap();
    undispatched(&pool, ws, "history.made", 20_000).await;
    // Analyzed while everything waited, then delivered; vacuumed, so that no dead entry is what is counted.
    sqlx::raw_sql("ANALYZE penfii.outbox; ANALYZE penfii.domain_events")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.outbox SET dispatched_at=now()")
        .execute(&pool)
        .await
        .unwrap();
    for table in ["outbox", "domain_events"] {
        vacuumed(&pool, table).await;
    }

    let (read, taken) = fan_out_claim(&pool, None, 100).await;
    assert!(taken.is_empty());
    assert!(read <= 20, "an empty queue cost {read} buffers");

    undispatched(&pool, ws, "new.made", 5).await;
    let (read, taken) = fan_out_claim(&pool, None, 100).await;
    assert_eq!(taken, seqs(&pool, "new.made").await);
    assert!(read <= 100, "5 waiting events cost {read} buffers");
}

/// A long queue is drained a batch at a time: what a claim costs must not grow with what waits behind it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_fan_out_claim_reads_no_more_when_the_backlog_grows(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Backlog").await;
    let pool = world.pool.clone();
    sqlx::query("UPDATE penfii.outbox SET dispatched_at=now()")
        .execute(&pool)
        .await
        .unwrap();
    let mut costs = Vec::new();
    for (kind, added) in [("first.made", 5_000), ("more.made", 45_000)] {
        undispatched(&pool, ws, kind, added).await;
        for table in ["outbox", "domain_events"] {
            vacuumed_and_analyzed(&pool, table).await;
        }
        let (read, taken) = fan_out_claim(&pool, None, 100).await;
        assert_eq!(taken, seqs(&pool, "first.made").await[..100]);
        costs.push(read);
    }
    assert!(
        costs[1] <= costs[0] + costs[0] / 4,
        "a claim read {costs:?} buffers with 5,000 and 50,000 events waiting"
    );
}

/// The opposite of the test above: the statistics say that nothing waits, and a long backlog does, behind a long history.
/// This is the state a burst starts in.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_fan_out_claim_reads_only_its_batch_of_a_backlog_behind_a_long_history(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Burst").await;
    let pool = world.pool.clone();
    sqlx::raw_sql(
        "ALTER TABLE penfii.outbox SET (autovacuum_enabled = false);
         ALTER TABLE penfii.domain_events SET (autovacuum_enabled = false)",
    )
    .execute(&pool)
    .await
    .unwrap();
    undispatched(&pool, ws, "history.made", 100_000).await;
    sqlx::query("UPDATE penfii.outbox SET dispatched_at=now()")
        .execute(&pool)
        .await
        .unwrap();
    for table in ["outbox", "domain_events"] {
        vacuumed_and_analyzed(&pool, table).await;
    }
    undispatched(&pool, ws, "burst.made", 2_000).await;
    let all = seqs(&pool, "burst.made").await;

    let (read, taken) = fan_out_claim(&pool, None, 100).await;
    assert_eq!(taken, all[..100]);
    assert!(read < 1_000, "a claim read {read} buffers");
    // Still so in the middle of the backlog, over the entries that the batches before it left in the index.
    let registry = Registry::default();
    for _ in 0..10 {
        assert_eq!(events::fan_out(&pool, &registry, 100).await.unwrap(), 100);
    }
    let (later, taken) = fan_out_claim(&pool, None, 100).await;
    assert_eq!(taken, all[1_000..1_100]);
    assert!(later < 1_000, "a later claim read {later} buffers");
    println!(
        "a claim of 100 behind 100,000 delivered events: {read} buffers, {later} after 10 batches"
    );
}

/// `fan_out` itself takes the oldest events first, whatever the order they became due in. An outbox row without `seq`,
/// as a v0.8.0 server still running during the upgrade writes it, is older than those with one and comes first.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn fan_out_takes_the_oldest_events_first(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Order").await;
    let pool = world.pool.clone();
    let registry = Registry::default();
    while events::fan_out(&pool, &registry, 100).await.unwrap() > 0 {}

    undispatched(&pool, ws, "queued.made", 350).await;
    // `available_at` against the order of `seq`, as when a transaction that started earlier wrote later.
    sqlx::query(
        "UPDATE penfii.outbox o SET available_at = now() - make_interval(secs => e.seq)
         FROM penfii.domain_events e WHERE e.event_id=o.event_id AND o.dispatched_at IS NULL",
    )
    .execute(&pool)
    .await
    .unwrap();
    let all = seqs(&pool, "queued.made").await;
    sqlx::query("UPDATE penfii.outbox SET seq=NULL WHERE seq=ANY($1)")
        .bind(&all[..2])
        .execute(&pool)
        .await
        .unwrap();
    let mut dispatched = 0;
    for batch in [1, 200, 100] {
        assert_eq!(
            events::fan_out(&pool, &registry, batch).await.unwrap() as i64,
            batch
        );
        dispatched += batch as usize;
        let done: Vec<i64> = sqlx::query_scalar(
            "SELECT e.seq FROM penfii.outbox o JOIN penfii.domain_events e ON e.event_id=o.event_id
             WHERE e.event_kind='queued.made' AND o.dispatched_at IS NOT NULL ORDER BY e.seq",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        // The two without `seq` have no order between them.
        if dispatched > 1 {
            assert_eq!(done, all[..dispatched]);
        } else {
            assert!(all[..2].contains(&done[0]));
        }
    }
}

/// Fanning out a batch and finishing it in a PostgreSQL consumer take as many statements for 100 events as for 10; the
/// consumer's savepoint around each event is its own.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_batch_is_recorded_in_as_many_statements_whatever_it_holds(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Statements").await;
    let pool = world.pool.clone();
    let recorder: Arc<dyn PgConsumer> = Arc::new(Recorder::default());
    let registry = Registry {
        pg: vec![recorder.clone()],
        batch: 100,
        workspace: Some(ws),
        ..Default::default()
    };
    while events::fan_out(&pool, &registry, 100).await.unwrap() > 0 {}
    let mut counts = Vec::new();
    for size in [10, 100] {
        events_of(&pool, ws, "probe.ordered", None, size).await;
        sqlx::query(
            "INSERT INTO penfii.outbox(event_id, seq) SELECT event_id, seq FROM penfii.domain_events e
             WHERE event_kind='probe.ordered' AND NOT EXISTS (SELECT 1 FROM penfii.outbox o WHERE o.event_id=e.event_id)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (fanned, fan_out) =
            crate::common::count_statements(events::fan_out(&pool, &registry, 100)).await;
        let (handled, consumed) =
            crate::common::count_statements(events::run_pg_consumer(&pool, &registry, &recorder))
                .await;
        assert_eq!(
            (fanned.unwrap() as i64, handled.unwrap() as i64),
            (size, size)
        );
        // One of each event's own is its savepoint.
        counts.push((fan_out, consumed - size as usize));
    }
    println!("statements of (fan-out, consumer) for 10 and 100 events: {counts:?}");
    assert!(counts[0].0 >= 3, "{counts:?}");
    assert_eq!(counts[0], counts[1]);
}

/// The oldest events first, those of the asked Workspace only, none that is not due, and none that another fan-out
/// holds: the next ones in their place.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_fan_out_claim_takes_the_oldest_due_events_that_nobody_holds(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "Mine").await;
    let other = workspace(world, "Other").await;
    let pool = world.pool.clone();
    // What setting the two up recorded is delivered.
    sqlx::query("UPDATE penfii.outbox SET dispatched_at=now()")
        .execute(&pool)
        .await
        .unwrap();
    undispatched(&pool, ws, "mine.made", 6).await;
    undispatched(&pool, other, "other.made", 2).await;
    let mine = seqs(&pool, "mine.made").await;
    // The second is not due yet; `available_at` is not in the order of `seq`.
    sqlx::query(
        "UPDATE penfii.outbox o SET available_at = now() + CASE WHEN e.seq=$1 THEN interval '1 hour'
             ELSE make_interval(secs => -e.seq) END
         FROM penfii.domain_events e WHERE e.event_id=o.event_id",
    )
    .bind(mine[1])
    .execute(&pool)
    .await
    .unwrap();

    let (_, taken) = fan_out_claim(&pool, Some(ws), 3).await;
    assert_eq!(taken, [mine[0], mine[2], mine[3]]);
    let (_, all) = fan_out_claim(&pool, None, 100).await;
    assert_eq!(all.len(), 7);

    let mut holder = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM penfii.outbox o JOIN penfii.domain_events e ON e.event_id=o.event_id
         WHERE e.seq = ANY($1) FOR UPDATE OF o",
    )
    .bind([mine[0], mine[2]])
    .fetch_all(&mut *holder)
    .await
    .unwrap();
    let (_, taken) = fan_out_claim(&pool, Some(ws), 3).await;
    assert_eq!(taken, [mine[3], mine[4], mine[5]]);
    holder.rollback().await.unwrap();
}

/// Records the `seq` of every event it is given.
#[derive(Default)]
struct Recorder(Mutex<Vec<i64>>);

impl ExternalConsumer for Recorder {
    fn name(&self) -> &'static str {
        "order_external"
    }
    fn accepts(&self, kind: &str) -> bool {
        kind == "probe.ordered"
    }
    fn handle<'a>(&'a self, _pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        self.0.lock().unwrap().push(event.seq);
        Box::pin(async { Ok(()) })
    }
}

impl PgConsumer for Recorder {
    fn name(&self) -> &'static str {
        "order_pg"
    }
    fn accepts(&self, kind: &str) -> bool {
        kind == "probe.ordered"
    }
    fn handle<'a>(&'a self, _conn: &'a mut PgConnection, event: &'a EventRow) -> HandlerFuture<'a> {
        self.0.lock().unwrap().push(event.seq);
        Box::pin(async { Ok(()) })
    }
}

/// Events of one object that are fanned out together, more than one batch of them, arrive in `seq` order.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn consumers_get_the_events_of_an_object_in_order_across_batches(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "order").await;
    events_of(&world.pool, ws, "probe.ordered", Some(Uuid::new_v4()), 180).await;
    sqlx::query(
        "INSERT INTO penfii.outbox(event_id, seq)
         SELECT event_id, seq FROM penfii.domain_events WHERE event_kind='probe.ordered'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    let (pg, external) = (Arc::new(Recorder::default()), Arc::new(Recorder::default()));
    let registry = Registry {
        pg: vec![pg.clone()],
        external: vec![external.clone()],
        workspace: Some(ws),
        ..Default::default()
    };
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let expected: Vec<i64> = sqlx::query_scalar(
        "SELECT seq FROM penfii.domain_events WHERE event_kind='probe.ordered' ORDER BY seq",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(*pg.0.lock().unwrap(), expected, "PostgreSQL consumer");
    assert_eq!(*external.0.lock().unwrap(), expected, "external consumer");
}

/// A stand-in for OpenSearch's `_bulk`: it answers each request as the test says and keeps the ids it was asked to
/// write.
mod fake_bulk {
    use super::*;
    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::post;
    use tokio::sync::Notify;

    #[derive(Clone, Copy)]
    pub enum Answer {
        /// Every item is written but the ones for the poisoned object.
        Items,
        /// The whole request is refused with this status.
        Status(u16),
        /// Every request is refused with this status, whatever it holds.
        Always(u16),
        /// Every item is written but the ones for the poisoned object, which answer this status.
        Item(u16),
        /// Like `Items`, once the test says so.
        Held,
        /// Every item of every request is refused with this status, as under a write block.
        Block(u16),
    }

    #[derive(Default)]
    pub struct Fake {
        pub script: Mutex<Vec<Answer>>,
        pub poisoned: Mutex<Option<Uuid>>,
        pub requests: Mutex<Vec<Vec<Uuid>>>,
        pub entered: Notify,
        pub release: Notify,
        /// The probe is not answered.
        pub down: std::sync::atomic::AtomicBool,
        /// A request that holds one of these fails as a whole with 503, as one that always times out does.
        pub hanging: Mutex<Vec<Uuid>>,
        /// Items for this index are refused with 403.
        pub blocked_index: Mutex<Option<&'static str>>,
    }

    async fn probe(State(fake): State<Arc<Fake>>) -> StatusCode {
        if fake.down.load(std::sync::atomic::Ordering::SeqCst) {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::OK
        }
    }

    async fn bulk(State(fake): State<Arc<Fake>>, body: Bytes) -> axum::response::Response {
        let mut ids = Vec::new();
        let mut actions = Vec::new();
        let mut indices = Vec::new();
        let mut lines = std::str::from_utf8(&body).unwrap().lines();
        while let Some(line) = lines.next() {
            let action: Value = serde_json::from_str(line).unwrap();
            let (name, meta) = action.as_object().unwrap().iter().next().unwrap();
            ids.push(meta["_id"].as_str().unwrap().parse::<Uuid>().unwrap());
            actions.push(name.clone());
            indices.push(meta["_index"].as_str().unwrap().to_owned());
            if name == "index" {
                lines.next();
            }
        }
        fake.requests.lock().unwrap().push(ids.clone());
        let answer = {
            let mut script = fake.script.lock().unwrap();
            match script.first() {
                None => Answer::Items,
                Some(&always @ (Answer::Always(_) | Answer::Block(_))) => always,
                Some(_) => script.remove(0),
            }
        };
        let mut item_status = 400;
        let mut blocked = None;
        match answer {
            Answer::Block(status) => blocked = Some(status),
            Answer::Status(status) | Answer::Always(status) => {
                return (StatusCode::from_u16(status).unwrap(), "{}").into_response();
            }
            Answer::Held => {
                fake.entered.notify_one();
                fake.release.notified().await;
            }
            Answer::Item(status) => item_status = status,
            Answer::Items => {}
        }
        if ids
            .iter()
            .any(|id| fake.hanging.lock().unwrap().contains(id))
        {
            return (StatusCode::SERVICE_UNAVAILABLE, "{}").into_response();
        }
        let blocked_index = *fake.blocked_index.lock().unwrap();
        let refused: Vec<bool> = indices
            .iter()
            .map(|index| Some(index.as_str()) == blocked_index)
            .collect();
        let poisoned = *fake.poisoned.lock().unwrap();
        let items: Vec<Value> = ids
            .iter()
            .zip(&actions)
            .zip(&refused)
            .map(|((id, action), refused)| {
                let status =
                    blocked
                        .or(refused.then_some(403))
                        .unwrap_or(if Some(*id) == poisoned {
                            item_status
                        } else {
                            200
                        });
                json!({action: {"_id": id, "status": status}})
            })
            .collect();
        let errors = blocked.is_some()
            || refused.contains(&true)
            || ids.iter().any(|id| Some(*id) == poisoned);
        axum::Json(json!({"errors": errors, "items": items})).into_response()
    }

    /// Serves the fake and points a search consumer at it, with an index for messages.
    pub async fn consumer(pool: &PgPool, fake: Arc<Fake>) -> Arc<dyn ExternalConsumer> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/_bulk", post(bulk))
            .route("/", axum::routing::get(probe))
            .with_state(fake);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = OsClient::new(OsConfig::with_prefix(&url, "fake")).unwrap();
        let indexer = Arc::new(Indexer::new(pool.clone(), client));
        indexer.state("message").await.unwrap();
        sqlx::query(
            "UPDATE penfii.search_index_state SET live_index='fake-message' WHERE kind='message'",
        )
        .execute(pool)
        .await
        .unwrap();
        Arc::new(SearchConsumer::new(indexer).probing_after(std::time::Duration::ZERO))
    }
}

use fake_bulk::{Answer, Fake};
use std::sync::atomic::Ordering;

/// Fifty events of fifty messages, fanned out to the search consumer and nothing else.
async fn fifty_messages(
    pool: PgPool,
    script: Vec<Answer>,
) -> (World, Registry, Arc<Fake>, Vec<Uuid>) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "bulk").await;
    events_of(&world.pool, ws, "message.probe", None, 50).await;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM penfii.domain_events WHERE event_kind='message.probe' ORDER BY seq",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap();
    receipts(&world.pool, "message.probe", "search", "state='PENDING'").await;
    let fake = Arc::new(Fake::default());
    *fake.script.lock().unwrap() = script;
    let registry = Registry {
        external: vec![fake_bulk::consumer(&world.pool, fake.clone()).await],
        backoff_base_secs: 0,
        max_backoff_secs: 0,
        max_attempts: 3,
        workspace: Some(ws),
        ..Default::default()
    };
    (world, registry, fake, ids)
}

async fn run(world: &World, registry: &Registry) -> usize {
    events::run_external_consumer(&world.pool, registry, &registry.external[0])
        .await
        .unwrap()
}

/// (state, attempts, last error) -> receipts.
async fn outcomes(pool: &PgPool) -> Vec<(String, i32, Option<String>, i64)> {
    sqlx::query_as(
        "SELECT state, attempts, last_error_code, count(*) FROM penfii.consumer_receipts
         WHERE consumer='search' GROUP BY 1,2,3 ORDER BY 1,2,3",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

fn outcome(
    state: &str,
    attempts: i32,
    error: Option<&str>,
    count: i64,
) -> (String, i32, Option<String>, i64) {
    (state.to_owned(), attempts, error.map(str::to_owned), count)
}

/// One document that cannot be indexed among fifty: it alone uses up its attempts, the others are done at once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_document_that_cannot_be_indexed_fails_alone(pool: PgPool) {
    let (world, registry, fake, ids) = fifty_messages(pool, Vec::new()).await;
    *fake.poisoned.lock().unwrap() = Some(ids[17]);
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DONE", 1, None, 49),
            outcome("PENDING", 1, Some("search_bulk_item_failed"), 1)
        ]
    );
    while run(&world, &registry).await > 0 {}
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DEAD", 3, Some("search_bulk_item_failed"), 1),
            outcome("DONE", 1, None, 49)
        ]
    );
    // It is what `/readyz` reports as degraded.
    let health = penfii_core::health::read(&world.pool).await.unwrap();
    assert_eq!(health.dead, 1);
    let requests = fake.requests.lock().unwrap();
    assert_eq!(
        requests.iter().map(Vec::len).collect::<Vec<_>>(),
        [50, 1, 1]
    );
}

/// OpenSearch does not answer: the batch is given back after one request with no attempt spent, nothing more is claimed
/// while the probe fails, however many rounds that lasts, and the index catches up by itself afterwards.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_outage_spends_no_attempts_and_pauses_the_consumer(pool: PgPool) {
    let (world, registry, fake, _) = fifty_messages(pool, vec![Answer::Status(503)]).await;
    fake.down.store(true, Ordering::SeqCst);
    for _ in 0..3 * registry.max_attempts {
        assert_eq!(run(&world, &registry).await, 0);
    }
    assert_eq!(fake.requests.lock().unwrap().len(), 1);
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome("PENDING", 0, Some("search_unavailable"), 50)]
    );
    fake.down.store(false, Ordering::SeqCst);
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 50)]);
}

/// The probe answers but writes are refused (a disk watermark's write block): still no attempt is spent.
async fn a_write_block_spends_no_attempts(pool: PgPool, status: u16) {
    let (world, registry, _, _) = fifty_messages(pool, vec![Answer::Block(status)]).await;
    for _ in 0..3 * registry.max_attempts {
        assert_eq!(run(&world, &registry).await, 0);
    }
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome(
            "PENDING",
            0,
            Some("search_bulk_item_unavailable"),
            50
        )]
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_cluster_block_answered_403_spends_no_attempts(pool: PgPool) {
    a_write_block_spends_no_attempts(pool, 403).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_cluster_block_answered_429_spends_no_attempts(pool: PgPool) {
    a_write_block_spends_no_attempts(pool, 429).await;
}

/// A delete of a document that is not there is done.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_delete_that_finds_nothing_is_done(pool: PgPool) {
    let (world, registry, _, _) = fifty_messages(pool, vec![Answer::Block(404)]).await;
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 50)]);
}

/// A batch that takes longer than its lease keeps it for as long as its worker is at it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_lease_of_a_slow_batch_is_renewed(pool: PgPool) {
    let (world, mut registry, fake, _) = fifty_messages(pool, vec![Answer::Held]).await;
    registry.lease_secs = 3;
    let worker = tokio::spawn({
        let (pool, registry) = (world.pool.clone(), registry.clone());
        async move {
            events::run_external_consumer(&pool, &registry, &registry.external[0])
                .await
                .map_err(|e: CoreError| format!("{e:?}"))
        }
    });
    fake.entered.notified().await;
    sqlx::query("UPDATE penfii.consumer_receipts SET lease_until = now() - interval '1 second'")
        .execute(&world.pool)
        .await
        .unwrap();
    // Wait for the renewal itself, not for a time; the bound only turns a missing renewal into a failure.
    let mut renewed = false;
    for _ in 0..1200 {
        renewed = sqlx::query_scalar(
            "SELECT bool_and(lease_until > now()) FROM penfii.consumer_receipts WHERE consumer='search'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if renewed {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(renewed, "the lease was not renewed");
    fake.release.notify_one();
    assert_eq!(worker.await.unwrap(), Ok(50));
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 50)]);
}

/// A request refused as a whole for its content is split, so that what is refused is found, and each refused document
/// is charged. One that fails for another reason while OpenSearch answers is halved to look for a document it fails
/// for; when nothing is taken, nobody is charged and the looking stops after a bounded number of requests.
async fn whole_request_refused(pool: PgPool, status: u16, requests: usize, code: &str) {
    let (world, registry, fake, _) = fifty_messages(pool, vec![Answer::Always(status)]).await;
    // A refusal for the content costs each document an attempt; one that is the service's costs none.
    let (handled, attempts) = if requests > 50 { (50, 1) } else { (0, 0) };
    assert_eq!(run(&world, &registry).await, handled);
    assert_eq!(fake.requests.lock().unwrap().len(), requests);
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome("PENDING", attempts, Some(code), 50)]
    );
}

macro_rules! whole_request {
    ($($name:ident: $status:literal, $requests:literal, $code:literal;)*) => {$(
        #[sqlx::test(migrator = "crate::common::GUARD")]
        async fn $name(pool: PgPool) {
            whole_request_refused(pool, $status, $requests, $code).await;
        }
    )*};
}

whole_request! {
    a_request_too_large_is_split: 413, 51, "search_rejected_413_unknown";
    a_malformed_request_is_split: 400, 51, "search_rejected_400_unknown";
    an_overloaded_service_is_asked_a_bounded_number_of_times: 429, 16, "search_unavailable";
    a_missing_permission_is_asked_a_bounded_number_of_times: 403, 16, "search_rejected_403_unknown";
    a_missing_target_is_asked_a_bounded_number_of_times: 404, 16, "search_rejected_404_unknown";
    a_failing_service_is_asked_a_bounded_number_of_times: 503, 16, "search_unavailable";
}

/// A request split because it was too large writes every object that fits.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_parts_of_a_split_request_are_written(pool: PgPool) {
    let (world, registry, fake, _) = fifty_messages(pool, vec![Answer::Status(413)]).await;
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 50)]);
    assert_eq!(fake.requests.lock().unwrap().len(), 51);
}

/// Refused credentials fail the probe too: one request, and nothing is looked for.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn refused_credentials_get_no_more_requests(pool: PgPool) {
    let (world, registry, fake, _) = fifty_messages(pool, vec![Answer::Always(401)]).await;
    fake.down.store(true, Ordering::SeqCst);
    assert_eq!(run(&world, &registry).await, 0);
    assert_eq!(fake.requests.lock().unwrap().len(), 1);
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome(
            "PENDING",
            0,
            Some("search_rejected_401_unknown"),
            50
        )]
    );
}

/// An item refused while others are taken, and while a write after it still succeeds, is the document's own.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_item_that_alone_is_refused_is_charged(pool: PgPool) {
    let (world, registry, fake, ids) = fifty_messages(pool, vec![Answer::Item(429)]).await;
    *fake.poisoned.lock().unwrap() = Some(ids[17]);
    assert_eq!(run(&world, &registry).await, 50);
    // The batch, and one write after it that shows the index takes writes.
    assert_eq!(fake.requests.lock().unwrap().len(), 2);
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DONE", 1, None, 49),
            outcome("PENDING", 1, Some("search_document_failed"), 1)
        ]
    );
}

/// A message that exists, so that there is a document to write when nothing in the batch is one.
async fn a_real_message(world: &World) {
    let ws = workspace(world, "canary").await;
    let channel = super::channel(world, ws, "canary", "PUBLIC").await;
    let (status, body) = super::send(
        world,
        &world.owner_cookie,
        channel,
        "a document",
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{body}");
}

/// Documents that always fail the request they are in: the others are written in the same pass, and only those are
/// charged, to `DEAD` after their twelve attempts.
async fn always_failing_documents(pool: PgPool, failing: &[usize]) {
    let (world, mut registry, fake, ids) = fifty_messages(pool, Vec::new()).await;
    a_real_message(&world).await;
    registry.max_attempts = 12;
    *fake.hanging.lock().unwrap() = failing.iter().map(|n| ids[*n]).collect();
    let others = 50 - failing.len() as i64;
    let count = failing.len() as i64;
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DONE", 1, None, others),
            outcome("PENDING", 1, Some("search_document_failed"), count)
        ]
    );
    let mut rounds = 1;
    while run(&world, &registry).await > 0 {
        rounds += 1;
        assert!(rounds <= 12);
    }
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DEAD", 12, Some("search_document_failed"), count),
            outcome("DONE", 1, None, others)
        ]
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn one_always_failing_document_among_fifty_goes_dead_alone(pool: PgPool) {
    always_failing_documents(pool, &[17]).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn three_always_failing_documents_in_one_batch_go_dead_alone(pool: PgPool) {
    always_failing_documents(pool, &[0, 1, 30]).await;
}

/// Every write refused for far longer than the attempts last, while OpenSearch answers: nothing is charged, and all
/// of it is written once writes work again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn refused_writes_charge_nothing_however_long_they_last(pool: PgPool) {
    let (world, registry, fake, _) = fifty_messages(pool, vec![Answer::Always(403)]).await;
    a_real_message(&world).await;
    for _ in 0..10 * registry.max_attempts {
        assert_eq!(run(&world, &registry).await, 0);
    }
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome(
            "PENDING",
            0,
            Some("search_rejected_403_unknown"),
            50
        )]
    );
    fake.script.lock().unwrap().clear();
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 50)]);
}

/// A failure with nothing to compare it with is not charged; it is left alone for a while, not sent again at once, and
/// its age stays what it was.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_cannot_be_judged_is_held_back_with_its_true_age(pool: PgPool) {
    let (world, mut registry, fake, ids) = fifty_messages(pool, Vec::new()).await;
    registry.backoff_base_secs = 600;
    registry.max_backoff_secs = 3600;
    *fake.hanging.lock().unwrap() = ids.clone();
    sqlx::query("UPDATE penfii.consumer_receipts SET available_at = now() - interval '1 hour'")
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(run(&world, &registry).await, 0);
    let requests = fake.requests.lock().unwrap().len();
    assert_eq!(run(&world, &registry).await, 0);
    assert_eq!(fake.requests.lock().unwrap().len(), requests);
    assert_eq!(
        outcomes(&world.pool).await,
        [outcome("PENDING", 0, Some("search_unavailable"), 50)]
    );
    let health = penfii_core::health::read(&world.pool).await.unwrap();
    assert!(
        health.oldest_waiting_seconds() >= Some(3600) && health.degraded(),
        "{health:?}"
    );
}

/// One item that is always refused as a busy service refuses: charged once and left to its backoff, not sent again
/// at once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_item_that_always_fails_is_not_sent_in_a_tight_loop(pool: PgPool) {
    let (world, mut registry, fake, ids) = fifty_messages(pool, vec![Answer::Item(503)]).await;
    registry.backoff_base_secs = 600;
    registry.max_backoff_secs = 3600;
    *fake.poisoned.lock().unwrap() = Some(ids[17]);
    assert_eq!(run(&world, &registry).await, 50);
    for _ in 0..5 {
        assert_eq!(run(&world, &registry).await, 0);
    }
    assert_eq!(fake.requests.lock().unwrap().len(), 2);
}

/// One kind whose index takes no writes: its events come first and are held back, the other kind goes on, and they
/// are written once the block is gone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_blocked_kind_does_not_hold_up_the_others(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "kinds").await;
    events_of(&world.pool, ws, "ticket.probe", None, 20).await;
    events_of(&world.pool, ws, "message.probe", None, 20).await;
    receipts(&world.pool, "ticket.probe", "search", "state='PENDING'").await;
    receipts(&world.pool, "message.probe", "search", "state='PENDING'").await;
    let fake = Arc::new(Fake::default());
    let consumer = fake_bulk::consumer(&world.pool, fake.clone()).await;
    sqlx::query(
        "INSERT INTO penfii.search_index_state(kind, mapping_version, live_index, phase)
         VALUES ('ticket', 1, 'fake-ticket', 'READY')
         ON CONFLICT (kind) DO UPDATE SET live_index='fake-ticket'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    *fake.blocked_index.lock().unwrap() = Some("fake-ticket");
    let registry = Registry {
        external: vec![consumer],
        backoff_base_secs: 600,
        max_backoff_secs: 3600,
        max_attempts: 3,
        batch: 10,
        workspace: Some(ws),
        ..Default::default()
    };
    let mut written = 0;
    for _ in 0..30 {
        written += run(&world, &registry).await;
    }
    assert_eq!(written, 20);
    assert_eq!(
        outcomes(&world.pool).await,
        [
            outcome("DONE", 1, None, 20),
            outcome("PENDING", 0, Some("search_bulk_item_unavailable"), 20)
        ]
    );
    *fake.blocked_index.lock().unwrap() = None;
    // The hold runs out.
    sqlx::query("UPDATE penfii.consumer_receipts SET available_at = now() WHERE state='PENDING'")
        .execute(&world.pool)
        .await
        .unwrap();
    while run(&world, &registry).await > 0 {}
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 1, None, 40)]);
}

/// A batch whose lease ran out is claimed again; what the first worker reports afterwards changes nothing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_batch_that_outlives_its_lease_is_taken_over(pool: PgPool) {
    let (world, registry, fake, ids) = fifty_messages(pool, vec![Answer::Held]).await;
    let first = tokio::spawn({
        let (pool, registry) = (world.pool.clone(), registry.clone());
        async move {
            events::run_external_consumer(&pool, &registry, &registry.external[0])
                .await
                .map_err(|e: CoreError| format!("{e:?}"))
        }
    });
    fake.entered.notified().await;
    sqlx::query("UPDATE penfii.consumer_receipts SET lease_until = now() - interval '1 second'")
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(run(&world, &registry).await, 50);
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 2, None, 50)]);
    // The first worker's request now fails for one object. It no longer holds the lease.
    *fake.poisoned.lock().unwrap() = Some(ids[0]);
    fake.release.notify_one();
    assert_eq!(first.await.unwrap(), Ok(50));
    assert_eq!(outcomes(&world.pool).await, [outcome("DONE", 2, None, 50)]);
}
