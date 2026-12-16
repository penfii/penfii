//! Parity probes of the five open questions of the parity review (copied attachments and scopes, a private-channel
//! Ticket and the lifecycle commands, the replay floor of the change feed, the realtime notices of a write).

use base64::Engine;
use penfii_core::ChangeNotice;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::sync::broadcast::Receiver;

use crate::mcp_oauth::{Env, add_member, modern_call, rest, setup, setup_with, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

const FULL: &str = "workspace:read file:read file:write ticket:read ticket:write project:read project:write \
    conversation:read conversation:write admin:read";

async fn project(env: &Env, name: &str) -> String {
    let made = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    made.body["id"].as_str().unwrap().to_string()
}

// ---------------------------------------------------------------------------------------------
// ticket_copy with attachments: the file scopes of the file tools
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn copying_attachments_needs_the_file_scopes_like_attaching_them(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    set_policy(&env, true, true, true).await;
    let full = token_for(&env, &env.owner_cookie, FULL).await;
    let project = project(&env, "Copy attachments").await;
    let ticket = mcp_ok(
        &env,
        &full,
        "ticket_create",
        json!({"projectId": project, "title": "has a file", "idempotencyKey": "t1"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let file = mcp_ok(
        &env,
        &full,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "a.txt",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(b"hi")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    mcp_ok(
        &env,
        &full,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": file}),
    )
    .await;
    let files = |env: &Env| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.files")
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let before = files(&env).await;
    let narrow = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read ticket:read ticket:write project:read project:write",
    )
    .await;
    // Without the file scopes the copy with attachments is refused, names the scopes, and makes nothing.
    let reply = modern_call(
        &env.app,
        &narrow,
        "ticket_copy",
        json!({"ticketId": ticket, "targetProjectId": project, "include": {"attachments": true}, "idempotencyKey": "c1"}),
    )
    .await;
    assert_eq!(crate::mcp_oauth::error_code(&reply), "insufficient_scope");
    let text = reply.body["result"]["content"][0]["text"].to_string();
    assert!(
        text.contains("file:read") || text.contains("file:write"),
        "{text}"
    );
    assert_eq!(files(&env).await, before, "nothing was copied");
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM penfii.tickets WHERE title = 'has a file'"
        )
        .fetch_one(&env.pool)
        .await
        .unwrap(),
        1,
        "and no Ticket was made"
    );
    // Without attachments the narrow token still copies; with the file scopes the attachments come along.
    mcp_ok(
        &env,
        &narrow,
        "ticket_copy",
        json!({"ticketId": ticket, "targetProjectId": project, "idempotencyKey": "c2"}),
    )
    .await;
    assert_eq!(files(&env).await, before);
    let full = token_for(&env, &env.owner_cookie, FULL).await;
    mcp_ok(
        &env,
        &full,
        "ticket_copy",
        json!({"ticketId": ticket, "targetProjectId": project, "include": {"attachments": true}, "idempotencyKey": "c3"}),
    )
    .await;
    assert_eq!(files(&env).await, before + 1);
}

// ---------------------------------------------------------------------------------------------
// lifecycle commands on a Ticket of a private channel
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn lifecycle_commands_on_a_private_channel_ticket_say_not_found_to_who_cannot_read_it(
    pool: PgPool,
) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let scopes =
        "workspace:read ticket:read ticket:write project:read project:write conversation:read";
    let project = project(&env, "Private channel project").await;
    let channel = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/channels", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "secret ch", "visibility": "PRIVATE", "projectId": project})),
    )
    .await;
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        &env.owner_cookie,
        Some("secret-ticket"),
        Some(json!({"title": "Secret", "hierarchyKind": "TASK", "channelId": channel.body["id"]})),
    )
    .await;
    let id = ticket.body["id"].as_str().unwrap().to_string();
    let missing = uuid::Uuid::new_v4().to_string();
    // A project editor who is not in the channel, and a project admin who is not either.
    for (email, role) in [
        ("lifecycle-editor@penfii.test", "EDITOR"),
        ("lifecycle-admin@penfii.test", "ADMIN"),
    ] {
        let cookie = add_member(&env, email, "MEMBER").await;
        let granted = rest(
            &env,
            "PUT",
            &format!(
                "/v1/projects/{project}/grants/{}",
                user_id(&env, email).await
            ),
            &env.owner_cookie,
            None,
            Some(json!({"role": role})),
        )
        .await;
        assert!(granted.status.is_success(), "{:?}", granted.body);
        let token = token_for(&env, &cookie, scopes).await;
        for (command, tool) in [
            ("archive", "ticket_archive"),
            ("unarchive", "ticket_unarchive"),
            ("trash", "ticket_trash"),
            ("restore-from-trash", "ticket_restore_from_trash"),
        ] {
            let route = |target: &str| {
                let (env, cookie, path) = (
                    &env,
                    cookie.clone(),
                    format!("/v1/tickets/{target}/commands/{command}"),
                );
                let key = format!("{role}-{command}-{}", &target[..8]);
                async move { rest(env, "POST", &path, &cookie, Some(&key), None).await }
            };
            if role == "EDITOR" {
                // The editor cannot read the Ticket: it answers as an id that is no Ticket does, on both interfaces.
                for target in [&id, &missing] {
                    let http = route(target).await;
                    assert_eq!(
                        http.status.as_u16(),
                        404,
                        "{role} {command} {target}: {:?}",
                        http.body
                    );
                    assert_eq!(
                        mcp_err(&env, &token, tool, json!({"ticketId": target})).await,
                        "not_found",
                        "{role} {tool}"
                    );
                }
            } else {
                // A Project admin keeps the Project-level power over every Ticket of the Project, whatever the channel;
                // the two interfaces agree on it (the first call is done, the second is "nothing to do").
                let http = route(&id).await;
                let tool_answer =
                    modern_call(&env.app, &token, tool, json!({"ticketId": id})).await;
                let http_ok = http.status.is_success();
                let tool_ok = tool_answer.body["result"]["isError"] == false;
                assert!(http_ok, "{command}: {:?}", http.body);
                assert!(
                    tool_ok
                        || matches!(
                            crate::mcp_oauth::error_code(&tool_answer),
                            "not_archived" | "already_trashed" | "not_trashed"
                        ),
                    "{tool}: {:?}",
                    tool_answer.body
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// conversation_changes_list below the replay floor
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_cursor_below_the_replay_floor_is_resync_required_on_both_interfaces(
    pool: PgPool,
) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, FULL).await;
    let channel = mcp_ok(
        &env,
        &owner,
        "channel_create",
        json!({"workspaceId": env.workspace_id, "name": "floor", "visibility": "PUBLIC", "idempotencyKey": "floor"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    for n in 0..6 {
        mcp_ok(
            &env,
            &owner,
            "message_send",
            json!({"conversationId": channel, "body": {"format": "plain", "value": format!("m{n}")}, "idempotencyKey": format!("floor-{n}")}),
        )
        .await;
    }
    let head: i64 =
        sqlx::query_scalar("SELECT last_change_seq FROM penfii.conversations WHERE id = $1::uuid")
            .bind(&channel)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(head >= 6, "{head}");
    // Nothing in the code raises the floor yet; a retention job will. The feed must not skip silently when it does.
    sqlx::query("UPDATE penfii.conversations SET replay_floor_seq = $2 WHERE id = $1::uuid")
        .bind(&channel)
        .bind(4_i64)
        .execute(&env.pool)
        .await
        .unwrap();
    let path = |after: i64| format!("/v1/conversations/{channel}/changes?afterSeq={after}");
    let below = rest(&env, "GET", &path(2), &env.owner_cookie, None, None).await;
    assert_eq!(below.status.as_u16(), 409, "{:?}", below.body);
    assert_eq!(below.body["code"], "resync_required");
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "conversation_changes_list",
            json!({"conversationId": channel, "afterSeq": 2})
        )
        .await,
        "resync_required"
    );
    // At the floor, above it, and 0 ("from the oldest kept change") still answer, equal on both.
    for after in [0_i64, 4, 5] {
        let http = rest(&env, "GET", &path(after), &env.owner_cookie, None, None).await;
        assert!(http.status.is_success(), "{after}: {:?}", http.body);
        let tool = mcp_ok(
            &env,
            &owner,
            "conversation_changes_list",
            json!({"conversationId": channel, "afterSeq": after}),
        )
        .await;
        let listed = &tool["changes"];
        assert_eq!(
            listed.as_array().map(Vec::len),
            http.body.as_array().map(Vec::len),
            "after {after}"
        );
    }
}

// ---------------------------------------------------------------------------------------------
// realtime notices of an MCP write and of an HTTP write
// ---------------------------------------------------------------------------------------------

fn drain(receiver: &mut Receiver<ChangeNotice>) -> Vec<ChangeNotice> {
    let mut seen = vec![];
    while let Ok(notice) = receiver.try_recv() {
        seen.push(notice);
    }
    seen
}

/// A notice without its ids and without the absolute sequence: what it tells a socket, in order.
fn shape(notices: &[ChangeNotice]) -> Vec<String> {
    let base = notices
        .iter()
        .find_map(|n| match n {
            ChangeNotice::Conversation { change_seq, .. } => Some(*change_seq),
            _ => None,
        })
        .unwrap_or(0);
    notices
        .iter()
        .map(|notice| match notice {
            ChangeNotice::Conversation {
                change_seq,
                message_version,
                change_kind,
                ..
            } => {
                format!(
                    "conversation {change_kind} v{message_version} +{}",
                    change_seq - base
                )
            }
            other => {
                let text = format!("{other:?}");
                text.split(|c: char| !c.is_alphanumeric())
                    .next()
                    .unwrap_or_default()
                    .to_string()
            }
        })
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_write_tells_realtime_the_same_over_mcp_and_http(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, FULL).await;
    let channel = mcp_ok(
        &env,
        &owner,
        "channel_create",
        json!({"workspaceId": env.workspace_id, "name": "realtime", "visibility": "PUBLIC", "idempotencyKey": "rt"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mut realtime = env.changes.subscribe();
    drain(&mut realtime);
    let web = |method: &'static str, path: String, key: &'static str, body: Option<Value>| {
        let (env, cookie) = (&env, env.owner_cookie.clone());
        async move {
            let reply = rest(env, method, &path, &cookie, Some(key), body).await;
            assert!(
                reply.status.is_success(),
                "{method} {path}: {:?}",
                reply.body
            );
            reply.body
        }
    };
    // HTTP: send, edit, react, unreact, delete.
    let sent = web(
        "POST",
        format!("/v1/conversations/{channel}/messages"),
        "w-send",
        Some(json!({"bodyMd": "one"})),
    )
    .await;
    let id = sent["id"].as_str().unwrap().to_string();
    web(
        "PATCH",
        format!("/v1/messages/{id}"),
        "w-edit",
        Some(json!({"expectedVersion": sent["version"], "bodyMd": "two"})),
    )
    .await;
    web(
        "PUT",
        format!("/v1/messages/{id}/reactions"),
        "w-react",
        Some(json!({"emoji": "👍"})),
    )
    .await;
    web(
        "DELETE",
        format!("/v1/messages/{id}/reactions"),
        "w-unreact",
        Some(json!({"emoji": "👍"})),
    )
    .await;
    web("DELETE", format!("/v1/messages/{id}"), "w-delete", None).await;
    let over_http = shape(&drain(&mut realtime));
    // MCP: the same five.
    let sent = mcp_ok(&env, &owner, "message_send", json!({"conversationId": channel, "body": {"format": "plain", "value": "one"}, "idempotencyKey": "m-send"})).await;
    let id = sent["id"].as_str().unwrap().to_string();
    mcp_ok(&env, &owner, "message_edit", json!({"messageId": id, "expectedVersion": sent["version"], "body": {"format": "plain", "value": "two"}, "idempotencyKey": "m-edit"})).await;
    mcp_ok(
        &env,
        &owner,
        "message_react",
        json!({"messageId": id, "emoji": "👍", "idempotencyKey": "m-react"}),
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "message_unreact",
        json!({"messageId": id, "emoji": "👍", "idempotencyKey": "m-unreact"}),
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "message_delete",
        json!({"messageId": id, "idempotencyKey": "m-delete"}),
    )
    .await;
    let over_mcp = shape(&drain(&mut realtime));
    assert!(!over_http.is_empty(), "the web writes tell realtime");
    assert_eq!(over_mcp, over_http);
    // And the stored change feed is one sequence for both: consecutive numbers, none skipped.
    let seqs: Vec<i64> = sqlx::query_scalar(
        "SELECT change_seq FROM penfii.conversation_changes WHERE conversation_id = $1::uuid ORDER BY change_seq",
    )
    .bind(&channel)
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert!(
        seqs.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "{seqs:?}"
    );
}
