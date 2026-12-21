//! Markdown input and viewer output through the MCP transport.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, modern_list, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write conversation:read conversation:write doc:read doc:write";

async fn new_project(env: &Env, name: &str) -> String {
    let project = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    project.body["id"].as_str().unwrap().to_string()
}

fn md(value: &str) -> Value {
    json!({"format": "markdown", "value": value})
}

async fn ticket_count(env: &Env, project_id: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE project_id = $1")
        .bind(Uuid::parse_str(project_id).unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

const BAD_OBJECTS: &[&str] = &[
    r#"{"format": "markdown"}"#,
    r#"{"value": "x"}"#,
    r#"{"format": "markdown", "value": null}"#,
    r#"{"format": "html", "value": "x"}"#,
    r#"{"format": "Markdown", "value": "x"}"#,
    r#"{"format": "markdown", "value": 3}"#,
    r#"{"format": "markdown", "value": "x", "type": "doc"}"#,
    r#"{"format": "markdown", "value": "x", "markdown": "y"}"#,
    r#"{"format": "richtext", "value": "x"}"#,
    r#"{"format": "richtext", "value": {"format": "markdown", "value": "x"}}"#,
    r#"{"type": "doc", "content": [{"type": "paragraph", "content": []}], "format": "plain", "value": "x"}"#,
];

fn assert_markdown(value: &Value, field: &str, expected: &str) {
    assert_eq!(value[field], expected, "{value}");
    assert_eq!(value["format"], "markdown");
    assert_eq!(value["contentVersion"], 2);
}

fn legacy() -> Value {
    json!({"format": "richtext", "value": {"type": "doc", "content": [
        {"type": "paragraph", "content": [{"type": "text", "text": "legacy"}]}
    ]}})
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_descriptions_and_comments_use_markdown(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Formats").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let text = "## 목표\r\n- **굵게** 항목  \r\n";
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({
            "projectId": project, "title": "Markdown", "description": md(text),
        }),
    )
    .await;
    let id = &ticket["id"];
    assert_markdown(&ticket, "description", text);
    let web = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{}", id.as_str().unwrap()),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["descriptionMd"], text);
    let read = mcp_ok(&env, &owner, "ticket_get", json!({"ticketId": id})).await;
    assert_markdown(&read, "description", text);
    // A legacy rich text is refused since v0.7.0 (PFI-197) and writes nothing.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "ticket_update",
            json!({
                "ticketId": id, "expectedRevision": read["revisionNo"], "description": legacy(),
            }),
        )
        .await,
        "content_format_removed"
    );
    let unchanged = mcp_ok(&env, &owner, "ticket_get", json!({"ticketId": id})).await;
    assert_eq!(unchanged["revisionNo"], read["revisionNo"]);
    assert_markdown(&unchanged, "description", text);
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "ticket_comment",
            json!({"ticketId": id, "body": legacy()}),
        )
        .await,
        "content_format_removed"
    );

    let comment = mcp_ok(
        &env,
        &owner,
        "ticket_comment",
        json!({
            "ticketId": id, "body": md("legacy"),
        }),
    )
    .await;
    assert_markdown(&comment, "body", "legacy");
    assert!(comment.get("warnings").is_none(), "{comment}");
    let comment_id = &comment["id"];
    let edited = mcp_ok(
        &env,
        &owner,
        "ticket_comment_edit",
        json!({
            "ticketId": id, "commentId": comment_id, "expectedVersion": comment["version"],
            "body": {"format": "plain", "value": "# literal\nnext"},
        }),
    )
    .await;
    assert_markdown(&edited, "body", "\\# literal\nnext");

    let count = ticket_count(&env, &project).await;
    for (value, code) in BAD_OBJECTS
        .iter()
        .map(|raw| {
            (
                serde_json::from_str::<Value>(raw).unwrap(),
                // No format at all is the missing-format error; every other malformed object is invalid.
                if *raw == r#"{"value": "x"}"# {
                    "content_format_required"
                } else if raw.contains("richtext") {
                    // Refused since v0.7.0 whatever its value (PFI-197).
                    "content_format_removed"
                } else {
                    "invalid_arguments"
                },
            )
        })
        .chain([
            (json!("bare"), "content_format_required"),
            (legacy()["value"].clone(), "content_format_required"),
        ])
    {
        for (tool, args) in [
            (
                "ticket_create",
                json!({"projectId": project, "title": "Bad", "description": value}),
            ),
            (
                "ticket_update",
                json!({"ticketId": id, "expectedRevision": unchanged["revisionNo"], "description": value}),
            ),
            ("ticket_comment", json!({"ticketId": id, "body": value})),
            (
                "ticket_comment_edit",
                json!({"ticketId": id, "commentId": comment_id, "body": value}),
            ),
        ] {
            assert_eq!(
                mcp_err(&env, &owner, tool, args).await,
                code,
                "{tool} with {value}"
            );
        }
    }
    assert_eq!(ticket_count(&env, &project).await, count);
    let current = mcp_ok(&env, &owner, "ticket_get", json!({"ticketId": id})).await;
    assert_eq!(current["revisionNo"], unchanged["revisionNo"]);
    let comments = mcp_ok(
        &env,
        &owner,
        "ticket_comments_list",
        json!({"ticketId": id}),
    )
    .await;
    assert_eq!(comments["comments"].as_array().unwrap().len(), 1);
    assert_markdown(&comments["comments"][0], "body", "\\# literal\nnext");
}

