//! The gateway checks the shape of a call's arguments against the schema the tool advertises
//! (PFI-113 parity). Before, a missing or mistyped argument was read as absent: `doc_set_participants`
//! without `participants` emptied a page's list, and `sprint_complete` with a malformed
//! `carryToSprintId` completed the Sprint and sent the open work to the backlog, where HTTP says 400.

use axum::body::Body;
use axum::http::Request;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::send;
use crate::mcp_oauth::{Env, modern_meta, rest, setup, structured, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write doc:read doc:write plan:read plan:write";

async fn error_message(env: &Env, token: &str, tool: &str, args: Value) -> String {
    let reply = crate::mcp_oauth::modern_call(&env.app, token, tool, args).await;
    assert_eq!(
        reply.body["result"]["isError"], true,
        "{tool}: {:?}",
        reply.body
    );
    structured(&reply)["error"]["message"]
        .as_str()
        .unwrap()
        .to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_missing_participants_list_is_refused_and_the_page_keeps_its_people(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Shared",
               "content": {"format": "markdown", "value": "x"}}),
    )
    .await;
    let before = mcp_ok(
        &env,
        &token,
        "doc_participants",
        json!({"docId": page["id"]}),
    )
    .await;
    assert!(!before["items"].as_array().unwrap().is_empty(), "{before}");
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_set_participants",
            json!({"docId": page["id"]})
        )
        .await,
        "invalid_arguments"
    );
    // A retired key does not switch the check off: the same call with `markdown` or `representation` is refused as well.
    for retired in [
        json!({"markdown": "x"}),
        json!({"representation": "metadata"}),
    ] {
        let mut call = json!({"docId": page["id"]});
        call.as_object_mut()
            .unwrap()
            .extend(retired.as_object().unwrap().clone());
        assert_eq!(
            mcp_err(&env, &token, "doc_set_participants", call).await,
            "invalid_arguments"
        );
    }
    // A list of the wrong type and an entry with an unknown role are refused the same way.
    for bad in [
        json!({"docId": page["id"], "participants": "everyone"}),
        json!({"docId": page["id"], "participants": [{"userId": env.owner_id, "role": "BOSS"}]}),
        json!({"docId": page["id"], "participants": [{"userId": "not-a-uuid", "role": "VIEWER"}]}),
    ] {
        assert_eq!(
            mcp_err(&env, &token, "doc_set_participants", bad).await,
            "invalid_arguments"
        );
    }
    let after = mcp_ok(
        &env,
        &token,
        "doc_participants",
        json!({"docId": page["id"]}),
    )
    .await;
    assert_eq!(before, after, "nothing changed");
    // HTTP answers the same for the missing list.
    let web = rest(
        &env,
        "PUT",
        &format!("/v1/docs/{}/participants", page["id"].as_str().unwrap()),
        &env.owner_cookie,
        Some("web-empty"),
        Some(json!({})),
    )
    .await;
    assert_eq!(web.status, 400, "{}", web.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_malformed_carry_sprint_is_refused_and_the_sprint_stays_active(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("p"),
        Some(json!({"name": "Plan", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let sprint = mcp_ok(
        &env,
        &token,
        "sprint_create",
        json!({"projectId": project, "name": "S1", "startsOn": "2026-11-23", "endsOn": "2026-12-04"}),
    )
    .await;
    let started = mcp_ok(
        &env,
        &token,
        "sprint_start",
        json!({"sprintId": sprint["id"], "expectedVersion": sprint["version"]}),
    )
    .await;
    let message = error_message(
        &env,
        &token,
        "sprint_complete",
        json!({"sprintId": sprint["id"], "expectedVersion": started["version"], "carryToSprintId": "not-a-uuid"}),
    )
    .await;
    assert!(
        message.contains("carryToSprintId") && message.contains("UUID"),
        "{message}"
    );
    // Not with a retired `markdown` key next to it either.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "sprint_complete",
            json!({"sprintId": sprint["id"], "expectedVersion": started["version"], "carryToSprintId": "not-a-uuid", "markdown": "x"})
        )
        .await,
        "invalid_arguments"
    );
    let state: String = sqlx::query_scalar("SELECT state FROM penfii.sprints WHERE id = $1::uuid")
        .bind(sprint["id"].as_str().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(state, "ACTIVE", "nothing was closed");
    // A mistyped version is refused too, instead of being read as "no guard".
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "sprint_complete",
            json!({"sprintId": sprint["id"], "expectedVersion": "3"})
        )
        .await,
        "invalid_arguments"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_malformed_team_on_an_invitation_is_refused_and_no_invitation_is_made(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read member:read member:write",
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "invitation_create",
            json!({"workspaceId": env.workspace_id, "email": "late@penfii.test", "teamId": "not-a-uuid"})
        )
        .await,
        "invalid_arguments"
    );
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "invitation_create",
            json!({"workspaceId": env.workspace_id, "email": "late@penfii.test", "teamId": "not-a-uuid", "markdown": "x"})
        )
        .await,
        "invalid_arguments",
        "a retired key does not switch the check off"
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.workspace_invitations")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0, "no invitation row");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn unknown_arguments_are_refused_where_the_schema_forbids_them(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let message = error_message(
        &env,
        &token,
        "workspace_overview",
        json!({"workspaceId": env.workspace_id, "workspaceld": env.workspace_id}),
    )
    .await;
    assert!(message.contains("workspaceld"), "{message}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_body_with_a_repeated_key_is_refused_as_on_every_http_route(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let meta = modern_meta();
    let body = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"workspace_overview","arguments":{{"workspaceId":"00000000-0000-4000-8000-000000000000","workspaceId":"{}"}},"_meta":{meta}}}}}"#,
        env.workspace_id
    );
    let reply = send(
        &env.app,
        Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("authorization", format!("Bearer {token}"))
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "tools/call")
            .header("mcp-name", "workspace_overview")
            .body(Body::from(body))
            .unwrap(),
    )
    .await;
    assert!(
        reply.body.get("error").is_some() || reply.status.as_u16() >= 400,
        "{} {:?}",
        reply.status,
        reply.body
    );
    assert_ne!(
        reply.body["result"]["isError"], false,
        "must not run: {:?}",
        reply.body
    );
}

