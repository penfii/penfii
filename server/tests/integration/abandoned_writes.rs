//! PFI-294: a write whose client goes away is saved and told about. The test holds the commit itself (a deferred trigger
//! waits for a lock the test has), so the request is dropped exactly while it waits for the answer to its COMMIT.

use std::sync::Arc;

use axum::http::StatusCode;
use penfii_core::ChangeNotice;
use penfii_core::fairness::UserGates;
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction};
use tokio::sync::broadcast::Receiver;
use tokio::task::JoinHandle;

use crate::mcp_oauth::{Env, api, modern_call, rest, setup_with, token_for};
use crate::mcp_support::set_policy;

const LOCK: i64 = 294;

/// Commits that wrote to `table` wait until the returned transaction ends.
pub(crate) async fn hold_commits(pool: &PgPool, table: &str) -> Transaction<'static, Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE OR REPLACE FUNCTION penfii.test_hold_commit() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN PERFORM pg_advisory_xact_lock_shared({LOCK}); RETURN NULL; END $$;
         CREATE CONSTRAINT TRIGGER test_hold_commit AFTER INSERT OR UPDATE ON penfii.{table}
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION penfii.test_hold_commit()"
    ))
    .execute(pool)
    .await
    .unwrap();
    let mut held = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(LOCK)
        .execute(&mut *held)
        .await
        .unwrap();
    held
}

/// Until the request stands in its COMMIT, then its client goes away.
async fn drop_in_commit<T>(pool: &PgPool, request: JoinHandle<T>) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event = 'advisory' AND query = 'COMMIT'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            break;
        }
        assert!(!request.is_finished(), "answered before its commit");
        tokio::task::yield_now().await;
    }
    request.abort();
    assert!(request.await.is_err_and(|error| error.is_cancelled()));
}

/// The first notice `wanted` takes. The limit is only there for a test that would otherwise hang.
async fn told(changes: &mut Receiver<ChangeNotice>, wanted: impl Fn(&ChangeNotice) -> bool) {
    let found = async { while !wanted(&changes.recv().await.expect("the broadcast is open")) {} };
    tokio::time::timeout(std::time::Duration::from_secs(30), found)
        .await
        .expect("the write was told about");
}

async fn project_and_ticket(env: &Env) -> (String, String) {
    let project = api(
        &env.app,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        Some(&env.owner_cookie),
        Some(json!({"name": "Held", "teamIds": []})),
    )
    .await;
    assert_eq!(project.status, StatusCode::CREATED, "{:?}", project.body);
    let project = project.body["id"].as_str().unwrap().to_owned();
    let ticket = rest(
        env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        &env.owner_cookie,
        Some("held-ticket"),
        Some(json!({"title": "Before", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    assert_eq!(ticket.status, StatusCode::CREATED, "{:?}", ticket.body);
    (project, ticket.body["id"].as_str().unwrap().to_owned())
}

async fn title(env: &Env, ticket: &str) -> String {
    sqlx::query_scalar("SELECT title FROM penfii.tickets WHERE id = $1::uuid")
        .bind(ticket)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

fn about(ticket: &str) -> impl Fn(&ChangeNotice) -> bool {
    let ticket: uuid::Uuid = ticket.parse().unwrap();
    move |notice| matches!(notice, ChangeNotice::Ticket { ticket_id, .. } if *ticket_id == ticket)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_dropped_rest_write_is_saved_told_and_keeps_its_turn(pool: PgPool) {
    let gates = Arc::new(UserGates::new(1));
    let env = setup_with(pool.clone(), |config| config.turns = gates.clone()).await;
    let (_, ticket) = project_and_ticket(&env).await;
    let mut changes = env.changes.subscribe();
    let held = hold_commits(&pool, "project_ticket_changes").await;
    let (app, cookie, path) = (
        env.app.clone(),
        env.owner_cookie.clone(),
        format!("/v1/tickets/{ticket}"),
    );
    let write = tokio::spawn(async move {
        let request = crate::common::request(
            "PATCH",
            &path,
            Some(&cookie),
            Some("held-write"),
            Some(json!({"expectedRevision": 1, "title": "After"})),
        );
        crate::common::send(&app, request).await.status
    });
    drop_in_commit(&pool, write).await;

    // The write still has the person's only turn: their next request waits for it.
    let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
    let next =
        tokio::spawn(async move { api(&app, "GET", "/v1/me", Some(&cookie), None).await.status });
    while gates.waiting(env.owner_id) == 0 {
        assert!(!next.is_finished(), "the turn was given back too early");
        tokio::task::yield_now().await;
    }
    held.rollback().await.unwrap();
    told(&mut changes, about(&ticket)).await;
    assert_eq!(title(&env, &ticket).await, "After");
    assert_eq!(next.await.unwrap(), StatusCode::OK);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_dropped_message_is_saved_and_told(pool: PgPool) {
    let env = setup_with(pool.clone(), |_| {}).await;
    let channel = api(
        &env.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", env.workspace_id),
        Some(&env.owner_cookie),
        Some(json!({"name": "held", "visibility": "PUBLIC"})),
    )
    .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{:?}", channel.body);
    let channel = channel.body["id"].as_str().unwrap().to_owned();
    let mut changes = env.changes.subscribe();
    let held = hold_commits(&pool, "conversation_changes").await;
    let (app, cookie, path) = (
        env.app.clone(),
        env.owner_cookie.clone(),
        format!("/v1/conversations/{channel}/messages"),
    );
    let write = tokio::spawn(async move {
        let body = json!({"bodyMd": "Said", "threadRootId": null, "replyToId": null});
        let request = crate::common::request(
            "POST",
            &path,
            Some(&cookie),
            Some("held-message"),
            Some(body),
        );
        crate::common::send(&app, request).await.status
    });
    drop_in_commit(&pool, write).await;
    held.rollback().await.unwrap();
    let conversation: uuid::Uuid = channel.parse().unwrap();
    told(&mut changes, |notice| {
        matches!(notice, ChangeNotice::Conversation { conversation_id, .. } if *conversation_id == conversation)
    })
    .await;
    let saved: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.messages WHERE conversation_id = $1")
            .bind(conversation)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(saved, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_dropped_mcp_write_is_saved_told_and_logged(pool: PgPool) {
    let env = setup_with(pool.clone(), |_| {}).await;
    let (_, ticket) = project_and_ticket(&env).await;
    set_policy(&env, true, false, false).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read ticket:read ticket:write",
    )
    .await;
    let mut changes = env.changes.subscribe();
    let held = hold_commits(&pool, "project_ticket_changes").await;
    let (app, id) = (env.app.clone(), ticket.clone());
    let write = tokio::spawn(async move {
        let arguments = json!({"ticketId": id, "expectedRevision": 1, "title": "After"});
        modern_call(&app, &token, "ticket_update", arguments)
            .await
            .status
    });
    drop_in_commit(&pool, write).await;
    held.rollback().await.unwrap();
    told(&mut changes, about(&ticket)).await;
    assert_eq!(title(&env, &ticket).await, "After");
    // The rest of the call runs as well: its row in the call log comes last.
    loop {
        let logged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.mcp_call_log WHERE tool = 'ticket_update' AND outcome = 'ok'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        if logged == 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
}