async fn channel(env: &Env, owner: &str) -> Value {
    mcp_ok(
        env,
        owner,
        "channel_create",
        json!({
            "workspaceId": env.workspace_id, "name": "qa-mcp-markdown", "visibility": "PUBLIC",
        }),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn messages_and_threads_use_markdown_and_canonical_retry_bytes(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let channel = channel(&env, &owner).await;
    let room = &channel["id"];
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "message_send",
            json!({
                "conversationId": room, "body": legacy(), "idempotencyKey": "refused-legacy",
            }),
        )
        .await,
        "content_format_removed"
    );
    let message = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({
            "conversationId": room, "body": md("legacy"), "idempotencyKey": "one-message",
        }),
    )
    .await;
    assert_markdown(&message, "body", "legacy");
    let replay = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({
            "conversationId": room, "body": md("legacy"), "idempotencyKey": "one-message",
        }),
    )
    .await;
    assert_eq!(replay["id"], message["id"]);
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "message_send",
            json!({
                "conversationId": room, "body": md("legacy "), "idempotencyKey": "one-message",
            })
        )
        .await,
        "idempotency_conflict"
    );

    let id = &message["id"];
    let text = "**edited**  \r\n- item";
    let edited = mcp_ok(
        &env,
        &owner,
        "message_edit",
        json!({
            "messageId": id, "expectedVersion": message["version"], "body": md(text),
        }),
    )
    .await;
    assert_markdown(&edited, "body", text);
    let reply = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({
            "conversationId": room, "threadRootId": id, "body": md("> reply"),
        }),
    )
    .await;
    let replies = mcp_ok(
        &env,
        &owner,
        "thread_messages_list",
        json!({"messageId": id}),
    )
    .await;
    let answered = replies["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == reply["id"])
        .expect("the reply is in its thread");
    assert_markdown(answered, "body", "> reply");
    let history = mcp_ok(&env, &owner, "message_history", json!({"messageId": id})).await;
    assert_markdown(&history["versions"][0], "body", "legacy");

    for (body, code) in BAD_OBJECTS
        .iter()
        .map(|raw| {
            (
                serde_json::from_str::<Value>(raw).unwrap(),
                // No format at all is the missing-format error; every other malformed object is invalid.
                if *raw == r#"{"value": "x"}"# {
                    "content_format_required"
                } else if raw.contains("richtext") {
                    // Refused since v0.7.0 whatever its value (PFI-197).
                    "content_format_removed"
                } else {
                    "invalid_arguments"
                },
            )
        })
        .chain([
            (json!("bare"), "content_format_required"),
            (legacy()["value"].clone(), "content_format_required"),
            (md(""), "body_empty"),
        ])
    {
        for (tool, args) in [
            (
                "message_send",
                json!({"conversationId": room, "body": body}),
            ),
            (
                "message_edit",
                json!({"messageId": id, "expectedVersion": edited["version"], "body": body}),
            ),
        ] {
            assert_eq!(
                mcp_err(&env, &owner, tool, args).await,
                code,
                "{tool} with {body}"
            );
        }
    }
    let list = mcp_ok(
        &env,
        &owner,
        "message_list",
        json!({"conversationId": room}),
    )
    .await;
    assert_eq!(list["messages"].as_array().unwrap().len(), 1);
    assert_eq!(list["messages"][0]["version"], edited["version"]);
    assert_markdown(&list["messages"][0], "body", text);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_comment_writes_and_reads_use_markdown(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = mcp_ok(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Comment inputs"}),
    )
    .await;
    let id = &page["id"];
    let comment = mcp_ok(
        &env,
        &owner,
        "doc_comment_create",
        json!({"docId": id, "body": md("**note**\n\n- a")}),
    )
    .await;
    assert_eq!(comment["body"], "**note**\n\n- a");
    assert_eq!(comment["format"], "markdown");
    assert_eq!(comment["contentVersion"], 2);
    let comment_id = &comment["id"];
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "doc_comment_edit",
            json!({"docId": id, "commentId": comment_id, "body": "bare"})
        )
        .await,
        "content_format_required"
    );
    let edited = mcp_ok(&env, &owner, "doc_comment_edit",
        json!({"docId": id, "commentId": comment_id, "body": {"format": "plain", "value": "# literal"}})).await;
    assert_eq!(edited["body"], "\\# literal");
    let listed = mcp_ok(&env, &owner, "doc_comment_list", json!({"docId": id})).await;
    assert_eq!(listed["items"][0]["body"], edited["body"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_listed_schemas_describe_the_same_input_the_server_accepts(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let listed = modern_list(&env.app, &owner).await;
    let tools = listed.body["result"]["tools"].as_array().unwrap();
    let find = |name: &str| {
        tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name}"))
    };
    for (tool, field) in [
        ("ticket_create", "description"),
        ("ticket_update", "description"),
        ("ticket_comment", "body"),
        ("ticket_comment_edit", "body"),
        ("message_send", "body"),
        ("message_edit", "body"),
        ("doc_comment_create", "body"),
        ("doc_comment_edit", "body"),
        ("doc_create", "content"),
        ("doc_save", "content"),
    ] {
        let fields = &find(tool)["inputSchema"]["properties"];
        assert!(fields.get("markdown").is_none(), "{tool}");
        let schema = &fields[field];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["required"], json!(["format", "value"]));
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(
            schema["properties"]["format"]["enum"],
            json!(["markdown", "plain"])
        );
    }
    // The server instructions carry the rule after the unchanged opening.
    let init = crate::mcp_oauth::mcp(
        &env.app,
        Some(&owner),
        &[],
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
               "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}),
    )
    .await;
    let instructions = init.body["result"]["instructions"].as_str().unwrap();
    assert!(instructions.starts_with("Penfii is a work-management workspace"));
    let rule = instructions.find("Writing text:").unwrap();
    assert!(
        rule > 512,
        "the rule must not displace the first 512 characters"
    );
    assert!(instructions.contains("\"format\":\"markdown\""));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_and_conversation_reads_mask_hidden_references(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let email = "qa-markdown-reader@penfii.test";
    let cookie = crate::mcp_oauth::add_member(&env, email, "MEMBER").await;
    let reader = token_for(&env, &cookie, SCOPES).await;
    let reader_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind(email)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let project_id = new_project(&env, "Markdown visibility").await;
    let grant = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project_id}/grants/{reader_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert!(grant.status.is_success(), "{}", grant.body);
    let target = mcp_ok(
        &env,
        &owner,
        "doc_create",
        json!({
            "workspaceId": env.workspace_id, "title": "Hidden document", "visibility": "RESTRICTED",
        }),
    )
    .await;
    let target_id = target["id"].as_str().unwrap();
    let body = md(&format!("**Public text** [doc](penfii:doc/{target_id})"));
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({
            "projectId": project_id, "title": "Shared ticket", "description": body,
        }),
    )
    .await;
    let ticket_id = &ticket["id"];
    mcp_ok(
        &env,
        &owner,
        "ticket_comment",
        json!({"ticketId": ticket_id, "body": body}),
    )
    .await;
    let ticket = mcp_ok(&env, &reader, "ticket_get", json!({"ticketId": ticket_id})).await;
    let comments = mcp_ok(
        &env,
        &reader,
        "ticket_comments_list",
        json!({"ticketId": ticket_id}),
    )
    .await;

    let dm = mcp_ok(
        &env,
        &owner,
        "dm_create",
        json!({
            "workspaceId": env.workspace_id, "userIds": [env.owner_id, reader_id],
        }),
    )
    .await;
    let room = &dm["id"];
    let root = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": room, "body": body}),
    )
    .await;
    let root_id = &root["id"];
    mcp_ok(
        &env,
        &owner,
        "message_edit",
        json!({
            "messageId": root_id, "expectedVersion": root["version"], "body": body,
        }),
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({
            "conversationId": room, "threadRootId": root_id, "body": body,
        }),
    )
    .await;
    let list = mcp_ok(
        &env,
        &reader,
        "message_list",
        json!({"conversationId": room}),
    )
    .await;
    let replies = mcp_ok(
        &env,
        &reader,
        "thread_messages_list",
        json!({"messageId": root_id}),
    )
    .await;
    for (value, key) in [
        (&ticket, "description"),
        (&comments["comments"][0], "body"),
        (&list["messages"][0], "body"),
        (&replies["messages"][0], "body"),
    ] {
        let source = value[key].as_str().unwrap();
        assert!(
            source.starts_with("**Public text** [restricted](penfii:restricted/"),
            "{value}"
        );
        assert!(!value.to_string().contains(target_id));
        assert!(!value.to_string().contains("Hidden document"));
        assert_eq!(value["format"], "markdown");
        assert_eq!(value["contentVersion"], 2);
    }
    let overview = mcp_ok(
        &env,
        &reader,
        "workspace_overview",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    let dm = overview["dms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|dm| dm["id"] == *room)
        .unwrap();
    assert_eq!(dm["lastMessagePreview"], "Public text");
    assert!(!overview.to_string().contains(target_id));
    // A token of its own for the Board (plan:read); it replaces the reader's, so this read comes last.
    // The MCP Board hands out whole Tickets as well: each is read as `ticket_get` reads it.
    let planner = token_for(&env, &cookie, "workspace:read ticket:read plan:read").await;
    let board = mcp_ok(
        &env,
        &planner,
        "board_get",
        json!({"projectId": project_id}),
    )
    .await;
    let on_board = board["columns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|column| column["tickets"].as_array().unwrap())
        .find(|item| item["id"] == *ticket_id)
        .unwrap()
        .clone();
    let source = on_board["description"].as_str().unwrap();
    assert!(
        source.starts_with("**Public text** [restricted](penfii:restricted/"),
        "{on_board}"
    );
    assert!(!board.to_string().contains(target_id));
}

/// Security review F6 over MCP: no Ticket read (the list, its revisions one by one, the activity, the references, the
/// comments) gives a reader the id or the title of a page they cannot read, however often the text named it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_history_reads_never_return_a_hidden_id(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let email = "qa-history-reader@penfii.test";
    let cookie = crate::mcp_oauth::add_member(&env, email, "MEMBER").await;
    let reader = token_for(&env, &cookie, SCOPES).await;
    let reader_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind(email)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let project_id = new_project(&env, "History visibility").await;
    let grant = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project_id}/grants/{reader_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert!(grant.status.is_success(), "{}", grant.body);
    let hidden = mcp_ok(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Hidden history page", "visibility": "RESTRICTED"}),
    )
    .await;
    let hidden_id = hidden["id"].as_str().unwrap().to_owned();
    let named = |text: &str| md(&format!("{text} [doc](penfii:doc/{hidden_id})"));
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project_id, "title": "History", "description": named("first")}),
    )
    .await;
    let ticket_id = ticket["id"].as_str().unwrap().to_owned();
    let updated = mcp_ok(
        &env,
        &owner,
        "ticket_update",
        json!({"ticketId": ticket_id, "expectedRevision": ticket["revisionNo"], "description": named("second")}),
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "ticket_update",
        json!({"ticketId": ticket_id, "expectedRevision": updated["revisionNo"], "description": md("third, no link")}),
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "ticket_comment",
        json!({"ticketId": ticket_id, "body": named("comment")}),
    )
    .await;
    // Another Ticket links to this one and to the page: it is a reference of this Ticket.
    mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project_id, "title": "Linker",
               "description": md(&format!("[#](penfii:ticket/{ticket_id}) and [doc](penfii:doc/{hidden_id})"))}),
    )
    .await;

    let mut reads = vec![
        ("ticket_get", json!({"ticketId": ticket_id})),
        ("ticket_list", json!({"projectId": project_id})),
        ("ticket_revisions_list", json!({"ticketId": ticket_id})),
        ("ticket_activity_list", json!({"ticketId": ticket_id})),
        ("ticket_references_list", json!({"ticketId": ticket_id})),
        ("ticket_comments_list", json!({"ticketId": ticket_id})),
    ];
    for revision in 1..=3 {
        reads.push((
            "ticket_revision_get",
            json!({"ticketId": ticket_id, "revisionNo": revision}),
        ));
    }
    for (tool, args) in reads {
        let value = mcp_ok(&env, &reader, tool, args.clone()).await;
        let text = value.to_string();
        assert!(
            !text.contains(&hidden_id),
            "{tool} {args} shows a hidden id: {text}"
        );
        assert!(
            !text.contains("Hidden history page"),
            "{tool} {args}: {text}"
        );
    }
    // The text does hold the link: the owner, who may read the page, gets it (revisions show plain excerpts only).
    let comments = mcp_ok(
        &env,
        &owner,
        "ticket_comments_list",
        json!({"ticketId": ticket_id}),
    )
    .await;
    assert!(comments.to_string().contains(&hidden_id), "{comments}");
}