/// A NUL character in a name reached PostgreSQL and ended as HTTP 500 and MCP `internal_error`; it is
/// the person's input, so both answer a validation failure and store nothing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_nul_character_in_a_label_name_is_a_validation_failure_on_both_interfaces(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("p-nul"),
        Some(json!({"name": "Labels", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let web = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/labels"),
        &env.owner_cookie,
        Some("l-nul-web"),
        Some(json!({"name": "a\u{0}b"})),
    )
    .await;
    assert_eq!(web.status, 400, "{}", web.body);
    assert_eq!(web.body["code"], "validation", "{}", web.body);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "label_create",
            json!({"projectId": project, "name": "a\u{0}b"})
        )
        .await,
        "invalid_arguments"
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.labels WHERE name LIKE 'a%'")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0, "nothing stored");
}

/// On a project without registered transitions a status change took any `reason` and `comment` as
/// they were (HTTP stored a reason of any length where the contract says 500 characters); both
/// interfaces now apply the limits that a registered transition applies, and write nothing on refusal.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_free_status_change_applies_the_reason_and_comment_limits_on_both_interfaces(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("p-free"),
        Some(json!({"name": "Free", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let workflow = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let done = workflow.body["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        &env.owner_cookie,
        Some("t-free"),
        Some(json!({"title": "Move me", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    assert_eq!(ticket.status, 201, "{}", ticket.body);
    let id = ticket.body["id"].as_str().unwrap().to_string();
    let revision = ticket.body["revisionNo"].clone();
    let long_reason = "r".repeat(501);
    let long_comment = "c".repeat(10_001);

    let web = rest(
        &env,
        "POST",
        &format!("/v1/tickets/{id}/commands/change-status"),
        &env.owner_cookie,
        Some("c-web-reason"),
        Some(json!({"statusId": done, "expectedRevision": revision, "reason": long_reason})),
    )
    .await;
    assert_eq!(web.status, 400, "{}", web.body);
    let web = rest(
        &env,
        "POST",
        &format!("/v1/tickets/{id}/commands/change-status"),
        &env.owner_cookie,
        Some("c-web-comment"),
        Some(json!({"statusId": done, "expectedRevision": revision, "comment": long_comment})),
    )
    .await;
    assert_eq!(web.status, 400, "{}", web.body);
    for args in [
        json!({"ticketId": id, "expectedRevision": revision, "statusId": done, "reason": long_reason}),
        json!({"ticketId": id, "expectedRevision": revision, "statusId": done,
               "comment": {"format": "plain", "value": long_comment}}),
    ] {
        assert_eq!(
            mcp_err(&env, &token, "ticket_change_status", args).await,
            "invalid_arguments"
        );
    }
    let (now, rev): (Uuid, i64) =
        sqlx::query_as("SELECT status_id, revision_no FROM penfii.tickets WHERE id = $1::uuid")
            .bind(&id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_ne!(now.to_string(), done, "the Ticket did not move");
    assert_eq!(rev, revision.as_i64().unwrap(), "nothing was written");
    let comments: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id = $1::uuid",
    )
    .bind(&id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(comments, 0);
    // Within the limits the same call works on both.
    let moved = mcp_ok(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": id, "expectedRevision": revision, "statusId": done,
               "reason": {"format": "markdown", "value": "**ok**"}}),
    )
    .await;
    assert_eq!(moved["statusId"], done, "{moved}");
}

/// MCP read 20,000 bytes as the largest message while the Web takes `PENFII_MESSAGE_BODY_MAX_BYTES`
/// (65,536 in the tests): a message sent on the Web could not be edited over MCP, nor one over
/// 20,000 bytes be sent. Both interfaces now use the configured size, and the limit still holds.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_over_twenty_thousand_bytes_can_be_sent_and_edited_on_both_interfaces(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read conversation:read conversation:write",
    )
    .await;
    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({"workspaceId": env.workspace_id, "name": "long-talk", "visibility": "PUBLIC"}),
    )
    .await;
    let conversation = channel["conversationId"]
        .as_str()
        .unwrap_or_else(|| channel["id"].as_str().unwrap())
        .to_string();
    let thirty = "x".repeat(30_000);
    let sent = mcp_ok(
        &env,
        &token,
        "message_send",
        json!({"conversationId": conversation, "body": {"format": "markdown", "value": thirty}}),
    )
    .await;
    // The Web reads what MCP wrote, and edits it; MCP edits what the Web edited.
    let web_edit = rest(
        &env,
        "PATCH",
        &format!("/v1/messages/{}", sent["id"].as_str().unwrap()),
        &env.owner_cookie,
        Some("long-edit"),
        Some(json!({"bodyMd": format!("{thirty}y"), "expectedVersion": sent["version"]})),
    )
    .await;
    assert_eq!(web_edit.status, 200, "{}", web_edit.body);
    let edited = mcp_ok(
        &env,
        &token,
        "message_edit",
        json!({"messageId": sent["id"], "expectedVersion": web_edit.body["version"],
               "body": {"format": "markdown", "value": format!("{thirty}yz")}}),
    )
    .await;
    assert_eq!(
        edited["body"].as_str().map(str::len),
        Some(30_002),
        "{edited}"
    );
    // The configured limit still holds, on both.
    let over = "x".repeat(65_537);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "message_send",
            json!({"conversationId": conversation, "body": {"format": "markdown", "value": over}})
        )
        .await,
        "body_too_large"
    );
}

