//! The event outbox, the dispatcher and its receipts.

use super::{World, call, make_ticket, new_project, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

mod p62_probe {
    use penfii_core::CoreError;
    use penfii_core::events::{EventRow, ExternalConsumer, HandlerFuture, PgConsumer};
    use sqlx::{PgConnection, PgPool};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Writes one row per event (idempotent) and can be told to fail the first N times.
    pub struct Probe {
        pub name: &'static str,
        pub fail_first: AtomicUsize,
        pub always_fail: bool,
        pub calls: AtomicUsize,
    }

    impl Probe {
        pub fn new(name: &'static str, fail_first: usize, always_fail: bool) -> Self {
            Self {
                name,
                fail_first: AtomicUsize::new(fail_first),
                always_fail,
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl PgConsumer for Probe {
        fn name(&self) -> &'static str {
            self.name
        }
        fn accepts(&self, kind: &str) -> bool {
            kind.starts_with("ticket.")
        }
        fn handle<'a>(
            &'a self,
            conn: &'a mut PgConnection,
            event: &'a EventRow,
        ) -> HandlerFuture<'a> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                sqlx::query("INSERT INTO penfii.p62_probe(consumer,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING")
                    .bind(self.name)
                    .bind(event.event_id)
                    .execute(&mut *conn)
                    .await?;
                if self.always_fail {
                    return Err(CoreError::validation("probe always fails"));
                }
                if self.fail_first.load(Ordering::SeqCst) > 0 {
                    self.fail_first.fetch_sub(1, Ordering::SeqCst);
                    // The effect above must be rolled back with the failure.
                    return Err(CoreError::validation("probe fails once"));
                }
                Ok(())
            })
        }
    }

    pub struct ExternalProbe {
        pub name: &'static str,
        pub calls: AtomicUsize,
    }

    impl ExternalConsumer for ExternalProbe {
        fn name(&self) -> &'static str {
            self.name
        }
        fn accepts(&self, kind: &str) -> bool {
            kind.starts_with("ticket.")
        }
        fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                sqlx::query("INSERT INTO penfii.p62_probe(consumer,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING")
                    .bind(self.name)
                    .bind(event.event_id)
                    .execute(pool)
                    .await?;
                Ok(())
            })
        }
    }
}

async fn probe_table(pool: &PgPool) {
    sqlx::query("CREATE TABLE IF NOT EXISTS penfii.p62_probe(consumer text NOT NULL, event_id uuid NOT NULL, PRIMARY KEY(consumer,event_id))")
        .execute(pool)
        .await
        .unwrap();
}

