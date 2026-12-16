//! MCP: the Mirror tools behave like the web routes (6th round, PFI-058).

use serde_json::json;
use sqlx::PgPool;

use crate::mcp_oauth::{rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str =
    "workspace:read member:read ticket:read ticket:write project:read project:write";

async fn project(env: &crate::mcp_oauth::Env, name: &str) -> (String, String) {
    let id = rest(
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
        .to_string();
    let flow = rest(
        env,
        "GET",
        &format!("/v1/projects/{id}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let states = flow.body["states"].as_array().unwrap();
    let initial = states.iter().find(|s| s["isInitial"] == true).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    (id, initial)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mirror_tools_add_place_list_and_remove(pool: PgPool) {
    let env = setup(pool).await;
    let (a, _) = project(&env, "Source").await;
    let (b, b_initial) = project(&env, "Target").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let source = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": a, "title": "Mirror me"}),
    )
    .await;
    let other = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": a, "title": "Second"}),
    )
    .await;
    let args = json!({"ticketId": source["id"], "projectId": b, "statusId": b_initial, "idempotencyKey": "m-1"});
    let added = mcp_ok(&env, &owner, "ticket_mirror_add", args.clone()).await;
    assert_eq!(added["project"]["id"], b);
    // The same key is the same placement, not a second one.
    let again = mcp_ok(&env, &owner, "ticket_mirror_add", args).await;
    assert_eq!(again["id"], added["id"]);
    let error = mcp_err(
        &env,
        &owner,
        "ticket_mirror_add",
        json!({"ticketId": source["id"], "projectId": b, "statusId": b_initial, "idempotencyKey": "m-2"}),
    )
    .await;
    assert!(error.to_string().contains("mirror_exists"), "{error}");
    let second = mcp_ok(
        &env,
        &owner,
        "ticket_mirror_add",
        json!({"ticketId": other["id"], "projectId": b, "statusId": b_initial, "idempotencyKey": "m-3"}),
    )
    .await;
    let placed = mcp_ok(
        &env,
        &owner,
        "ticket_mirror_place",
        json!({"ticketId": other["id"], "mirrorId": second["id"], "position": "first", "idempotencyKey": "m-4"}),
    )
    .await;
    assert_eq!(placed["version"], 2);
    let listed = mcp_ok(
        &env,
        &owner,
        "ticket_mirrors_list",
        json!({"ticketId": source["id"]}),
    )
    .await;
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    mcp_ok(
        &env,
        &owner,
        "ticket_mirror_remove",
        json!({"ticketId": source["id"], "mirrorId": added["id"], "idempotencyKey": "m-5"}),
    )
    .await;
    let listed = mcp_ok(
        &env,
        &owner,
        "ticket_mirrors_list",
        json!({"ticketId": source["id"]}),
    )
    .await;
    assert!(listed["items"].as_array().unwrap().is_empty());
    // The Ticket itself is untouched.
    let kept = mcp_ok(
        &env,
        &owner,
        "ticket_get",
        json!({"ticketId": source["id"]}),
    )
    .await;
    assert_eq!(kept["projectId"], a);
}