/// `doc_resolve_references` lists TICKET, DOC and USER; core also resolves FILE and RECORD, which
/// need scopes (file:read, member:read) the tool does not ask for. The enum is enforced now, so those
/// kinds are not reachable through a connection that was not granted them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn resolve_references_refuses_kinds_the_tool_does_not_list(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    for kind in ["FILE", "RECORD"] {
        let message = error_message(
            &env,
            &token,
            "doc_resolve_references",
            json!({"workspaceId": env.workspace_id,
                   "items": [{"kind": kind, "id": env.owner_id}]}),
        )
        .await;
        assert!(message.contains("items[0].kind"), "{message}");
    }
    mcp_ok(
        &env,
        &token,
        "doc_resolve_references",
        json!({"workspaceId": env.workspace_id, "items": [{"kind": "USER", "id": env.owner_id}]}),
    )
    .await;
}

/// `doc_set_visibility` said `widened: false` when the audience changed inside PROJECT (another
/// Project); a change of audience that may reach people who could not read the page is reported.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn moving_a_page_to_another_project_is_reported_as_widened(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let mut projects = Vec::new();
    for name in ["Alpha", "Beta"] {
        let created = rest(
            &env,
            "POST",
            &format!("/v1/workspaces/{}/projects", env.workspace_id),
            &env.owner_cookie,
            Some(&format!("p-{name}")),
            Some(json!({"name": name, "teamIds": []})),
        )
        .await;
        projects.push(created.body["id"].as_str().unwrap().to_string());
    }
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Scoped",
               "content": {"format": "markdown", "value": "x"}}),
    )
    .await;
    let first = mcp_ok(
        &env,
        &token,
        "doc_set_visibility",
        json!({"docId": page["id"], "visibility": "PROJECT", "scopeProjectId": projects[0]}),
    )
    .await;
    assert_eq!(first["change"]["widened"], false, "{first}");
    let moved = mcp_ok(
        &env,
        &token,
        "doc_set_visibility",
        json!({"docId": page["id"], "visibility": "PROJECT", "scopeProjectId": projects[1],
               "expected": {"visibility": "PROJECT", "scopeProjectId": projects[0]}}),
    )
    .await;
    assert_eq!(moved["change"]["widened"], true, "{moved}");
    let same = mcp_ok(
        &env,
        &token,
        "doc_set_visibility",
        json!({"docId": page["id"], "visibility": "PROJECT", "scopeProjectId": projects[1]}),
    )
    .await;
    assert_eq!(same["change"]["widened"], false, "{same}");
}

