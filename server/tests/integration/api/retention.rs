//! PFI-217: the records that only serve processing are removed by age, and nothing else.

use axum::http::StatusCode;
use penfii_core::automation::{history, runner};
use penfii_core::retention::{self, Settings};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::{World, get_as, make_ticket, new_project, workspace};

/// An event with its outbox row (`dispatched` days ago, or not yet) and one receipt per `(state, days ago)`.
async fn event(
    pool: &PgPool,
    workspace: Uuid,
    dispatched: Option<i32>,
    receipts: &[(&str, i32)],
) -> Uuid {
    let id = Uuid::new_v4();
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,command_id)
         VALUES ($1,$2,'TICKET',$1,'probe.kept','SYSTEM',$1) RETURNING seq",
    )
    .bind(id)
    .bind(workspace)
    .fetch_one(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.outbox(event_id,dispatched_at) VALUES ($1, now() - make_interval(days => $2))",
    )
    .bind(id)
    .bind(dispatched)
    .execute(pool)
    .await
    .unwrap();
    for (n, (state, days)) in receipts.iter().enumerate() {
        sqlx::query(
            "INSERT INTO penfii.consumer_receipts(event_id,consumer,state,seq,updated_at)
             VALUES ($1,$2,$3,$4, now() - make_interval(days => $5))",
        )
        .bind(id)
        .bind(format!("probe{n}"))
        .bind(state)
        .bind(seq)
        .bind(days)
        .execute(pool)
        .await
        .unwrap();
    }
    id
}

/// (receipts, outbox rows, events) of one event.
async fn left(pool: &PgPool, id: Uuid) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM penfii.consumer_receipts WHERE event_id=$1),
                (SELECT count(*) FROM penfii.outbox WHERE event_id=$1),
                (SELECT count(*) FROM penfii.domain_events WHERE event_id=$1)",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_the_records_of_events_delivered_long_ago_are_removed(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "retention").await;
    let pool = &world.pool;
    let delivered = event(pool, ws, Some(31), &[("DONE", 31), ("DONE", 40)]).await;
    let pending = event(pool, ws, Some(90), &[("DONE", 90), ("PENDING", 90)]).await;
    let running = event(pool, ws, Some(90), &[("DONE", 90), ("RUNNING", 90)]).await;
    let dead = event(pool, ws, Some(90), &[("DONE", 90), ("DEAD", 90)]).await;
    let recent = event(pool, ws, Some(29), &[("DONE", 29)]).await;
    let one_recent = event(pool, ws, Some(90), &[("DONE", 90), ("DONE", 2)]).await;
    let undispatched = event(pool, ws, None, &[]).await;
    let nobody_wanted = event(pool, ws, Some(31), &[]).await;

    retention::purge(pool, Settings::default()).await.unwrap();

    assert_eq!(left(pool, delivered).await, (0, 0, 1));
    assert_eq!(left(pool, pending).await, (2, 1, 1));
    assert_eq!(left(pool, running).await, (2, 1, 1));
    assert_eq!(left(pool, dead).await, (2, 1, 1));
    assert_eq!(left(pool, recent).await, (1, 1, 1));
    // Its newest receipt is young, so every receipt stays; the outbox row was dispatched long ago and nothing is open.
    assert_eq!(left(pool, one_recent).await, (2, 0, 1));
    assert_eq!(left(pool, undispatched).await, (0, 1, 1));
    assert_eq!(left(pool, nobody_wanted).await, (0, 0, 1));
}

/// No statement removes more than the batch, and what one pass leaves goes on the next.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_pass_removes_in_statements_of_at_most_one_batch(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "batches").await;
    let pool = &world.pool;
    sqlx::query("DELETE FROM penfii.commands")
        .execute(pool)
        .await
        .unwrap();
    for _ in 0..25 {
        event(pool, ws, Some(31), &[("DONE", 31)]).await;
    }
    let settings = Settings {
        batch: 2,
        ..Settings::default()
    };
    // 20 batches of 2 per table and pass: the 25 receipts and outbox rows fit in one.
    let first = retention::purge(pool, settings).await.unwrap();
    assert!(first.receipts >= 25 && first.outbox >= 25, "{first:?}");
    assert!(first.statements.iter().all(|rows| *rows <= 2), "{first:?}");
    assert!(first.statements.len() >= 26, "{first:?}");
    let one = Settings {
        batch: 1,
        ..Settings::default()
    };
    for _ in 0..25 {
        event(pool, ws, Some(31), &[("DONE", 31)]).await;
    }
    let capped = retention::purge(pool, one).await.unwrap();
    assert_eq!((capped.receipts, capped.outbox), (20, 20), "{capped:?}");
    let rest = retention::purge(pool, one).await.unwrap();
    assert_eq!((rest.receipts, rest.outbox), (5, 5), "{rest:?}");
}

async fn age_commands(pool: &PgPool, days: i32) {
    sqlx::query("UPDATE penfii.commands SET created_at = now() - make_interval(days => $1)")
        .bind(days)
        .execute(pool)
        .await
        .unwrap();
}

