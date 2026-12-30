//! PFI-230: the requests of one person take turns, and keep theirs while they are worked on. A locked table holds a
//! request inside its handler, so the test decides the order.

use std::sync::Arc;

use axum::http::StatusCode;
use penfii_core::fairness::{Surface, UserGates};
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::mcp_oauth::{Env, api, mcp, modern_call, modern_meta, setup_with, token_for};

const SCOPES: &str = "workspace:read ticket:read";

/// An environment in which a person has one turn.
async fn one_turn(pool: PgPool) -> (Env, Arc<UserGates>) {
    let gates = Arc::new(UserGates::new(1));
    let env = setup_with(pool, |config| config.turns = gates.clone()).await;
    (env, gates)
}

async fn lock(pool: &PgPool, table: &str) -> Transaction<'static, Postgres> {
    let mut held = pool.begin().await.unwrap();
    sqlx::query(&format!("LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE"))
        .execute(&mut *held)
        .await
        .unwrap();
    held
}

/// Until the request's handler stands at the lock of `table`.
async fn inside<T>(pool: &PgPool, table: &str, request: &tokio::task::JoinHandle<T>) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks WHERE NOT granted AND relation = $1::text::regclass",
        )
        .bind(table)
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            return;
        }
        assert!(!request.is_finished(), "answered without reading {table}");
        tokio::task::yield_now().await;
    }
}

/// Until the request waits for its person's turn.
async fn queued<T>(gates: &UserGates, user: Uuid, request: &tokio::task::JoinHandle<T>) {
    while gates.waiting(user) == 0 {
        assert!(!request.is_finished(), "answered without waiting");
        tokio::task::yield_now().await;
    }
}

fn get(env: &Env, path: &'static str) -> tokio::task::JoinHandle<StatusCode> {
    let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
    tokio::spawn(async move { api(&app, "GET", path, Some(&cookie), None).await.status })
}

/// `held` is inside its handler: the person's next request waits, another person's does not.
async fn keeps_the_turn(
    env: &Env,
    gates: &UserGates,
    lock: Transaction<'static, Postgres>,
    held: tokio::task::JoinHandle<StatusCode>,
) {
    let next = get(env, "/v1/me");
    queued(gates, env.owner_id, &next).await;
    let other = api(&env.app, "GET", "/v1/me", Some(&env.outsider_cookie), None).await;
    assert_eq!(other.status, StatusCode::OK);
    lock.rollback().await.unwrap();
    assert_eq!(held.await.unwrap(), StatusCode::OK);
    assert_eq!(next.await.unwrap(), StatusCode::OK);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rest_request_keeps_its_turn_while_it_is_worked_on(pool: PgPool) {
    let (env, gates) = one_turn(pool.clone()).await;
    let held_table = lock(&pool, "penfii.workspaces").await;
    let held = get(&env, "/v1/workspaces");
    inside(&pool, "penfii.workspaces", &held).await;
    keeps_the_turn(&env, &gates, held_table, held).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_request_that_is_dropped_gives_its_turn_back(pool: PgPool) {
    let (env, _gates) = one_turn(pool.clone()).await;
    let _held_table = lock(&pool, "penfii.workspaces").await;
    let held = get(&env, "/v1/workspaces");
    inside(&pool, "penfii.workspaces", &held).await;
    held.abort();
    assert!(held.await.unwrap_err().is_cancelled());
    assert_eq!(get(&env, "/v1/me").await.unwrap(), StatusCode::OK);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_mcp_tool_call_keeps_its_persons_turn(pool: PgPool) {
    let (env, gates) = one_turn(pool.clone()).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let held_table = lock(&pool, "penfii.workspaces").await;
    let app = env.app.clone();
    let held = tokio::spawn(async move {
        modern_call(&app, &token, "workspace_list", json!({}))
            .await
            .status
    });
    inside(&pool, "penfii.workspaces", &held).await;
    keeps_the_turn(&env, &gates, held_table, held).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_mcp_resource_read_keeps_its_persons_turn(pool: PgPool) {
    let (env, gates) = one_turn(pool.clone()).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let held_table = lock(&pool, "penfii.tickets").await;
    let app = env.app.clone();
    let held = tokio::spawn(async move {
        let uri = format!("penfii://tickets/{}", Uuid::new_v4());
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": "resources/read",
                          "params": {"uri": uri, "_meta": modern_meta()}});
        let headers = [
            ("mcp-protocol-version", "2026-07-28"),
            ("mcp-method", "resources/read"),
            ("mcp-name", uri.as_str()),
        ];
        mcp(&app, Some(&token), &headers, body).await.status
    });
    inside(&pool, "penfii.tickets", &held).await;
    keeps_the_turn(&env, &gates, held_table, held).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_bytes_of_files_and_photos_take_no_turn(pool: PgPool) {
    let (env, gates) = one_turn(pool).await;
    let _held = gates.enter(env.owner_id, Surface::Web).await.unwrap();
    let id = Uuid::new_v4();
    for (method, path) in [
        ("GET", format!("/v1/files/{id}/content")),
        ("PUT", format!("/v1/files/{id}/content")),
        ("GET", format!("/v1/attachments/{id}/content")),
        ("GET", format!("/v1/users/{}/avatar", env.owner_id)),
        ("PUT", "/v1/me/avatar".to_string()),
    ] {
        let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
        let request =
            tokio::spawn(async move { api(&app, method, &path, Some(&cookie), None).await.status });
        while !request.is_finished() {
            assert_eq!(gates.waiting(env.owner_id), 0, "{method} waits for a turn");
            tokio::task::yield_now().await;
        }
        assert_ne!(request.await.unwrap(), StatusCode::TOO_MANY_REQUESTS);
    }
    // An ordinary read waits, and so does a change of the photo that carries no bytes.
    for (method, path) in [("GET", "/v1/me"), ("DELETE", "/v1/me/avatar")] {
        let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
        let request =
            tokio::spawn(async move { api(&app, method, path, Some(&cookie), None).await.status });
        queued(&gates, env.owner_id, &request).await;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
    }
}