/// A stale `message_edit` answered with the current text under the HTTP name `bodyMd` while every
/// MCP answer says `body` (with `format`): a client merging the conflict looked for the wrong key.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_edit_conflict_carries_the_current_text_as_body(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read conversation:read conversation:write",
    )
    .await;
    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({"workspaceId": env.workspace_id, "name": "merge-talk", "visibility": "PUBLIC"}),
    )
    .await;
    let conversation = channel["conversationId"]
        .as_str()
        .unwrap_or_else(|| channel["id"].as_str().unwrap())
        .to_string();
    let sent = mcp_ok(
        &env,
        &token,
        "message_send",
        json!({"conversationId": conversation, "body": {"format": "markdown", "value": "first"}}),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "message_edit",
        json!({"messageId": sent["id"], "expectedVersion": sent["version"],
               "body": {"format": "markdown", "value": "second"}}),
    )
    .await;
    let reply = crate::mcp_oauth::modern_call(
        &env.app,
        &token,
        "message_edit",
        json!({"messageId": sent["id"], "expectedVersion": sent["version"],
               "body": {"format": "markdown", "value": "third"}}),
    )
    .await;
    let error = &structured(&reply)["error"];
    assert_eq!(error["code"], "version_conflict", "{error}");
    assert_eq!(error["details"]["body"], "second", "{error}");
    assert!(error["details"].get("bodyMd").is_none(), "{error}");
    assert!(
        !error["message"].as_str().unwrap().contains("bodyMd"),
        "{error}"
    );
}

/// Two calls for the same people at the same time each made a DM. The order is controlled instead
/// of raced: this test holds the lock of the pair, starts the creation, waits until the database
/// shows it queued behind that lock, and only then lets it go. Without the lock the creation would
/// not queue and the wait would end in the timeout.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn dm_creation_for_the_same_people_queues_behind_one_lock_and_makes_one_conversation(
    pool: PgPool,
) {
    let env = setup(pool).await;
    crate::mcp_oauth::add_member(&env, "dm-mate@penfii.test", "MEMBER").await;
    let mate = crate::mcp_support::user_id(&env, "dm-mate@penfii.test").await;
    let mut people = vec![env.owner_id, mate];
    people.sort();
    let key = penfii_core::conversation::dm_lock_key(env.workspace_id, &people);

    let mut holder = env.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&key)
        .execute(&mut *holder)
        .await
        .unwrap();
    let pool = env.pool.clone();
    let (workspace, owner) = (env.workspace_id, env.owner_id);
    let first = tokio::spawn({
        let people = people.clone();
        async move { penfii_core::conversation::create_dm(&pool, owner, workspace, &people).await }
    });
    let queued = async {
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if waiting > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(60), queued)
        .await
        .expect("the creation queues behind the lock of the pair");
    holder.commit().await.unwrap();
    let made = first.await.unwrap().unwrap();
    let again =
        penfii_core::conversation::create_dm(&env.pool, env.owner_id, env.workspace_id, &people)
            .await
            .unwrap();
    assert_eq!(made.id, again.id, "the same DM, not a second one");
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.conversations WHERE workspace_id = $1 AND kind = 'DM'",
    )
    .bind(env.workspace_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(count, 1);
}

