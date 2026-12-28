//! PFI-135: a NUL character is refused in every text value and nothing is stored, with the code
//! of the kind of field: Markdown fields answer `body_invalid_character` (HTTP 422), plain-text
//! fields (names, pin titles and addresses, time zones) answer `validation` (HTTP 400) and MCP
//! `invalid_arguments`, from the database's own refusal (SQLSTATE 22021) turned into a validation
//! failure. The two codes are the contract and are listed in the API and MCP documentation.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{Env, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read workspace:write team:write member:read ticket:read ticket:write project:read \
                      project:write conversation:read conversation:write";

async fn count(env: &Env, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(&env.pool).await.unwrap()
}

async fn refused(env: &Env, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let reply = rest(env, method, path, &env.owner_cookie, None, Some(body)).await;
    (reply.status, reply.body)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_nul_character_has_one_code_per_kind_of_field_on_both_interfaces(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Nul", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({"workspaceId": ws, "name": "nul-talk", "visibility": "PUBLIC"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let version = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await
    .body["version"]
        .as_i64()
        .unwrap();
    let nul = "a\u{0}b";
    let day = json!([{"from": "09:00", "to": "18:00"}]);

    // Plain-text fields: HTTP 400 `validation`, MCP `invalid_arguments`.
    let plain: [(&str, &str, String, Value, &str, Value); 5] = [
        (
            "label name",
            "POST",
            format!("/v1/projects/{project}/labels"),
            json!({"name": nul}),
            "label_create",
            json!({"projectId": project, "name": nul}),
        ),
        (
            "state name",
            "POST",
            format!("/v1/projects/{project}/workflow/states"),
            json!({"expectedWorkflowVersion": version, "name": nul, "category": "IN_PROGRESS", "position": 15}),
            "workflow_state_create",
            json!({"projectId": project, "expectedWorkflowVersion": version, "name": nul,
                   "category": "IN_PROGRESS", "position": 15}),
        ),
        (
            "pin title",
            "POST",
            format!("/v1/projects/{project}/pins"),
            json!({"url": "https://example.test/nul", "title": nul}),
            "project_pin_add",
            json!({"projectId": project, "url": "https://example.test/nul", "title": nul}),
        ),
        (
            "calendar time zone",
            "PUT",
            format!("/v1/projects/{project}/calendar"),
            json!({"expectedVersion": 0, "timeZone": nul,
                   "definition": {"version": 1, "week": {"mon": day}, "holidays": []}}),
            "project_calendar_put",
            json!({"projectId": project, "expectedVersion": 0, "timeZone": nul,
                   "definition": {"version": 1, "week": {"mon": day}, "holidays": []}}),
        ),
        (
            "Team name",
            "POST",
            format!("/v1/workspaces/{ws}/teams"),
            json!({"name": nul, "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
            "team_create",
            json!({"workspaceId": ws, "name": nul,
                   "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
        ),
    ];
    for (what, method, path, body, tool, args) in plain {
        let (status, reply) = refused(&env, method, &path, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{what}: {reply}");
        assert_eq!(reply["code"], "validation", "{what}: {reply}");
        assert_eq!(
            mcp_err(&env, &token, tool, args).await,
            "invalid_arguments",
            "{what}"
        );
    }

    // Markdown fields: HTTP 422 and MCP `body_invalid_character`.
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        &env.owner_cookie,
        Some("nul-seed-ticket"),
        Some(json!({"title": "t", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await
    .body;
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let comments_before = count(&env, "SELECT count(*) FROM penfii.ticket_comments").await;
    let messages_before = count(&env, "SELECT count(*) FROM penfii.messages").await;
    let markdown: [(&str, &str, String, Value, &str, Value); 3] = [
        (
            "ticket description",
            "POST",
            format!("/v1/projects/{project}/tickets"),
            json!({"title": "n", "descriptionMd": nul, "hierarchyKind": "TASK", "fileIds": []}),
            "ticket_create",
            json!({"projectId": project, "title": "n",
                   "description": {"format": "markdown", "value": nul}}),
        ),
        (
            "ticket comment",
            "POST",
            format!("/v1/tickets/{ticket_id}/comments"),
            json!({"bodyMd": nul}),
            "ticket_comment",
            json!({"ticketId": ticket_id, "body": {"format": "markdown", "value": nul}}),
        ),
        (
            "message",
            "POST",
            format!("/v1/conversations/{channel}/messages"),
            json!({"bodyMd": nul}),
            "message_send",
            json!({"conversationId": channel, "body": {"format": "markdown", "value": nul}}),
        ),
    ];
    for (what, method, path, body, tool, args) in markdown {
        let key = format!("nul-{}", what.replace(' ', "-"));
        let reply = rest(
            &env,
            method,
            &path,
            &env.owner_cookie,
            Some(&key),
            Some(body),
        )
        .await;
        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{what}: {}",
            reply.body
        );
        assert_eq!(reply.body["code"], "body_invalid_character", "{what}");
        assert_eq!(
            mcp_err(&env, &token, tool, args).await,
            "body_invalid_character",
            "{what}"
        );
    }

    // Nothing was stored by any of the ten refused calls.
    for (what, sql) in [
        ("labels", "SELECT count(*) FROM penfii.labels"),
        (
            "states",
            "SELECT count(*) FROM penfii.workflow_statuses WHERE position = 15",
        ),
        ("pins", "SELECT count(*) FROM penfii.project_pins"),
        ("calendars", "SELECT count(*) FROM penfii.project_calendars"),
        ("teams", "SELECT count(*) FROM penfii.teams"),
        (
            "extra tickets",
            "SELECT count(*) FROM penfii.tickets WHERE title = 'n'",
        ),
    ] {
        let rows = count(&env, sql).await;
        assert_eq!(rows, 0, "{what}: stored {rows}");
    }
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.ticket_comments").await,
        comments_before
    );
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.messages").await,
        messages_before
    );
}

/// A NUL inside a value that is stored as JSON is refused by the database with another code (SQLSTATE 22P05) than one in
/// a text column; to the person it is the same mistake.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_nul_character_inside_stored_json_is_the_same_refusal(pool: PgPool) {
    let env = setup(pool).await;
    let path = "/v1/me/notification-preferences";
    let before = count(&env, "SELECT count(*) FROM penfii.notification_preferences").await;
    for external in [json!({"mail": "a\u{0}b"}), json!({"a\u{0}b": true})] {
        let body = json!({"level": "ALL", "dnd": {"enabled": false, "schedule": null, "snoozeUntil": null},
                          "external": external, "expectedVersion": 0});
        let (status, reply) = refused(&env, "PUT", path, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{reply}");
        assert_eq!(reply["code"], "validation", "{reply}");
    }
    let after = count(&env, "SELECT count(*) FROM penfii.notification_preferences").await;
    assert_eq!(after, before);
}