async fn probe_count(pool: &PgPool, consumer: &str, workspace_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.p62_probe p JOIN penfii.domain_events e ON e.event_id=p.event_id WHERE p.consumer=$1 AND e.workspace_id=$2")
        .bind(consumer)
        .bind(workspace_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(super) async fn receipt_states(
    pool: &PgPool,
    consumer: &str,
    workspace_id: Uuid,
) -> Vec<(String, i32)> {
    sqlx::query_as("SELECT r.state, r.attempts FROM penfii.consumer_receipts r JOIN penfii.domain_events e ON e.event_id=r.event_id WHERE r.consumer=$1 AND e.workspace_id=$2 ORDER BY e.seq")
        .bind(consumer)
        .bind(workspace_id)
        .fetch_all(pool)
        .await
        .unwrap()
}

fn fast_registry(workspace_id: Uuid) -> penfii_core::events::Registry {
    penfii_core::events::Registry {
        backoff_base_secs: 0,
        max_backoff_secs: 0,
        max_attempts: 3,
        workspace: Some(workspace_id),
        ..Default::default()
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_command_records_one_event_with_before_and_after_and_a_rolled_back_command_none(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = workspace(world, &format!("p62-ev-{}", Uuid::new_v4())).await;
    let (project_id, workflow) = new_project(world, workspace_id, "Events").await;
    let events = |kind: &'static str| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.domain_events WHERE workspace_id=$1 AND event_kind=$2",
            )
            .bind(workspace_id)
            .bind(kind)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let (status, ticket) = make_ticket(
        world,
        &project_id,
        "p62-ev-1",
        json!({"title":"Event ticket"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    assert_eq!(events("ticket.created").await, 1);
    let outbox: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.outbox o JOIN penfii.domain_events e ON e.event_id=o.event_id WHERE e.workspace_id=$1 AND o.dispatched_at IS NULL AND e.event_kind='ticket.created'")
        .bind(workspace_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(
        outbox, 1,
        "the outbox row is written in the same transaction"
    );
    // A refused command leaves no event behind.
    let (status, _) = make_ticket(world, &project_id, "p62-ev-bad", json!({"title":""})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(events("ticket.created").await, 1);
    // A State change records the filterable fields before and after.
    let done = workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = ticket["id"].as_str().unwrap();
    let (status, moved, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{id}/commands/move"),
        Some(&world.owner_cookie),
        Some("p62-ev-move"),
        Some(json!({"expectedRevision":1,"statusId":done})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let facts: Value = sqlx::query_scalar("SELECT facts FROM penfii.domain_events WHERE workspace_id=$1 AND event_kind='ticket.status_changed'")
        .bind(workspace_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(facts["before"]["statusCategory"], "NOT_STARTED", "{facts}");
    assert_eq!(facts["after"]["statusCategory"], "DONE", "{facts}");
    assert_eq!(facts["after"]["statusId"], done);
    assert!(
        facts["before"].get("labelIds").is_some() && facts["after"].get("assigneeId").is_some()
    );
    // Personal actions emit nothing.
    let before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.domain_events WHERE workspace_id=$1")
            .bind(workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let (status, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/workspaces/{workspace_id}/favorites"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"kind":"PROJECT","targetId":project_id})),
    )
    .await;
    assert!(status.is_success(), "favorite added: {status}");
    let after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.domain_events WHERE workspace_id=$1")
            .bind(workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(before, after);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_dispatcher_survives_failures_duplicates_crashes_and_parallel_runs(pool: PgPool) {
    use penfii_core::events;
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    let world = &World::new(pool).await;
    probe_table(&world.pool).await;
    let workspace_id = workspace(world, &format!("p62-disp-{}", Uuid::new_v4())).await;
    let (project_id, _) = new_project(world, workspace_id, "Dispatch").await;
    for n in 0..4 {
        let (status, v) = make_ticket(
            world,
            &project_id,
            &format!("p62-d-{n}"),
            json!({"title":format!("T{n}")}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
    }
    let healthy = Arc::new(p62_probe::Probe::new("healthy", 0, false));
    let flaky = Arc::new(p62_probe::Probe::new("flaky", 1, false));
    let broken = Arc::new(p62_probe::Probe::new("broken", 0, true));
    let external = Arc::new(p62_probe::ExternalProbe {
        name: "external",
        calls: 0.into(),
    });
    let mut registry = fast_registry(workspace_id);
    registry.pg = vec![healthy.clone(), flaky.clone(), broken.clone()];
    registry.external = vec![external.clone()];

    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();

    // Isolation: the broken consumer is dead after its attempts; the others finished everything.
    assert_eq!(probe_count(&world.pool, "healthy", workspace_id).await, 4);
    assert_eq!(probe_count(&world.pool, "external", workspace_id).await, 4);
    assert!(
        receipt_states(&world.pool, "healthy", workspace_id)
            .await
            .iter()
            .all(|(s, _)| s == "DONE")
    );
    assert!(
        receipt_states(&world.pool, "broken", workspace_id)
            .await
            .iter()
            .all(|(s, a)| s == "DEAD" && *a == 3)
    );
    // A failure rolls the effect back, then the retry succeeds: one row per event, no more.
    assert_eq!(probe_count(&world.pool, "flaky", workspace_id).await, 4);
    let flaky_states = receipt_states(&world.pool, "flaky", workspace_id).await;
    assert!(
        flaky_states.iter().all(|(s, _)| s == "DONE"),
        "{flaky_states:?}"
    );
    assert_eq!(
        flaky_states.iter().map(|(_, a)| *a).sum::<i32>(),
        1,
        "exactly one failed attempt"
    );

    // Duplicate delivery: finished receipts are not run again, and a forced re-run is harmless.
    let calls = healthy.calls.load(Ordering::SeqCst);
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(healthy.calls.load(Ordering::SeqCst), calls);
    sqlx::query("UPDATE penfii.consumer_receipts r SET state='PENDING' FROM penfii.domain_events e WHERE e.event_id=r.event_id AND e.workspace_id=$1 AND r.consumer='healthy'")
        .bind(workspace_id).execute(&world.pool).await.unwrap();
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(
        probe_count(&world.pool, "healthy", workspace_id).await,
        4,
        "same result when delivered twice"
    );

    // Crash: the process died after claiming. An expired lease is taken over; a live lease is not.
    let (_, v) = make_ticket(world, &project_id, "p62-d-crash", json!({"title":"Crash"})).await;
    let ticket_id: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    events::fan_out(&world.pool, &registry, 100).await.unwrap();
    sqlx::query("UPDATE penfii.consumer_receipts r SET state='RUNNING', lease_token=gen_random_uuid(), lease_until=now()+interval '1 hour' FROM penfii.domain_events e WHERE e.event_id=r.event_id AND e.target_id=$1 AND r.consumer='external'")
        .bind(ticket_id).execute(&world.pool).await.unwrap();
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(
        probe_count(&world.pool, "external", workspace_id).await,
        4,
        "a live lease is left alone"
    );
    sqlx::query("UPDATE penfii.consumer_receipts r SET lease_until=now()-interval '1 second' FROM penfii.domain_events e WHERE e.event_id=r.event_id AND e.target_id=$1 AND r.consumer='external'")
        .bind(ticket_id).execute(&world.pool).await.unwrap();
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(
        probe_count(&world.pool, "external", workspace_id).await,
        5,
        "the expired lease was taken over"
    );

    // Two dispatchers at once handle every receipt exactly once.
    for n in 0..6 {
        make_ticket(
            world,
            &project_id,
            &format!("p62-d-par-{n}"),
            json!({"title":format!("P{n}")}),
        )
        .await;
    }
    let (a, b) = tokio::join!(
        events::run_until_idle(&world.pool, &registry),
        events::run_until_idle(&world.pool, &registry)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(probe_count(&world.pool, "healthy", workspace_id).await, 11);
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.consumer_receipts r JOIN penfii.domain_events e ON e.event_id=r.event_id WHERE e.workspace_id=$1 AND r.consumer='healthy' AND r.state='DONE'")
        .bind(workspace_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(total, 11);
}

/// Closes the connection of whoever runs `what` (a trigger event) on `table`, at the end of that statement: PostgreSQL
/// goes away after the work and before the commit.
async fn cut_connection_on(pool: &PgPool, table: &str, what: &str) {
    sqlx::raw_sql(&format!(
        "CREATE OR REPLACE FUNCTION penfii.p62_cut() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NULL; END $$;
         CREATE TRIGGER p62_cut AFTER {what} ON penfii.{table} EXECUTE FUNCTION penfii.p62_cut()"
    ))
    .execute(pool)
    .await
    .unwrap();
}

async fn reconnect(pool: &PgPool, table: &str) {
    sqlx::raw_sql(&format!("DROP TRIGGER p62_cut ON penfii.{table}"))
        .execute(pool)
        .await
        .unwrap();
}

/// A connection lost before each commit of the pipeline (fan-out, PostgreSQL consumer, the report of an external
/// consumer), and an event whose transaction commits after a later one was delivered. In the end the events, their
/// receipts and the effects are the same set: nothing lost, nothing twice.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_lost_connection_at_any_commit_loses_and_repeats_nothing(pool: PgPool) {
    use penfii_core::events::{self, ExternalConsumer, PgConsumer};
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    let world = &World::new(pool).await;
    let pool = &world.pool;
    probe_table(pool).await;
    let ws = workspace(world, &format!("p62-cut-{}", Uuid::new_v4())).await;
    let inner = Arc::new(p62_probe::Probe::new("inner", 0, false));
    let outer = Arc::new(p62_probe::ExternalProbe {
        name: "outer",
        calls: 0.into(),
    });
    let mut registry = fast_registry(ws);
    registry.pg = vec![inner.clone()];
    registry.external = vec![outer.clone()];
    // The lease of a worker that went away is over at once.
    registry.lease_secs = 0;
    events::run_until_idle(pool, &registry).await.unwrap();

    let emit = async |conn: &mut sqlx::PgConnection| {
        events::emit_simple(
            conn,
            ws,
            "TICKET",
            Uuid::new_v4(),
            "ticket.updated",
            None,
            json!({}),
        )
        .await
        .unwrap()
    };
    let mut tx = pool.begin().await.unwrap();
    for _ in 0..5 {
        emit(&mut tx).await;
    }
    tx.commit().await.unwrap();
    let waiting = "SELECT count(*) FROM penfii.outbox o JOIN penfii.domain_events e USING (event_id)
                   WHERE e.workspace_id=$1 AND e.event_kind='ticket.updated' AND o.dispatched_at IS NULL";
    let count = async |sql: &str| -> i64 {
        sqlx::query_scalar(sql)
            .bind(ws)
            .fetch_one(pool)
            .await
            .unwrap()
    };

    cut_connection_on(pool, "outbox", "UPDATE").await;
    events::fan_out(pool, &registry, 100).await.unwrap_err();
    reconnect(pool, "outbox").await;
    assert_eq!(count(waiting).await, 5);
    assert!(receipt_states(pool, "inner", ws).await.is_empty());
    assert_eq!(events::fan_out(pool, &registry, 100).await.unwrap(), 5);

    let consumer: Arc<dyn PgConsumer> = inner.clone();
    cut_connection_on(pool, "consumer_receipts", "UPDATE OF state").await;
    events::run_pg_consumer(pool, &registry, &consumer)
        .await
        .unwrap_err();
    assert_eq!(inner.calls.load(Ordering::SeqCst), 5);
    assert_eq!(probe_count(pool, "inner", ws).await, 0, "rolled back");
    reconnect(pool, "consumer_receipts").await;

    // The external effect happened and its report was lost: the claim is made first, then the connection is cut.
    let consumer: Arc<dyn ExternalConsumer> = outer.clone();
    sqlx::raw_sql(
        "CREATE FUNCTION penfii.p62_cut_done() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN IF NEW.state = 'DONE' THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NULL; END $$;
         CREATE TRIGGER p62_cut AFTER UPDATE ON penfii.consumer_receipts FOR EACH ROW EXECUTE FUNCTION penfii.p62_cut_done()",
    )
    .execute(pool)
    .await
    .unwrap();
    events::run_external_consumer(pool, &registry, &consumer)
        .await
        .unwrap_err();
    assert_eq!(probe_count(pool, "outer", ws).await, 1, "it had its effect");
    reconnect(pool, "consumer_receipts").await;

    events::run_until_idle(pool, &registry).await.unwrap();
    assert_eq!(probe_count(pool, "inner", ws).await, 5);

    // Written first, committed last: the later one is delivered meanwhile.
    let mut late = pool.begin().await.unwrap();
    emit(&mut late).await;
    let mut tx = pool.begin().await.unwrap();
    emit(&mut tx).await;
    tx.commit().await.unwrap();
    events::run_until_idle(pool, &registry).await.unwrap();
    assert_eq!(probe_count(pool, "inner", ws).await, 6);
    late.commit().await.unwrap();
    events::run_until_idle(pool, &registry).await.unwrap();

    assert_eq!(count(waiting).await, 0);
    for consumer in ["inner", "outer"] {
        assert_eq!(probe_count(pool, consumer, ws).await, 7, "{consumer}");
        let states = receipt_states(pool, consumer, ws).await;
        assert_eq!(states.len(), 7, "{consumer}: {states:?}");
        assert!(
            states.iter().all(|(state, _)| state == "DONE"),
            "{consumer}: {states:?}"
        );
    }
    // The original, the delivery record and the effect of every event, side by side.
    let unmatched = "SELECT count(*) FROM (SELECT event_id FROM penfii.domain_events
                                           WHERE workspace_id=$1 AND event_kind='ticket.updated') e
                     CROSS JOIN (VALUES ('inner'), ('outer')) c(name)
                     LEFT JOIN penfii.consumer_receipts r ON r.event_id=e.event_id AND r.consumer=c.name AND r.state='DONE'
                     LEFT JOIN penfii.p62_probe p ON p.event_id=e.event_id AND p.consumer=c.name
                     WHERE r.event_id IS NULL OR p.event_id IS NULL";
    assert_eq!(count(unmatched).await, 0);
    assert_eq!(inner.calls.load(Ordering::SeqCst), 5 + 7);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn dead_deliveries_are_listed_and_requeued_safely(pool: PgPool) {
    use penfii_core::events;
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    let world = &World::new(pool).await;
    probe_table(&world.pool).await;
    let ws = workspace(world, &format!("p62-dead-{}", Uuid::new_v4())).await;
    let (project_id, _) = new_project(world, ws, "Dead").await;
    for n in 0..2 {
        make_ticket(
            world,
            &project_id,
            &format!("p62-dead-{n}"),
            json!({"title":format!("D{n}")}),
        )
        .await;
    }
    let revive = Arc::new(p62_probe::Probe::new("revive", 1000, false));
    let mut registry = fast_registry(ws);
    registry.pg = vec![revive.clone()];
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let states = receipt_states(&world.pool, "revive", ws).await;
    let total = states.len();
    assert!(
        total >= 2 && states.iter().all(|(s, a)| s == "DEAD" && *a == 3),
        "{states:?}"
    );
    assert_eq!(probe_count(&world.pool, "revive", ws).await, 0);
    let listed = events::dead_receipts(&world.pool, 1000).await.unwrap();
    assert!(listed.iter().filter(|d| d.consumer == "revive").count() >= total);
    assert!(
        listed
            .iter()
            .any(|d| d.last_error_code.as_deref() == Some("validation"))
    );

    // Another consumer's name changes nothing; the right name gives fresh attempts.
    assert_eq!(
        events::requeue_dead(&world.pool, Some("nobody"), None)
            .await
            .unwrap(),
        0
    );
    assert!(
        receipt_states(&world.pool, "revive", ws)
            .await
            .iter()
            .all(|(s, _)| s == "DEAD")
    );
    revive.fail_first.store(0, Ordering::SeqCst);
    let one = events::dead_receipts(&world.pool, 1000)
        .await
        .unwrap()
        .into_iter()
        .find(|d| d.consumer == "revive")
        .unwrap();
    assert_eq!(
        events::requeue_dead(&world.pool, Some("revive"), Some(one.event_id))
            .await
            .unwrap(),
        1,
        "one event only"
    );
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(probe_count(&world.pool, "revive", ws).await, 1);
    let rest = events::requeue_dead(&world.pool, Some("revive"), None)
        .await
        .unwrap();
    assert_eq!(rest as usize, total - 1);
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(probe_count(&world.pool, "revive", ws).await as usize, total);
    assert!(
        receipt_states(&world.pool, "revive", ws)
            .await
            .iter()
            .all(|(s, _)| s == "DONE")
    );

    // Done work is never requeued, and a second run writes nothing more.
    assert_eq!(
        events::requeue_dead(&world.pool, Some("revive"), None)
            .await
            .unwrap(),
        0
    );
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(probe_count(&world.pool, "revive", ws).await as usize, total);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_made_by_the_dev_directory_seed_records_team_created_once(pool: PgPool) {
    let world = &World::new(pool).await;
    penfii_core::directory::seed_dev(&world.pool).await.unwrap();
    penfii_core::directory::seed_dev(&world.pool).await.unwrap();
    let teams: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.teams WHERE name='Product'")
        .fetch_all(&world.pool)
        .await
        .unwrap();
    assert!(!teams.is_empty(), "the seed makes the Product Team");
    for team in teams {
        let events: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.domain_events WHERE target_kind='TEAM' AND target_id=$1 AND event_kind='team.created'").bind(team).fetch_one(&world.pool).await.unwrap();
        assert_eq!(events, 1, "team {team}");
        let outbox: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.outbox o JOIN penfii.domain_events e ON e.event_id=o.event_id WHERE e.target_id=$1").bind(team).fetch_one(&world.pool).await.unwrap();
        assert_eq!(outbox, 1);
    }
}

mod lease_probe {
    use penfii_core::CoreError;
    use penfii_core::events::{EventRow, ExternalConsumer, HandlerFuture};
    use sqlx::PgPool;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    /// What one call of the consumer does: tell the test it has started, wait to be released, then
    /// answer. A call with `wait = false` answers at once; `hang` never answers (a worker that died).
    #[derive(Clone)]
    pub struct Step {
        pub entered: Arc<Notify>,
        pub release: Arc<Notify>,
        pub wait: bool,
        pub hang: bool,
        pub fail: bool,
    }

    impl Step {
        pub fn new(wait: bool, fail: bool) -> Self {
            Self {
                entered: Arc::new(Notify::new()),
                release: Arc::new(Notify::new()),
                wait,
                hang: false,
                fail,
            }
        }
    }

    /// An external consumer whose n-th call follows the n-th step (the last step repeats).
    pub struct Scripted {
        pub steps: Mutex<Vec<Step>>,
        pub calls: AtomicUsize,
    }

    impl Scripted {
        pub fn new(steps: Vec<Step>) -> Self {
            Self {
                steps: Mutex::new(steps),
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl ExternalConsumer for Scripted {
        fn name(&self) -> &'static str {
            "scripted"
        }
        fn accepts(&self, kind: &str) -> bool {
            kind == "ticket.created"
        }
        fn handle<'a>(&'a self, _pool: &'a PgPool, _event: &'a EventRow) -> HandlerFuture<'a> {
            Box::pin(async move {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                let step = {
                    let steps = self.steps.lock().unwrap();
                    steps[call.min(steps.len() - 1)].clone()
                };
                step.entered.notify_one();
                if step.hang {
                    std::future::pending::<()>().await;
                }
                if step.wait {
                    step.release.notified().await;
                }
                if step.fail {
                    Err(CoreError::validation("scripted failure"))
                } else {
                    Ok(())
                }
            })
        }
    }
}

/// One Ticket in a fresh workspace, its `ticket.created` receipt for the `scripted` consumer made,
/// and a registry that backs off for no time and gives up after three claims.
async fn one_scripted_receipt(
    world: &World,
    consumer: &std::sync::Arc<lease_probe::Scripted>,
) -> (penfii_core::events::Registry, Uuid, Uuid) {
    let workspace_id = workspace(world, &format!("lease-{}", Uuid::new_v4())).await;
    let (project_id, _) = new_project(world, workspace_id, "Lease").await;
    let (status, v) = make_ticket(world, &project_id, "lease-1", json!({"title":"L"})).await;
    assert_eq!(status, StatusCode::CREATED, "{v}");
    let mut registry = fast_registry(workspace_id);
    registry.external = vec![consumer.clone()];
    penfii_core::events::fan_out(&world.pool, &registry, 100)
        .await
        .unwrap();
    let event_id: Uuid = sqlx::query_scalar(
        "SELECT r.event_id FROM penfii.consumer_receipts r JOIN penfii.domain_events e ON e.event_id = r.event_id
         WHERE r.consumer = 'scripted' AND e.workspace_id = $1",
    )
    .bind(workspace_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    (registry, workspace_id, event_id)
}

async fn receipt(pool: &PgPool, event_id: Uuid) -> (String, i32, Option<Uuid>, Option<String>) {
    sqlx::query_as(
        "SELECT state, attempts, lease_token, last_error_code FROM penfii.consumer_receipts
         WHERE event_id = $1 AND consumer = 'scripted'",
    )
    .bind(event_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn expire_lease(pool: &PgPool, event_id: Uuid) {
    sqlx::query("UPDATE penfii.consumer_receipts SET lease_until = now() - interval '1 second' WHERE event_id = $1 AND consumer = 'scripted'")
        .bind(event_id)
        .execute(pool)
        .await
        .unwrap();
}

/// A worker whose lease ran out and that reports late (a failure or a success) changes nothing: the
/// receipt stays with the worker that claimed it after that, attempts and all.
async fn late_report(pool: PgPool, late_fails: bool) {
    use lease_probe::{Scripted, Step};
    use std::sync::Arc;
    let world = &World::new(pool).await;
    let first = Step::new(true, late_fails);
    let second = Step::new(true, false);
    let (first_entered, first_release) = (first.entered.clone(), first.release.clone());
    let (second_entered, second_release) = (second.entered.clone(), second.release.clone());
    let consumer = Arc::new(Scripted::new(vec![first, second]));
    let (registry, _, event_id) = one_scripted_receipt(world, &consumer).await;

    // Worker A claims the receipt (attempt 1) and is held inside its handler.
    let a = tokio::spawn({
        let (pool, registry, consumer) = (world.pool.clone(), registry.clone(), consumer.clone());
        async move {
            penfii_core::events::run_external_consumer(&pool, &registry, &(consumer as _)).await
        }
    });
    first_entered.notified().await;
    let (state, attempts, token_a, _) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("RUNNING", 1));

    // Its lease runs out; worker B claims the receipt again (attempt 2) and is held as well.
    expire_lease(&world.pool, event_id).await;
    let b = tokio::spawn({
        let (pool, registry, consumer) = (world.pool.clone(), registry.clone(), consumer.clone());
        async move {
            penfii_core::events::run_external_consumer(&pool, &registry, &(consumer as _)).await
        }
    });
    second_entered.notified().await;
    let (state, attempts, token_b, _) = receipt(&world.pool, event_id).await;
    assert_eq!(
        (state.as_str(), attempts),
        ("RUNNING", 2),
        "a re-claim counts"
    );
    assert_ne!(token_a, token_b);

    // A reports late: nothing changes.
    first_release.notify_one();
    a.await.unwrap().unwrap();
    let (state, attempts, token, code) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("RUNNING", 2));
    assert_eq!(token, token_b, "B's lease is still B's");
    assert_eq!(code, None);

    // B finishes: the receipt is done.
    second_release.notify_one();
    b.await.unwrap().unwrap();
    let (state, attempts, token, _) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("DONE", 2));
    assert_eq!(token, None);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_late_failure_of_a_worker_that_lost_its_lease_changes_nothing(pool: PgPool) {
    late_report(pool, true).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_late_success_of_a_worker_that_lost_its_lease_changes_nothing(pool: PgPool) {
    late_report(pool, false).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_worker_that_keeps_dying_cannot_go_on_for_ever(pool: PgPool) {
    use lease_probe::{Scripted, Step};
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    let world = &World::new(pool).await;
    let mut dying = Step::new(false, false);
    dying.hang = true;
    let entered = dying.entered.clone();
    let consumer = Arc::new(Scripted::new(vec![dying]));
    let (registry, _, event_id) = one_scripted_receipt(world, &consumer).await;
    let dyn_consumer: Arc<dyn penfii_core::events::ExternalConsumer> = consumer.clone();

    // max_attempts is 3: three claims run the handler, and each time the worker dies (its run is
    // dropped once the handler has been entered, so the claim is committed, and while it hangs) and its
    // lease runs out.
    for claim in 1..=3 {
        let run = penfii_core::events::run_external_consumer(&world.pool, &registry, &dyn_consumer);
        let died = tokio::time::timeout(
            // A hang guard only: the order comes from the handler saying it was entered.
            std::time::Duration::from_secs(60),
            async {
                tokio::select! {
                    biased;
                    () = entered.notified() => true,
                    _ = run => false,
                }
            },
        )
        .await
        .expect("the handler is entered");
        assert!(died, "the handler never answers, so the run cannot end");
        let (state, attempts, _, _) = receipt(&world.pool, event_id).await;
        assert_eq!((state.as_str(), attempts), ("RUNNING", claim));
        expire_lease(&world.pool, event_id).await;
    }
    // The fourth claim does not run the handler: the receipt has used its attempts up.
    let handled = penfii_core::events::run_external_consumer(&world.pool, &registry, &dyn_consumer)
        .await
        .unwrap();
    assert_eq!(handled, 0);
    assert_eq!(consumer.calls.load(Ordering::SeqCst), 3);
    let (state, attempts, token, code) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("DEAD", 3));
    assert_eq!(token, None);
    assert_eq!(code.as_deref(), Some("lease_expired"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failing_external_consumer_is_claimed_once_per_attempt_and_ends_dead(pool: PgPool) {
    use lease_probe::{Scripted, Step};
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    let world = &World::new(pool).await;
    let consumer = Arc::new(Scripted::new(vec![Step::new(false, true)]));
    let (registry, _, event_id) = one_scripted_receipt(world, &consumer).await;
    let dyn_consumer: Arc<dyn penfii_core::events::ExternalConsumer> = consumer.clone();

    // First failure: the attempt was counted by the claim, the failure adds nothing.
    penfii_core::events::run_external_consumer(&world.pool, &registry, &dyn_consumer)
        .await
        .unwrap();
    let (state, attempts, token, code) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("PENDING", 1));
    assert_eq!((token, code.as_deref()), (None, Some("validation")));

    // Backoff is 0 in this registry: it is claimed again until max_attempts (3), then it is DEAD.
    for _ in 0..4 {
        penfii_core::events::run_external_consumer(&world.pool, &registry, &dyn_consumer)
            .await
            .unwrap();
    }
    let (state, attempts, _, _) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("DEAD", 3));
    assert_eq!(
        consumer.calls.load(Ordering::SeqCst),
        3,
        "no run past max_attempts"
    );

    // An operator's retry starts the count again.
    let retried =
        penfii_core::events::requeue_dead(&world.pool, Some("scripted"), Some(event_id)).await;
    assert!(retried.is_ok(), "{retried:?}");
    let (state, attempts, _, _) = receipt(&world.pool, event_id).await;
    assert_eq!((state.as_str(), attempts), ("PENDING", 0));
}
