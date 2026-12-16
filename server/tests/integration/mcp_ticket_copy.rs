//! MCP: ticket_copy, the watcher tools and requesterId on create/update (6th round, PFI-056/084).

use serde_json::json;
use sqlx::PgPool;

use crate::mcp_oauth::{rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str =
    "workspace:read member:read ticket:read ticket:write project:read project:write";

async fn project(env: &crate::mcp_oauth::Env, name: &str) -> String {
    rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn copy_and_watcher_tools_behave_like_the_web_routes(pool: PgPool) {
    let env = setup(pool).await;
    let a = project(&env, "Source").await;
    let b = project(&env, "Target").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let me: uuid::Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind(crate::common::OWNER_EMAIL)
        .fetch_one(&env.pool)
        .await
        .unwrap();

    let source = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": a, "title": "Copy me", "priority": "HIGH", "requesterId": me}),
    )
    .await;
    assert_eq!(source["requesterId"], me.to_string());

    let copied = mcp_ok(
        &env,
        &owner,
        "ticket_copy",
        json!({"ticketId": source["id"], "targetProjectId": b, "idempotencyKey": "copy-1"}),
    )
    .await;
    assert_eq!(copied["ticket"]["projectId"], b);
    assert_eq!(copied["ticket"]["priority"], "HIGH");
    assert_eq!(copied["source"]["id"], source["id"]);
    // The same key is the same copy.
    let again = mcp_ok(
        &env,
        &owner,
        "ticket_copy",
        json!({"ticketId": source["id"], "targetProjectId": b, "idempotencyKey": "copy-1"}),
    )
    .await;
    assert_eq!(again["ticket"]["id"], copied["ticket"]["id"]);
    // The copy can end in a chosen state of the target workflow (M27), like the web route.
    let doing: uuid::Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1::text::uuid AND category='IN_PROGRESS' AND retired_at IS NULL LIMIT 1",
    )
    .bind(&b)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let placed = mcp_ok(
        &env,
        &owner,
        "ticket_copy",
        json!({"ticketId": source["id"], "targetProjectId": b, "statusId": doing, "idempotencyKey": "copy-2"}),
    )
    .await;
    assert_eq!(placed["ticket"]["statusId"], doing.to_string());

    let id = copied["ticket"]["id"].clone();
    let listed = mcp_ok(
        &env,
        &owner,
        "ticket_watchers_list",
        json!({"ticketId": id}),
    )
    .await;
    assert_eq!(listed["canManage"], true);
    let added = mcp_ok(
        &env,
        &owner,
        "ticket_watcher_add",
        json!({"ticketId": id, "userId": me}),
    )
    .await;
    assert!(
        added["watchers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["userId"] == me.to_string())
    );
    let removed = mcp_ok(
        &env,
        &owner,
        "ticket_watcher_remove",
        json!({"ticketId": id, "userId": me}),
    )
    .await;
    assert!(
        !removed["watchers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["userId"] == me.to_string())
    );

    let code = mcp_err(
        &env,
        &owner,
        "ticket_watcher_add",
        json!({"ticketId": id, "userId": uuid::Uuid::new_v4()}),
    )
    .await;
    assert_eq!(code, "watcher_not_addable");
}
