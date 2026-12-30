//! PFI-287: requests that come together write a session's, a token's and a grant's "last used" once.

use std::future::Future;

use serde_json::json;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

use crate::mcp_oauth::{modern_call, setup_with, token_for};

const GATE: i64 = 71_002;
const AT_ONCE: usize = 20;

/// Counts every row the column is written in. A write waits at the gate while it is closed, holding its row lock.
async fn count_writes(pool: &PgPool, table: &str, column: &str) {
    sqlx::raw_sql(&format!(
        "CREATE TABLE IF NOT EXISTS public.qa_writes (of_table text NOT NULL);
         CREATE OR REPLACE FUNCTION public.qa_hold() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock_shared({GATE}); RETURN NEW; END $$;
         CREATE OR REPLACE FUNCTION public.qa_note() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO public.qa_writes VALUES (TG_TABLE_NAME); RETURN NULL; END $$;
         CREATE TRIGGER qa_hold BEFORE UPDATE OF {column} ON penfii.{table}
             FOR EACH ROW EXECUTE FUNCTION public.qa_hold();
         CREATE TRIGGER qa_note AFTER UPDATE OF {column} ON penfii.{table}
             FOR EACH ROW EXECUTE FUNCTION public.qa_note();"
    ))
    .execute(pool)
    .await
    .unwrap();
}

async fn written(pool: &PgPool, table: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM public.qa_writes WHERE of_table = $1")
        .bind(table)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Runs the requests with the gate closed until each of them has either ended or is waiting for a lock, so all of
/// them have read "last used" as old before any write of it commits.
async fn together<F: Future<Output = ()> + Send + 'static>(pool: &PgPool, request: impl Fn() -> F) {
    let mut held = pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
    let requests: Vec<_> = (0..AT_ONCE).map(|_| tokio::spawn(request())).collect();
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        let ended = requests.iter().filter(|r| r.is_finished()).count();
        if ended + waiting as usize >= AT_ONCE {
            break;
        }
        tokio::task::yield_now().await;
    }
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
    for request in requests {
        request.await.unwrap();
    }
}

/// A router whose pool holds a connection for every request and for the test's own.
async fn wide(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(AT_ONCE as u32 + 4)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_session_seen_long_ago_is_written_once_by_requests_at_the_same_time(pool: PgPool) {
    let env = setup_with(wide(&pool).await, |_| {}).await;
    count_writes(&env.pool, "sessions", "last_seen_at").await;
    let request = || {
        let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
        async move {
            let reply = crate::mcp_oauth::api(&app, "GET", "/v1/me", Some(&cookie), None).await;
            assert_eq!(reply.status, 200, "{:?}", reply.body);
        }
    };
    let age = |interval: &'static str| {
        let pool = env.pool.clone();
        async move {
            sqlx::query(&format!(
                "UPDATE penfii.sessions SET last_seen_at = {interval}"
            ))
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    // Ageing the rows is itself a write of the column.
    let forget = || async {
        sqlx::query("DELETE FROM public.qa_writes")
            .execute(&env.pool)
            .await
            .unwrap();
    };

    age("now() - interval '30 seconds'").await;
    forget().await;
    request().await;
    assert_eq!(written(&env.pool, "sessions").await, 0, "seen just now");

    for old in ["now() - interval '61 seconds'", "NULL"] {
        age(old).await;
        forget().await;
        together(&env.pool, request).await;
        let sessions: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.sessions WHERE user_id = $1 AND last_seen_at > now() - interval '30 seconds'",
        )
        .bind(env.owner_id)
        .fetch_one(&env.pool)
        .await
        .unwrap();
        assert_eq!(sessions, 1, "the session of the requests");
        assert_eq!(written(&env.pool, "sessions").await, 1, "{old}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_token_and_its_grant_are_written_once_by_calls_at_the_same_time(pool: PgPool) {
    let env = setup_with(wide(&pool).await, |_| {}).await;
    let token = token_for(&env, &env.owner_cookie, "workspace:read").await;
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET last_used_at = now() - interval '5 minutes';
         ",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE penfii.oauth_grants SET last_used_at = NULL")
        .execute(&env.pool)
        .await
        .unwrap();
    count_writes(&env.pool, "oauth_tokens", "last_used_at").await;
    count_writes(&env.pool, "oauth_grants", "last_used_at").await;
    together(&env.pool, || {
        let (app, token) = (env.app.clone(), token.clone());
        async move {
            let reply = modern_call(&app, &token, "workspace_list", json!({})).await;
            assert_eq!(reply.body["result"]["isError"], false, "{:?}", reply.body);
        }
    })
    .await;
    assert_eq!(written(&env.pool, "oauth_tokens").await, 1);
    assert_eq!(written(&env.pool, "oauth_grants").await, 1);
}

/// Waits until a statement of this database waits for a lock.
async fn somebody_waits(pool: &PgPool) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
}

/// A touch that was on its way when the session was revoked extends nothing, also in a router started afterwards.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revocation_that_meets_a_touch_wins(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    sqlx::query(
        "UPDATE penfii.sessions SET last_seen_at = now() - interval '5 minutes',
                absolute_expires_at = now() + interval '30 days', idle_seconds = 604800",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    let ends = || async {
        sqlx::query_as::<_, (String, String)>(
            "SELECT expires_at::text, last_seen_at::text FROM penfii.sessions WHERE user_id = $1",
        )
        .bind(env.owner_id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
    };
    let before = ends().await;
    let mut revocation = env.pool.begin().await.unwrap();
    sqlx::query("UPDATE penfii.sessions SET revoked_at = now() WHERE user_id = $1")
        .bind(env.owner_id)
        .execute(&mut *revocation)
        .await
        .unwrap();
    let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
    let request = tokio::spawn(async move {
        crate::mcp_oauth::api(&app, "GET", "/v1/me", Some(&cookie), None).await
    });
    somebody_waits(&env.pool).await;
    revocation.commit().await.unwrap();
    request.await.unwrap();
    assert_eq!(ends().await, before, "nothing was extended");
    let restarted = penfii_http_api::router(env.pool.clone(), crate::common::limits(), false, None);
    let reply = crate::mcp_oauth::api(&restarted, "GET", "/v1/me", Some(&env.owner_cookie), None);
    assert_eq!(reply.await.status, 401);
}

/// A revocation holds the grant and the token: the call that meets it neither waits for it nor deadlocks with it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_touch_does_not_wait_for_a_revocation(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    let token = token_for(&env, &env.owner_cookie, "workspace:read").await;
    sqlx::query("UPDATE penfii.oauth_tokens SET last_used_at = NULL")
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.oauth_grants SET last_used_at = NULL")
        .execute(&env.pool)
        .await
        .unwrap();
    let mut revocation = env.pool.begin().await.unwrap();
    for statement in [
        "UPDATE penfii.oauth_grants SET revoked_at = now()",
        "UPDATE penfii.oauth_tokens SET revoked_at = now()",
    ] {
        sqlx::query(statement)
            .execute(&mut *revocation)
            .await
            .unwrap();
    }
    // Not yet committed, so the call still stands; it returns while the revocation holds both rows.
    let reply = modern_call(&env.app, &token, "workspace_list", json!({})).await;
    assert_eq!(reply.body["result"]["isError"], false, "{:?}", reply.body);
    revocation.commit().await.unwrap();
    let written: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.oauth_tokens WHERE last_used_at IS NOT NULL",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(written, 0, "the rows that were held were skipped");
    let reply = modern_call(&env.app, &token, "workspace_list", json!({})).await;
    assert_eq!(reply.status, 401, "{:?}", reply.body);
}