/// A rename over MCP read the department's parent with a query of its own, outside the update's
/// transaction, so a move that landed in between was reverted. The update locks the department row
/// and reads the parent under that lock. The order is controlled: a move holds the row, the rename
/// is started and waits for it (visible in `pg_locks`), the move commits, the rename goes on.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rename_does_not_revert_a_move_that_lands_first(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read workspace:write member:read member:write team:write",
    )
    .await;
    let mut ids = Vec::new();
    for name in ["Eng", "Ops"] {
        let created = mcp_ok(
            &env,
            &token,
            "department_create",
            json!({"workspaceId": env.workspace_id, "name": name}),
        )
        .await;
        ids.push(created["id"].as_str().unwrap().to_string());
    }
    let (eng, ops): (Uuid, Uuid) = (ids[0].parse().unwrap(), ids[1].parse().unwrap());

    let mut mover = env.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM penfii.departments WHERE id = $1 FOR UPDATE")
        .bind(eng)
        .execute(&mut *mover)
        .await
        .unwrap();
    let rename = {
        let (app, token) = (env.app.clone(), token.clone());
        let args =
            json!({"workspaceId": env.workspace_id, "departmentId": eng, "name": "Engineering"});
        tokio::spawn(async move {
            crate::mcp_oauth::modern_call(&app, &token, "department_update", args).await
        })
    };
    let queued = async {
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted",
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if waiting > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(60), queued)
        .await
        .expect("the rename waits for the department row");
    sqlx::query("UPDATE penfii.departments SET parent_id = $2 WHERE id = $1")
        .bind(eng)
        .bind(ops)
        .execute(&mut *mover)
        .await
        .unwrap();
    mover.commit().await.unwrap();
    let reply = rename.await.unwrap();
    assert_eq!(reply.body["result"]["isError"], false, "{:?}", reply.body);
    let (name, parent): (String, Option<Uuid>) =
        sqlx::query_as("SELECT name, parent_id FROM penfii.departments WHERE id = $1")
            .bind(eng)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(name, "Engineering");
    assert_eq!(parent, Some(ops), "the move that landed first is kept");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_malformed_call_is_refused_the_same_for_a_hidden_and_a_missing_resource(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = crate::mcp_oauth::add_member(&env, "oz@penfii.test", "MEMBER").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let project = mcp_ok(
        &env,
        &owner,
        "project_create",
        json!({"workspaceId": env.workspace_id, "name": "Hidden"}),
    )
    .await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project["id"], "title": "Secret"}),
    )
    .await;
    let hidden = ticket["id"].clone();
    let missing = json!(Uuid::new_v4());
    // With good arguments the member learns nothing: hidden and missing answer the same.
    let good = |id: &Value| json!({"ticketId": id, "body": {"format": "plain", "value": "x"}});
    assert_eq!(
        mcp_err(&env, &member, "ticket_comment", good(&hidden)).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(&env, &member, "ticket_comment", good(&missing)).await,
        "not_found"
    );
    // With bad arguments they answer the same too: the shape is judged before the resource is looked at.
    for bad in [
        |id: &Value| json!({"ticketId": id, "body": 7, "extra": 1}),
        |id: &Value| json!({"ticketId": id}),
    ] {
        let for_hidden = error_message(&env, &member, "ticket_comment", bad(&hidden)).await;
        let for_missing = error_message(&env, &member, "ticket_comment", bad(&missing)).await;
        assert_eq!(for_hidden, for_missing);
        assert_eq!(
            mcp_err(&env, &member, "ticket_comment", bad(&hidden)).await,
            "invalid_arguments"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn null_for_an_optional_argument_is_absent_and_the_inbox_filter_takes_all(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, &format!("{SCOPES} personal:read")).await;
    let project = mcp_ok(
        &env,
        &token,
        "project_create",
        json!({"workspaceId": env.workspace_id, "name": "Nulls"}),
    )
    .await;
    // A client that fills every optional field of a strict schema sends null for the ones it does not use.
    let made = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project["id"], "title": "With nulls", "assigneeId": null, "description": null, "dueOn": null, "parentId": null}),
    )
    .await;
    assert_eq!(made["title"], "With nulls");
    // `all` is what the web sends for "every item".
    mcp_ok(
        &env,
        &token,
        "inbox_list",
        json!({"workspaceId": env.workspace_id, "state": "all"}),
    )
    .await;
    // A required argument as null is still refused.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_create",
            json!({"projectId": project["id"], "title": null})
        )
        .await,
        "invalid_arguments"
    );
}

