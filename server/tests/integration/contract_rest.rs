//! Operations of `openapi.json` that no other test asks in a way the contract check sees: every answer that passes
//! here is held against its description (`common::contract`).

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_automation::{SCOPES, active_rule, new_project};
use crate::mcp_oauth::{Env, rest, setup, token_for};
use crate::mcp_support::set_policy;

/// The answer of a request that succeeds.
async fn ask(env: &Env, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = uuid::Uuid::new_v4().to_string();
    let reply = rest(env, method, path, &env.owner_cookie, Some(&key), body).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

fn id(body: &Value, field: &str) -> String {
    body[field]
        .as_str()
        .unwrap_or_else(|| panic!("{field}: {body}"))
        .to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_answers_about_ones_own_settings_are_as_described(pool: PgPool) {
    let env = setup(pool).await;
    ask(
        &env,
        "PATCH",
        "/v1/me/profile",
        Some(json!({"displayName": "Owner"})),
    )
    .await;
    ask(
        &env,
        "PUT",
        "/v1/me/locale",
        Some(json!({"locale": "en-US"})),
    )
    .await;

    let project = new_project(&env, "Watched").await;
    let subscription = format!("/v1/projects/{project}/subscription");
    ask(&env, "PUT", &subscription, None).await;
    ask(&env, "DELETE", &subscription, None).await;

    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": "talk", "visibility": "PUBLIC"});
    let channel = ask(&env, "POST", &path, Some(body)).await;
    let mute = format!("/v1/channels/{}/mute", id(&channel, "id"));
    ask(&env, "PUT", &mute, Some(json!({}))).await;
    ask(&env, "DELETE", &mute, None).await;

    let messages = format!("/v1/conversations/{}/messages", id(&channel, "id"));
    let root = ask(
        &env,
        "POST",
        &messages,
        Some(json!({"bodyMd": "a question"})),
    )
    .await;
    let root = id(&root, "id");
    let body = json!({"bodyMd": "an answer", "threadRootId": root});
    ask(&env, "POST", &messages, Some(body)).await;
    ask(
        &env,
        "PUT",
        &format!("/v1/messages/{root}/subscription"),
        None,
    )
    .await;
    let unread = format!("/v1/threads/{root}/manual-unread");
    ask(&env, "POST", &unread, Some(json!({"fromSeq": 1}))).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_answers_about_one_rule_and_its_run_are_as_described(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Rules").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let rule = active_rule(&env, &owner, &project, "By hand").await;
    let path = format!("/v1/projects/{project}/tickets");
    let ticket = ask(&env, "POST", &path, Some(json!({"title": "One"}))).await;

    let rule = format!("/v1/automation/rules/{rule}");
    ask(&env, "GET", &rule, None).await;
    let body = json!({
        "requestId": uuid::Uuid::new_v4().to_string(),
        "ticketIds": [id(&ticket, "id")],
        "inputs": {"note": "now"},
    });
    ask(&env, "POST", &format!("{rule}/run"), Some(body)).await;
    let runs = ask(&env, "GET", &format!("{rule}/runs"), None).await;
    let run = id(&runs["runs"][0], "id");
    ask(&env, "GET", &format!("/v1/automation/runs/{run}"), None).await;
    ask(&env, "POST", &format!("{rule}/deactivate"), None).await;
}
