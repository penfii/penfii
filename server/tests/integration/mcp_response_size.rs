//! Response sizes through the MCP router on deterministic, disposable fixtures.

use base64::Engine;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{Env, modern_call, setup_with, token_for};
use crate::mcp_support::mcp_ok;

const SCOPES: &str = "workspace:read member:read project:write plan:read ticket:read ticket:write doc:read doc:write conversation:read conversation:write file:read file:write";

async fn measure(env: &Env, token: &str, case: &str, tool: &str, args: Value) -> Value {
    let reply = modern_call(&env.app, token, tool, args).await;
    let result = &reply.body["result"];
    assert_eq!(result["isError"], false, "{tool}: {}", reply.body);
    let structured = &result["structuredContent"];
    let text = result["content"][0]["text"].as_str().unwrap();
    let structured_json = structured.to_string();
    println!(
        "mcp-size {}",
        json!({
            "case": case, "tool": tool,
            "wire_bytes": reply.bytes.len(),
            "structured_bytes": structured_json.len(),
            "text_bytes": text.len(),
            "text_is_notice": text != structured_json,
        })
    );
    structured.clone()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "a measurement, not a check"]
async fn measure_response_sizes(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory());
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let project = mcp_ok(
        &env,
        &token,
        "project_create",
        json!({
            "workspaceId": ws, "name": "qa-mcp-response-size"
        }),
    )
    .await;
    let project_id = &project["id"];

    // Use the same report fixture as measure_doc_answers.
    let mut markdown = String::from("# Report\n\n");
    for n in 0..60 {
        markdown.push_str(&format!("## Section {n}\n\nA paragraph of ordinary text for section {n}, with a [link](https://example.com/{n}) and **bold** words.\n\n- point one\n- point two\n\n"));
    }
    let content = json!({"format": "markdown", "value": markdown});
    let doc = measure(
        &env,
        &token,
        "doc.write.create",
        "doc_create",
        json!({
            "workspaceId": ws, "title": "Measured", "visibility": "WORKSPACE", "content": content
        }),
    )
    .await;
    measure(&env, &token, "doc.write.create-summary", "doc_create", json!({
        "workspaceId": ws, "title": "Summary!", "visibility": "WORKSPACE", "content": content, "response": "summary"
    })).await;
    measure(
        &env,
        &token,
        "doc.list",
        "doc_tree",
        json!({"workspaceId": ws}),
    )
    .await;
    let doc_id = &doc["id"];
    for representation in ["markdown", "metadata"] {
        measure(
            &env,
            &token,
            &format!("doc.detail.{representation}"),
            "doc_get",
            json!({"docId": doc_id, "representation": representation}),
        )
        .await;
    }
    let revision = &doc["revisionNo"];
    for response in ["full", "summary"] {
        // The unchanged save exercises each shape against the same revision.
        measure(
            &env,
            &token,
            &format!("doc.write.save-{response}"),
            "doc_save",
            json!({
                "docId": doc_id, "expectedRevision": revision,
                "content": {"format": "markdown", "value": doc["content"]}, "response": response
            }),
        )
        .await;
    }
    measure(
        &env,
        &token,
        "doc.write.text-edit",
        "doc_text_edit",
        json!({
            "docId": doc_id, "expectedRevision": revision,
            "edits": [{"op": "insert_after", "find": "# Report", "text": "\nAppendix"}]
        }),
    )
    .await;

    let description = json!({"format": "plain", "value": "The ticket describes requirements and acceptance criteria. ".repeat(170)});
    let ticket = measure(
        &env,
        &token,
        "ticket.write.create",
        "ticket_create",
        json!({
            "projectId": project_id, "title": "qa-mcp-parent", "description": description
        }),
    )
    .await;
    let ticket_id = &ticket["id"];
    mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({
            "projectId": project_id, "title": "qa-mcp-child", "parentId": ticket_id,
            "hierarchyKind": "SUBTASK", "description": description
        }),
    )
    .await;
    let page = measure(
        &env,
        &token,
        "ticket.list.first",
        "ticket_list",
        json!({"projectId": project_id, "limit": 1}),
    )
    .await;
    let cursor = page["nextCursor"].as_str().unwrap();
    let next = measure(
        &env,
        &token,
        "ticket.list.next",
        "ticket_list",
        json!({"projectId": project_id, "limit": 1, "cursor": cursor}),
    )
    .await;
    assert_ne!(page["items"][0]["id"], next["items"][0]["id"]);
    assert!(next["nextCursor"].is_null());
    measure(
        &env,
        &token,
        "ticket.list.children",
        "ticket_children_list",
        json!({"ticketId": ticket_id}),
    )
    .await;
    let work = measure(
        &env,
        &token,
        "ticket.list.work",
        "work_list",
        json!({"workspaceId": ws, "projectIds": [project_id], "limit": 1}),
    )
    .await;
    assert_eq!(work["datasetTruncated"], false);
    assert!(work["nextCursor"].is_string());
    let board = measure(
        &env,
        &token,
        "ticket.list.board",
        "board_get",
        json!({"projectId": project_id, "perColumnLimit": 1}),
    )
    .await;
    assert!(
        board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["ticketsTruncated"] == true)
    );
    measure(
        &env,
        &token,
        "ticket.detail",
        "ticket_get",
        json!({"ticketId": ticket_id}),
    )
    .await;
    measure(&env, &token, "ticket.write.update-title", "ticket_update", json!({
        "ticketId": ticket_id, "expectedRevision": ticket["revisionNo"], "title": "qa-mcp-parent updated"
    })).await;

    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({
            "workspaceId": ws, "name": "qa-mcp-responses", "visibility": "PUBLIC"
        }),
    )
    .await;
    let conversation_id = &channel["id"];
    let body = "The report includes observations from every part of the run. ".repeat(300);
    let mut latest = Value::Null;
    for n in 0..12 {
        let args = json!({"conversationId": conversation_id, "body": {"format": "plain", "value": format!("{n} {body}")}});
        latest = if n == 11 {
            measure(&env, &token, "message.write.send", "message_send", args).await
        } else {
            mcp_ok(&env, &token, "message_send", args).await
        };
    }
    let edited = measure(&env, &token, "message.write.edit", "message_edit", json!({
        "messageId": latest["id"], "expectedVersion": latest["version"], "body": {"format": "plain", "value": format!("Edited {body}")}
    })).await;
    let all = measure(
        &env,
        &token,
        "message.list.default",
        "message_list",
        json!({"conversationId": conversation_id}),
    )
    .await;
    assert_eq!(all["messages"].as_array().unwrap().len(), 12);
    let first = measure(
        &env,
        &token,
        "message.list.limit-2",
        "message_list",
        json!({"conversationId": conversation_id, "limit": 2}),
    )
    .await;
    assert_eq!(first["messages"][0]["id"], edited["id"]);
    let seq = first["nextBeforeSeq"].as_i64().unwrap();
    let next = measure(
        &env,
        &token,
        "message.list.follow-up",
        "message_list",
        json!({"conversationId": conversation_id, "limit": 2, "beforeSeq": seq}),
    )
    .await;
    assert!(next["messages"][0]["streamSeq"].as_i64().unwrap() < seq);
    measure(
        &env,
        &token,
        "message.detail.thread-root",
        "thread_messages_list",
        json!({"messageId": latest["id"]}),
    )
    .await;

    let bytes = vec![b'a'; 262_144];
    let file = measure(
        &env,
        &token,
        "file.write.create",
        "file_create_small",
        json!({
            "workspaceId": ws, "filename": "qa-mcp-response.txt",
            "contentBase64": base64::engine::general_purpose::STANDARD.encode(bytes)
        }),
    )
    .await;
    let file_id = &file["id"];
    measure(
        &env,
        &token,
        "file.detail.status",
        "file_status",
        json!({"fileId": file_id}),
    )
    .await;
    measure(
        &env,
        &token,
        "file.detail.inline",
        "file_download",
        json!({"fileId": file_id}),
    )
    .await;
    measure(
        &env,
        &token,
        "file.detail.link",
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "ticket_attachment_add",
        json!({
            "ticketId": ticket_id, "fileId": file_id
        }),
    )
    .await;
    measure(
        &env,
        &token,
        "file.list.ticket-attachments",
        "ticket_attachment_list",
        json!({"ticketId": ticket_id}),
    )
    .await;
}