/// A strict-mode client sends every optional field, null for the ones it does not use. In an update tool `null` clears
/// (assignee, priority, due date), so such a call must fail loudly instead of clearing what the person never meant to.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn in_an_update_tool_a_null_for_a_field_that_cannot_clear_is_refused_and_nothing_is_written(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = mcp_ok(
        &env,
        &token,
        "project_create",
        json!({"workspaceId": env.workspace_id, "name": "Clears"}),
    )
    .await;
    let made = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project["id"], "title": "Keep me", "assigneeId": env.owner_id,
               "priority": "HIGH", "dueOn": "2030-01-01"}),
    )
    .await;
    let id: Uuid = made["id"].as_str().unwrap().parse().unwrap();
    let row = || async {
        sqlx::query_as::<_, (String, Option<Uuid>, Option<String>, Option<String>, i64)>(
            "SELECT title, assignee_id, priority, due_on::text, revision_no FROM penfii.tickets WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
    };
    let before = row().await;
    assert_eq!(before.1, Some(env.owner_id));
    let revision = before.4;

    // The call such a client sends: only the title is meant to change; every other optional field is null.
    let message = error_message(
        &env,
        &token,
        "ticket_update",
        json!({"ticketId": id, "expectedRevision": revision, "title": "New title", "description": null,
               "assigneeId": null, "priority": null, "dueOn": null, "parentId": null, "typeId": null}),
    )
    .await;
    assert!(
        message.contains("`description`") && message.contains("leave out"),
        "{message}"
    );
    assert_eq!(
        row().await,
        before,
        "nothing was written: the assignee, priority and due date are still set"
    );
    // A non-nullable null alone is refused the same way (it is not "absent" in a tool that can clear).
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_update",
            json!({"ticketId": id, "expectedRevision": revision, "title": "New title", "requesterId": null})
        )
        .await,
        "invalid_arguments"
    );
    assert_eq!(row().await, before);

    // Null for a field that clears, with the others left out, clears exactly that field.
    mcp_ok(
        &env,
        &token,
        "ticket_update",
        json!({"ticketId": id, "expectedRevision": revision, "assigneeId": null}),
    )
    .await;
    let cleared = row().await;
    assert_eq!((cleared.0.as_str(), cleared.1), ("Keep me", None));
    assert_eq!(
        (cleared.2.as_deref(), cleared.3.as_deref()),
        (Some("HIGH"), Some("2030-01-01"))
    );
    assert_eq!(cleared.4, revision + 1);
    // Several that clear at once, each null accepted because its schema allows it.
    mcp_ok(
        &env,
        &token,
        "ticket_update",
        json!({"ticketId": id, "expectedRevision": revision + 1, "priority": null, "dueOn": null}),
    )
    .await;
    let cleared = row().await;
    assert_eq!((cleared.2, cleared.3), (None, None));
    // A required argument as null stays refused, and a create tool (nothing to clear) still reads null as absent.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_update",
            json!({"ticketId": id, "expectedRevision": null, "assigneeId": null})
        )
        .await,
        "invalid_arguments"
    );
    mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project["id"], "title": "All null", "assigneeId": null, "description": null,
               "dueOn": null, "parentId": null, "priority": null, "typeId": null, "labelIds": null}),
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_description_of_a_tool_that_clears_on_null_says_so(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let listed = crate::mcp_oauth::modern_list(&env.app, &token).await;
    let tools = listed.body["result"]["tools"].as_array().unwrap();
    let description = |name: &str| -> String {
        tools
            .iter()
            .find(|t| t["name"] == name)
            .unwrap_or_else(|| panic!("{name} is listed"))["description"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let update = description("ticket_update");
    assert!(
        update.contains("`null` clears assigneeId")
            && update.contains("leave an unused argument out"),
        "{update}"
    );
    assert!(
        !description("ticket_create").contains("`null` clears"),
        "a create tool has nothing to clear"
    );
    assert!(description("doc_move").contains("`null` clears"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_invitation_with_a_null_role_or_the_member_role_is_made_and_another_role_is_web_only(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read member:read member:write",
    )
    .await;
    for (email, role) in [
        ("n@penfii.test", json!(null)),
        ("m@penfii.test", json!("MEMBER")),
    ] {
        let made = mcp_ok(
            &env,
            &token,
            "invitation_create",
            json!({"workspaceId": env.workspace_id, "email": email, "role": role}),
        )
        .await;
        assert_eq!(made["role"], "MEMBER", "{made}");
    }
    for role in [json!("ADMIN"), json!("OWNER"), json!(7)] {
        assert_eq!(
            mcp_err(
                &env,
                &token,
                "invitation_create",
                json!({"workspaceId": env.workspace_id, "email": "x@penfii.test", "role": role})
            )
            .await,
            "web_only",
            "{role}"
        );
    }
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.workspace_invitations")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(rows, 2, "only the MEMBER invitations were made");
}