/// The MCP cases of the shared write fixtures (`contracts/markdown-fixtures/write.json`): a Ticket comment in each
/// input format, read back as the web client reads it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_shared_write_fixtures_hold_over_mcp(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Fixtures").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project, "title": "Fixtures", "description": md("")}),
    )
    .await;
    let id = ticket["id"].as_str().unwrap().to_string();
    let stored = |comment: Value| {
        let env = &env;
        let id = &id;
        async move {
            let comments = rest(
                env,
                "GET",
                &format!("/v1/tickets/{id}/comments"),
                &env.owner_cookie,
                None,
                None,
            )
            .await;
            let all = comments.body.get("items").unwrap_or(&comments.body).clone();
            all.as_array()
                .unwrap()
                .iter()
                .find(|c| c["id"] == comment)
                .map(|c| c["bodyMd"].clone())
        }
    };
    let mut ran = 0;
    for case in crate::common::write_fixtures::cases("mcp") {
        let expect = &case["expect"];
        let args = json!({"ticketId": id, "body": case["request"]["body"]});
        let reply = crate::mcp_oauth::modern_call(&env.app, &owner, "ticket_comment", args).await;
        let result = crate::mcp_oauth::structured(&reply);
        if let Some(code) = expect["code"].as_str() {
            assert_eq!(
                reply.body["result"]["isError"], true,
                "{case}: {}",
                reply.body
            );
            assert_eq!(result["error"]["code"], code, "{case}: {result}");
            assert_eq!(result["error"]["hint"], expect["hint"], "{case}: {result}");
        } else {
            assert_eq!(
                reply.body["result"]["isError"], false,
                "{case}: {}",
                reply.body
            );
            assert_eq!(result["body"], expect["storedBody"], "{case}: {result}");
            assert_eq!(
                stored(result["id"].clone()).await,
                Some(expect["storedBody"].clone()),
                "{case}: what the web reads"
            );
            let warnings = expect.get("warnings").cloned();
            assert_eq!(
                result.get("warnings").cloned(),
                warnings,
                "{case}: {result}"
            );
        }
        ran += 1;
    }
    assert_eq!(ran, 4);
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id = $1")
            .bind(Uuid::parse_str(&id).unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        comments, 2,
        "the refused bare string and rich text stored nothing"
    );
}