/// A key is replayed for 7 days; afterwards the same key is a new request.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_expired_idempotency_key_is_a_new_request(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Keys").await;
    let body = json!({"title": "Once"});
    let (_, first) = make_ticket(world, &project, "the-key", body.clone()).await;

    age_commands(&world.pool, 6).await;
    retention::purge(&world.pool, Settings::default())
        .await
        .unwrap();
    let (status, again) = make_ticket(world, &project, "the-key", body.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(again["id"], first["id"]);

    age_commands(&world.pool, 8).await;
    retention::purge(&world.pool, Settings::default())
        .await
        .unwrap();
    let (status, new) = make_ticket(world, &project, "the-key", body).await;
    assert_eq!(status, StatusCode::CREATED, "{new}");
    assert_ne!(new["id"], first["id"]);
}

/// The record of an Automation step stays while its run does: a step run again is not applied again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_record_of_an_automation_step_is_kept_as_long_as_its_run(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Auto").await;
    let rule = super::automation_engine::active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "once"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (status, ticket) = make_ticket(world, &project, "auto", json!({"title": "T"})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    super::automation_engine::settle(world).await;
    let run: Uuid = sqlx::query_scalar("SELECT id FROM penfii.automation_runs WHERE rule_id=$1")
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let records = |key: String| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.commands WHERE idempotency_key=$1",
            )
            .bind(key)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(records(format!("auto:{run}:1")).await, 1);

    age_commands(&world.pool, 400).await;
    retention::purge(&world.pool, Settings::default())
        .await
        .unwrap();
    assert_eq!(records(format!("auto:{run}:1")).await, 1);
    assert_eq!(records("auto".into()).await, 0, "other keys go");

    // The step's command committed but the step was recorded as failed: a retry runs it again.
    for sql in [
        "UPDATE penfii.automation_run_steps SET state='FAILED' WHERE run_id=$1",
        "UPDATE penfii.automation_runs SET state='FAILED' WHERE id=$1",
    ] {
        sqlx::query(sql)
            .bind(run)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    history::retry_run(&world.pool, world.owner_id, run)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let comments: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(comments, 1);
    let step: String =
        sqlx::query_scalar("SELECT state FROM penfii.automation_run_steps WHERE run_id=$1")
            .bind(run)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(step, "SUCCEEDED", "the retry ran the step");

    // Once the run is gone, so may its records.
    sqlx::query("DELETE FROM penfii.automation_run_steps WHERE run_id=$1")
        .bind(run)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.automation_runs WHERE id=$1")
        .bind(run)
        .execute(&world.pool)
        .await
        .unwrap();
    age_commands(&world.pool, 400).await;
    retention::purge(&world.pool, Settings::default())
        .await
        .unwrap();
    assert_eq!(records(format!("auto:{run}:1")).await, 0);
}

async fn session(pool: &PgPool, user: Uuid, expires: i32, revoked: Option<i32>) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO penfii.sessions(id,user_id,token_hash,expires_at,revoked_at)
         VALUES (gen_random_uuid(), $1, decode(replace(gen_random_uuid()::text,'-',''),'hex'),
                 now() + make_interval(days => $2), now() - make_interval(days => $3))
         RETURNING id",
    )
    .bind(user)
    .bind(expires)
    .bind(revoked)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Sessions that ran out or were revoked a month ago go, with the sign-in attempts that name them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn old_sessions_go_with_their_sign_in_attempts(pool: PgPool) {
    let world = &World::new(pool).await;
    let pool = &world.pool;
    let user = world.owner_id;
    let expired = session(pool, user, -31, None).await;
    let revoked = session(pool, user, 5, Some(31)).await;
    let just_expired = session(pool, user, -29, None).await;
    let live = session(pool, user, 5, None).await;
    let provider: Uuid = sqlx::query_scalar(
        "INSERT INTO penfii.auth_providers(id,provider_kind,issuer,client_id)
         VALUES (gen_random_uuid(),'OIDC','https://issuer.test','client') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    for (n, id) in [expired, revoked, live].into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO penfii.auth_attempts(id,state_hash,provider_id,intent,pkce_verifier,nonce,user_id,session_id,expires_at)
             VALUES (gen_random_uuid(),$1,$2,'reauth','v','n',$3,$4,now() - interval '60 days')",
        )
        .bind(vec![n as u8; 32])
        .bind(provider)
        .bind(user)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    }

    let report = retention::purge(pool, Settings::default()).await.unwrap();
    assert_eq!(
        (report.sessions, report.sign_in_attempts),
        (2, 2),
        "{report:?}"
    );
    for (id, kept) in [
        (expired, false),
        (revoked, false),
        (just_expired, true),
        (live, true),
    ] {
        let found: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.sessions WHERE id=$1)")
                .bind(id)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(found, kept);
    }
    // The person who is signed in still is.
    let (status, me) = get_as(world, &world.owner_cookie, "/v1/me").await;
    assert_eq!(status, StatusCode::OK, "{me}");
}
