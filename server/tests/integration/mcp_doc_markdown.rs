//! Markdown write inputs, attachment checks, and template file stripping through MCP.

use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{modern_call, setup_with, structured, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read doc:read doc:write file:read file:write";

fn markdown(text: &str) -> Value {
    json!({"format": "markdown", "value": text})
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn writes_require_a_wrapper_and_report_legacy_conversion(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let legacy = json!({"schema": "penfii.doc", "version": 1, "blocks": [
        {"id": "one", "type": "paragraph", "props": {}, "children": [],
         "content": [{"type": "text", "text": "green", "styles": {"textColor": "green"}}]}
    ]});
    for content in [json!("plain or Markdown?"), legacy.clone()] {
        let reply = modern_call(
            &env.app,
            &token,
            "doc_create",
            json!({"workspaceId": env.workspace_id, "title": "Refused", "content": content}),
        )
        .await;
        let error = &structured(&reply)["error"];
        assert_eq!(error["code"], "content_format_required");
        assert!(error["hint"].as_str().unwrap().contains("format"));
    }
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_create",
            json!({"workspaceId": env.workspace_id, "title": "Refused", "markdown": "old argument"})
        )
        .await,
        "content_format_required"
    );

    // A legacy rich text is refused since v0.7.0 (PFI-197): no Doc is made.
    let docs_before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_pages")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_create",
            json!({"workspaceId": env.workspace_id, "title": "Legacy",
                   "content": {"format": "richtext", "value": legacy}}),
        )
        .await,
        "content_format_removed"
    );
    let docs_after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_pages")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(docs_after, docs_before);
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Legacy",
               "content": {"format": "markdown", "value": "green"}}),
    )
    .await;
    assert!(page.get("warnings").is_none(), "{page}");
    assert_eq!(page["content"], "green");
    let id = &page["id"];
    let plain = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": page["revisionNo"],
               "content": {"format": "plain", "value": "# literal\nnext"}}),
    )
    .await;
    assert_eq!(plain["content"], "\\# literal\\\nnext");

    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_save",
            json!({"docId": id, "expectedRevision": plain["revisionNo"], "content": "**bare**"})
        )
        .await,
        "content_format_required"
    );
    let empty = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": plain["revisionNo"], "content": markdown("")}),
    )
    .await;
    assert_eq!(empty["content"], "");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn file_links_use_attachment_checks_and_templates_strip_them(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let file = mcp_ok(
        &env, &token, "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "notes.txt", "contentBase64": "aGVsbG8="}),
    ).await;
    let id = &file["id"];
    let markdown_with_file = format!(
        "Notes\n\n[attachment](penfii:file/{})",
        id.as_str().unwrap()
    );
    let page = mcp_ok(
        &env, &token, "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "With a file", "content": markdown(&markdown_with_file)}),
    ).await;
    assert_eq!(page["content"], markdown_with_file);

    let fresh = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "No files", "content": markdown("Notes")}),
    )
    .await;
    let missing = format!("\n\n[attachment](penfii:file/{})", Uuid::new_v4());
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_text_edit",
            json!({"docId": fresh["id"], "expectedRevision": fresh["revisionNo"],
               "edits": [{"op": "insert_after", "find": "Notes", "text": missing}]})
        )
        .await,
        "file_unusable"
    );
    let unchanged = mcp_ok(&env, &token, "doc_get", json!({"docId": fresh["id"]})).await;
    assert_eq!(unchanged["revisionNo"], fresh["revisionNo"]);
    assert_eq!(unchanged["content"], "Notes");

    let template = mcp_ok(
        &env,
        &token,
        "doc_template_create",
        json!({"workspaceId": env.workspace_id, "fromDocId": page["id"], "name": "File template"}),
    )
    .await;
    let from_template = mcp_ok(&env, &token, "doc_create",
        json!({"workspaceId": env.workspace_id, "templateId": template["id"], "title": "From template"})).await;
    assert_eq!(from_template["content"], "Notes\n\nattachment");
}
