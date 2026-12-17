//! PFI-134: the eleven changes that used to leave no audit entry (workflow states, labels, pins,
//! the work calendar, the estimate unit, Project and Team creation, Workspace settings) write one
//! entry each, in the change's own transaction, whether the web route or the MCP tool made it.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy};

const SCOPES: &str = "workspace:read workspace:write member:read ticket:read ticket:write \
                      project:read project:write project:manage team:write admin:read";

const ACTIONS: [&str; 11] = [
    "workflow_state.created",
    "workflow_state.updated",
    "workflow_state.deleted",
    "label.created",
    "pin.added",
    "pin.removed",
    "calendar.updated",
    "project.estimate_unit_changed",
    "project.created",
    "workspace.updated",
    "team.created",
];

/// The entries of one action as the web route lists them, checked against `audit_list` (the same
/// entries, whichever interface reads them). Oldest first.
async fn entries(env: &Env, token: &str, action: &str) -> Vec<Value> {
    let ws = env.workspace_id;
    let web = rest(
        env,
        "GET",
        &format!("/v1/workspaces/{ws}/audit?action={action}&limit=50"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.status, StatusCode::OK, "{:?}", web.body);
    let mcp = mcp_ok(
        env,
        token,
        "audit_list",
        json!({"workspaceId": ws, "action": action, "limit": 50}),
    )
    .await;
    assert_eq!(
        web.body["items"], mcp["items"],
        "{action}: web and MCP differ"
    );
    let mut items = web.body["items"].as_array().unwrap().clone();
    items.reverse();
    items
}

/// After one web change and one MCP change the action has two entries: the first without a client,
/// the second naming the MCP call; both by the owner, and neither holds free text.
async fn expect_pair(env: &Env, token: &str, action: &str, forbidden_text: &[&str]) -> Vec<Value> {
    let items = entries(env, token, action).await;
    assert_eq!(items.len(), 2, "{action}: {items:?}");
    assert!(
        items[0]["data"].get("via").is_none(),
        "{action}: {}",
        items[0]
    );
    assert_eq!(items[1]["data"]["via"], "mcp", "{action}: {}", items[1]);
    for entry in &items {
        assert_eq!(entry["actorUserId"], env.owner_id.to_string(), "{action}");
        assert_eq!(entry["outcome"], "OK");
        let text = entry["data"].to_string();
        for secret in forbidden_text {
            assert!(!text.contains(secret), "{action} holds {secret}: {text}");
        }
    }
    items
}

async fn total_entries(env: &Env) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE workspace_id = $1")
        .bind(env.workspace_id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

async fn web(env: &Env, method: &str, path: &str, body: Option<Value>) -> Value {
    let reply = rest(env, method, path, &env.owner_cookie, None, body).await;
    assert!(
        reply.status.is_success(),
        "{method} {path}: {} {:?}",
        reply.status,
        reply.body
    );
    reply.body
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn each_change_writes_one_audit_entry_from_the_web_and_from_mcp(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id;
    set_policy(&env, true, true, true).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let day = json!([{"from": "09:00", "to": "18:00"}]);

    // Workspace settings.
    web(
        &env,
        "PATCH",
        &format!("/v1/workspaces/{ws}"),
        Some(json!({"name": "Secret Web Name"})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "workspace_update",
        json!({"workspaceId": ws, "name": "Secret Mcp Name", "timeZone": "Asia/Tokyo"}),
    )
    .await;
    let updated = expect_pair(&env, &token, "workspace.updated", &["Secret"]).await;
    assert_eq!(updated[0]["data"]["nameChanged"], true);
    assert_eq!(updated[1]["data"]["timeZone"], "Asia/Tokyo");

    // Team creation.
    web(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        Some(json!({"name": "Secret Web Team", "members": [{"userId": env.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "team_create",
        json!({"workspaceId": ws, "name": "Secret Mcp Team",
               "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    let teams = expect_pair(&env, &token, "team.created", &["Secret"]).await;
    assert_eq!(teams[0]["targetKind"], "TEAM");
    assert!(teams[0]["targetLabel"].is_string(), "{}", teams[0]);

    // Project creation.
    let web_project = web(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": "Secret Web Project", "teamIds": [], "ticketPrefix": "WEB"})),
    )
    .await;
    let project_id = web_project["id"].as_str().unwrap().to_string();
    mcp_ok(
        &env,
        &token,
        "project_create",
        json!({"workspaceId": ws, "name": "Secret Mcp Project", "ticketPrefix": "MCP"}),
    )
    .await;
    // The `project.created` events of the two Projects are not audit entries; the audit list has one each.
    let projects = expect_pair(&env, &token, "project.created", &["Secret"]).await;
    assert_eq!(projects[0]["targetId"], project_id);
    assert_eq!(projects[0]["data"]["ticketPrefix"], "WEB");

    // Workflow states: create, change, delete.
    let flow = web(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/workflow"),
        None,
    )
    .await;
    let mut version = flow["version"].as_i64().unwrap();
    let state_path = format!("/v1/projects/{project_id}/workflow/states");
    let web_state = web(
        &env,
        "POST",
        &state_path,
        Some(
            json!({"expectedWorkflowVersion": version, "name": "Secret web state",
                    "category": "IN_PROGRESS", "position": 15}),
        ),
    )
    .await;
    version = web_state["version"].as_i64().unwrap();
    let web_state_id = web_state["state"]["id"].as_str().unwrap().to_string();
    let mcp_state = mcp_ok(
        &env,
        &token,
        "workflow_state_create",
        json!({"projectId": project_id, "expectedWorkflowVersion": version,
               "name": "Secret mcp state", "category": "IN_PROGRESS", "position": 16}),
    )
    .await;
    version = mcp_state["version"].as_i64().unwrap();
    let mcp_state_id = mcp_state["state"]["id"].as_str().unwrap().to_string();
    let created = expect_pair(&env, &token, "workflow_state.created", &["Secret"]).await;
    assert_eq!(created[0]["targetKind"], "PROJECT");
    assert_eq!(created[0]["targetId"], project_id);
    assert_eq!(created[0]["data"]["stateId"], web_state_id);
    assert_eq!(created[1]["data"]["stateId"], mcp_state_id);

    // A stale version is refused and leaves no entry.
    let before = total_entries(&env).await;
    let stale = rest(
        &env,
        "POST",
        &state_path,
        &env.owner_cookie,
        None,
        Some(
            json!({"expectedWorkflowVersion": version - 1, "name": "Late",
                    "category": "DONE", "position": 99}),
        ),
    )
    .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{:?}", stale.body);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "workflow_state_create",
            json!({"projectId": project_id, "expectedWorkflowVersion": version - 1,
                   "name": "Late", "category": "DONE", "position": 99})
        )
        .await,
        "workflow_version_conflict"
    );
    assert_eq!(
        total_entries(&env).await,
        before,
        "a refused change writes no entry"
    );

    let renamed = web(
        &env,
        "PATCH",
        &format!("{state_path}/{web_state_id}"),
        Some(json!({"expectedWorkflowVersion": version, "name": "Secret renamed", "wipLimit": 3})),
    )
    .await;
    version = renamed["version"].as_i64().unwrap();
    let mcp_updated = mcp_ok(
        &env,
        &token,
        "workflow_state_update",
        json!({"projectId": project_id, "stateId": mcp_state_id,
               "expectedWorkflowVersion": version, "position": 17}),
    )
    .await;
    version = mcp_updated["version"].as_i64().unwrap();
    let changed = expect_pair(&env, &token, "workflow_state.updated", &["Secret"]).await;
    assert_eq!(changed[0]["data"]["renamed"], true);
    assert_eq!(changed[0]["data"]["wipLimitChanged"], true);
    assert_eq!(changed[1]["data"]["renamed"], false);
    assert_eq!(changed[1]["data"]["positionChanged"], true);

    let after_web_delete = web(
        &env,
        "DELETE",
        &format!("{state_path}/{web_state_id}?expectedWorkflowVersion={version}"),
        None,
    )
    .await;
    version = after_web_delete["version"].as_i64().unwrap();
    mcp_ok(
        &env,
        &token,
        "workflow_state_delete",
        json!({"projectId": project_id, "stateId": mcp_state_id, "expectedWorkflowVersion": version}),
    )
    .await;
    let deleted = expect_pair(&env, &token, "workflow_state.deleted", &["Secret"]).await;
    assert_eq!(deleted[0]["data"]["stateId"], web_state_id);
    assert_eq!(deleted[1]["data"]["stateId"], mcp_state_id);

    // Labels.
    web(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/labels"),
        Some(json!({"name": "Secret web label"})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "label_create",
        json!({"projectId": project_id, "name": "Secret mcp label"}),
    )
    .await;
    let labels = expect_pair(&env, &token, "label.created", &["Secret"]).await;
    assert!(labels[0]["data"]["labelId"].is_string());

    // Pins: a link's address and title stay out of the entry.
    web(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(json!({"url": "https://secret.example/web?token=1", "title": "Secret web pin"})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "project_pin_add",
        json!({"projectId": project_id, "url": "https://secret.example/mcp?token=2",
               "title": "Secret mcp pin"}),
    )
    .await;
    let pins: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.project_pins WHERE project_id = $1 ORDER BY position, id",
    )
    .bind(Uuid::parse_str(&project_id).unwrap())
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(pins.len(), 2);
    let added = expect_pair(&env, &token, "pin.added", &["secret", "Secret"]).await;
    assert_eq!(added[0]["data"]["kind"], "URL");
    // A pin that is already there is refused and leaves no entry.
    let before = total_entries(&env).await;
    let again = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        &env.owner_cookie,
        None,
        Some(json!({"url": "https://secret.example/web?token=1"})),
    )
    .await;
    assert_eq!(again.status, StatusCode::CONFLICT, "{:?}", again.body);
    assert_eq!(total_entries(&env).await, before);
    web(&env, "DELETE", &format!("/v1/pins/{}", pins[0]), None).await;
    mcp_ok(
        &env,
        &token,
        "project_pin_remove",
        json!({"pinId": pins[1]}),
    )
    .await;
    let removed = expect_pair(&env, &token, "pin.removed", &["secret", "Secret"]).await;
    assert_eq!(removed[0]["data"]["pinId"], pins[0].to_string());
    assert_eq!(removed[1]["data"]["pinId"], pins[1].to_string());

    // The work calendar: created by the web, replaced through MCP.
    web(
        &env,
        "PUT",
        &format!("/v1/projects/{project_id}/calendar"),
        Some(json!({"expectedVersion": 0, "timeZone": "Asia/Seoul",
                    "definition": {"version": 1, "week": {"mon": day}, "holidays": []}})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "project_calendar_put",
        json!({"projectId": project_id, "expectedVersion": 1, "timeZone": "Asia/Tokyo",
               "definition": {"version": 1, "week": {"tue": day}, "holidays": []}}),
    )
    .await;
    let calendars = expect_pair(&env, &token, "calendar.updated", &[]).await;
    assert_eq!(calendars[0]["data"]["version"], 1);
    assert_eq!(calendars[1]["data"]["version"], 2);
    assert_eq!(calendars[1]["data"]["timeZone"], "Asia/Tokyo");

    // The estimate unit: an entry only when it changes.
    web(
        &env,
        "PATCH",
        &format!("/v1/projects/{project_id}"),
        Some(json!({"estimateUnit": "POINTS"})),
    )
    .await;
    web(
        &env,
        "PATCH",
        &format!("/v1/projects/{project_id}"),
        Some(json!({"estimateUnit": "POINTS"})),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "project_update",
        json!({"projectId": project_id, "estimateUnit": "HOURS"}),
    )
    .await;
    let units = expect_pair(&env, &token, "project.estimate_unit_changed", &[]).await;
    assert_eq!(units[0]["data"]["before"], "NONE");
    assert_eq!(units[0]["data"]["after"], "POINTS");
    assert_eq!(units[1]["data"]["before"], "POINTS");
    assert_eq!(units[1]["data"]["after"], "HOURS");

    // Nothing else was written under these codes.
    for action in ACTIONS {
        assert_eq!(entries(&env, &token, action).await.len(), 2, "{action}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_refused_change_writes_no_audit_entry(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id;
    let project: Value = web(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": "Guarded", "teamIds": []})),
    )
    .await;
    let project_id = project["id"].as_str().unwrap();
    let member_cookie = add_member(&env, "viewer@penfii.test", "MEMBER").await;
    let flow = web(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/workflow"),
        None,
    )
    .await;
    let version = flow["version"].as_i64().unwrap();
    let before = total_entries(&env).await;
    let attempts = [
        (
            "PATCH",
            format!("/v1/workspaces/{ws}"),
            json!({"name": "Nope"}),
        ),
        (
            "POST",
            format!("/v1/workspaces/{ws}/teams"),
            json!({"name": "Nope", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
        ),
        (
            "POST",
            format!("/v1/workspaces/{ws}/projects"),
            json!({"name": "Nope", "teamIds": []}),
        ),
        (
            "POST",
            format!("/v1/projects/{project_id}/workflow/states"),
            json!({"expectedWorkflowVersion": version, "name": "Nope",
                   "category": "IN_PROGRESS", "position": 15}),
        ),
        (
            "POST",
            format!("/v1/projects/{project_id}/labels"),
            json!({"name": "Nope"}),
        ),
        (
            "POST",
            format!("/v1/projects/{project_id}/pins"),
            json!({"url": "https://example.test/nope"}),
        ),
        (
            "PUT",
            format!("/v1/projects/{project_id}/calendar"),
            json!({"expectedVersion": 0, "timeZone": "Asia/Seoul",
                   "definition": {"version": 1, "week": {}, "holidays": []}}),
        ),
        (
            "PATCH",
            format!("/v1/projects/{project_id}"),
            json!({"estimateUnit": "HOURS"}),
        ),
    ];
    for (method, path, body) in attempts {
        let reply = rest(&env, method, &path, &member_cookie, None, Some(body)).await;
        assert!(
            reply.status.is_client_error(),
            "{method} {path}: {} {:?}",
            reply.status,
            reply.body
        );
    }
    assert_eq!(total_entries(&env).await, before);
}
