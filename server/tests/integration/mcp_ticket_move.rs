//! MCP: ticket_move_to_project and ticket_by_key (6th round, PFI-057).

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
async fn a_ticket_moves_through_mcp_and_its_old_key_still_resolves(pool: PgPool) {
    let env = setup(pool).await;
    let a = project(&env, "Source").await;
    let b = project(&env, "Target").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": a, "title": "Mover"}),
    )
    .await;
    let old_key = ticket["key"].as_str().unwrap().to_owned();

    let plan = mcp_ok(
        &env,
        &owner,
        "ticket_move_to_project",
        json!({"ticketId": ticket["id"], "targetProjectId": b, "expectedRevision": ticket["revisionNo"], "dryRun": true}),
    )
    .await;
    assert_eq!(plan["dryRun"], true);
    let unchanged = mcp_ok(
        &env,
        &owner,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    assert_eq!(unchanged["projectId"], a);

    let moved = mcp_ok(
        &env,
        &owner,
        "ticket_move_to_project",
        json!({"ticketId": ticket["id"], "targetProjectId": b, "expectedRevision": ticket["revisionNo"], "idempotencyKey": "mv-1"}),
    )
    .await;
    assert_eq!(moved["ticket"]["projectId"], b);
    let again = mcp_ok(
        &env,
        &owner,
        "ticket_move_to_project",
        json!({"ticketId": ticket["id"], "targetProjectId": b, "expectedRevision": ticket["revisionNo"], "idempotencyKey": "mv-1"}),
    )
    .await;
    assert_eq!(
        again["ticket"]["key"], moved["ticket"]["key"],
        "the same key is the same move"
    );

    let by_old = mcp_ok(
        &env,
        &owner,
        "ticket_by_key",
        json!({"workspaceId": env.workspace_id, "key": old_key}),
    )
    .await;
    assert_eq!(by_old["matchedBy"], "PREVIOUS");
    assert_eq!(by_old["ticket"]["id"], ticket["id"]);
    let by_new = mcp_ok(
        &env,
        &owner,
        "ticket_by_key",
        json!({"workspaceId": env.workspace_id, "key": moved["ticket"]["key"]}),
    )
    .await;
    assert_eq!(by_new["matchedBy"], "CURRENT");
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "ticket_by_key",
            json!({"workspaceId": env.workspace_id, "key": "NOPE-1"})
        )
        .await,
        "not_found"
    );
    // Moving into the project it is in is a conflict the caller can read.
    assert_eq!(
        mcp_err(&env, &owner, "ticket_move_to_project", json!({"ticketId": ticket["id"], "targetProjectId": b, "expectedRevision": moved["ticket"]["revisionNo"]})).await,
        "same_project"
    );
}
