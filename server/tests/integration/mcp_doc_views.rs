use serde_json::json;
use sqlx::PgPool;

use crate::mcp_oauth::{modern_call, setup, structured, token_for};
use crate::mcp_support::mcp_ok;

const SCOPES: &str = "workspace:read doc:read doc:write";

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn reads_offer_exact_markdown_or_metadata_and_retired_shapes_offer_hints(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let text = "## 한글\r\n\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |  \r\n";
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Views",
               "content": {"format": "markdown", "value": text}}),
    )
    .await;
    let id = &created["id"];
    let default = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    let explicit = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "markdown"}),
    )
    .await;
    assert_eq!(default, explicit);
    assert_eq!(default["content"], text);
    assert_eq!(default["format"], "markdown");
    assert_eq!(default["contentVersion"], 2);
    assert!(default.get("contentMd").is_none());
    let metadata = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "metadata"}),
    )
    .await;
    let mut expected = default.clone();
    let fields = expected.as_object_mut().unwrap();
    for key in ["content", "format", "contentVersion"] {
        fields.remove(key);
    }
    expected["representation"] = json!("metadata");
    assert_eq!(metadata, expected);

    for representation in ["richtext", "block"] {
        let reply = modern_call(
            &env.app,
            &token,
            "doc_get",
            json!({"docId": id, "representation": representation}),
        )
        .await;
        let error = &structured(&reply)["error"];
        assert_eq!(error["code"], "representation_removed");
        assert!(error["hint"].as_str().unwrap().contains("markdown"));
    }
    let reply = modern_call(
        &env.app,
        &token,
        "doc_blocks_edit",
        json!({"docId": id, "expectedRevision": default["revisionNo"],
               "operations": [{"op": "remove", "blockId": "old"}]}),
    )
    .await;
    let error = &structured(&reply)["error"];
    assert_eq!(error["code"], "tool_replaced");
    assert!(error["hint"].as_str().unwrap().contains("doc_text_edit"));
    assert_eq!(
        mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await,
        default
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn create_and_save_summaries_keep_revision_and_retry_metadata(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let args = json!({"workspaceId": env.workspace_id, "title": "Summary",
                      "content": {"format": "plain", "value": "# literal"},
                      "idempotencyKey": "create-summary", "response": "summary"});
    let created = mcp_ok(&env, &token, "doc_create", args.clone()).await;
    assert_eq!(created, mcp_ok(&env, &token, "doc_create", args).await);
    assert_eq!(created["createdRevisionNo"], created["revisionNo"]);
    assert_eq!(created["response"], "summary");
    assert_eq!(created["changed"], true);
    assert!(created.get("content").is_none());

    let args = json!({"docId": created["id"], "expectedRevision": created["revisionNo"],
                      "content": {"format": "plain", "value": "# literal"}, "response": "summary"});
    let same = mcp_ok(&env, &token, "doc_save", args).await;
    assert_eq!(same["revisionNo"], created["revisionNo"]);
    assert_eq!(same["changed"], false);
    assert_eq!(same["warnings"], json!([]));
    assert!(same.get("content").is_none());
}
