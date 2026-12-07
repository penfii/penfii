//! `doc_blocks_edit`: some blocks of a Doc changed in one save, against a revision, through the same Core save
//! as `doc_save`.

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read doc:read doc:write";

fn p(id: &str, text: &str) -> Value {
    json!({"id": id, "type": "paragraph", "props": {}, "children": [],
           "content": [{"type": "text", "text": text, "styles": {}}]})
}

fn ids(page: &Value) -> Vec<String> {
    fn walk(blocks: &[Value], out: &mut Vec<String>) {
        for b in blocks {
            out.push(b["id"].as_str().unwrap().to_string());
            walk(b["children"].as_array().unwrap(), out);
        }
    }
    let mut out = Vec::new();
    walk(page["content"]["blocks"].as_array().unwrap(), &mut out);
    out
}

async fn page_with(
    env: &crate::mcp_oauth::Env,
    token: &str,
    title: &str,
    blocks: Vec<Value>,
) -> Value {
    mcp_ok(
        env,
        token,
        "doc_create",
        json!({"workspaceId": env.workspace_id.to_string(), "title": title, "visibility": "WORKSPACE",
               "content": {"format": "richtext", "value": {"schema": "penfii.doc", "version": 1, "blocks": blocks}}}),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn blocks_are_inserted_replaced_and_removed_in_one_save_and_the_web_sees_the_same_page(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = page_with(
        &env,
        &token,
        "Edit blocks",
        vec![p("a", "A"), p("b", "B"), p("c", "C")],
    )
    .await;
    let id = page["id"].as_str().unwrap().to_string();

    let done = mcp_ok(
        &env,
        &token,
        "doc_blocks_edit",
        json!({"docId": id, "expectedRevision": page["revisionNo"], "operations": [
            {"op": "insert", "afterId": "a", "content": {"format": "markdown", "value": "## New heading\n\n- one\n- two"}},
            {"op": "replace", "blockId": "b", "content": {"format": "plain", "value": "B replaced"}},
            {"op": "remove", "blockId": "c"}]}),
    )
    .await;
    assert_eq!(done["response"], "summary");
    assert!(done.get("content").is_none());
    assert_eq!(done["changed"], true);
    assert_ne!(done["revisionNo"], page["revisionNo"]);
    assert_eq!(done["results"][0]["op"], "insert");
    assert_eq!(
        done["results"][0]["newBlockIds"].as_array().unwrap().len(),
        3
    );
    assert_eq!(done["results"][1]["blockId"], "b");

    // What was read back is what the web route shows, and the untouched block kept its id and place.
    let read = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["content"], read["content"]);
    let after = ids(&read);
    assert_eq!(after[0], "a");
    assert_eq!(after.len(), 5, "{after:?}");
    assert!(!after.contains(&"b".to_string()) && !after.contains(&"c".to_string()));
    let md = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "markdown"}),
    )
    .await;
    let text = md["markdown"].as_str().unwrap();
    assert!(
        text.contains("A\n\n## New heading\n\n- one\n- two\n\nB replaced"),
        "{text}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stale_revision_or_a_failing_operation_saves_nothing(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = page_with(&env, &token, "Atomic", vec![p("a", "A"), p("b", "B")]).await;
    let id = page["id"].as_str().unwrap().to_string();
    let unchanged = |read: &Value| (read["revisionNo"].clone(), read["content"].clone());
    let before = unchanged(&mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await);

    // One operation among several cannot be applied: the ones before it are not saved either.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_blocks_edit",
            json!({"docId": id, "expectedRevision": page["revisionNo"], "operations": [
            {"op": "remove", "blockId": "a"}, {"op": "remove", "blockId": "missing"}]})
        )
        .await,
        "block_not_found"
    );
    // Raw HTML in Markdown has no block form: it is refused, not turned into text.
    assert_eq!(
        mcp_err(&env, &token, "doc_blocks_edit", json!({"docId": id, "expectedRevision": page["revisionNo"], "operations": [
            {"op": "insert", "at": "end", "content": {"format": "markdown", "value": "<div>raw</div>\n\ntext"}}]})).await,
        "unsupported_markdown"
    );
    assert_eq!(
        unchanged(&mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await),
        before
    );

    // Someone saved in between: version_conflict, nothing is merged.
    let moved = mcp_ok(&env, &token, "doc_save", json!({"docId": id, "expectedRevision": page["revisionNo"],
        "content": {"format": "richtext", "value": {"schema": "penfii.doc", "version": 1, "blocks": [p("a", "A by someone"), p("b", "B")]}}})).await;
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_blocks_edit",
            json!({"docId": id, "expectedRevision": page["revisionNo"], "operations": [
            {"op": "remove", "blockId": "b"}]})
        )
        .await,
        "version_conflict"
    );
    let read = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    assert_eq!(read["revisionNo"], moved["revisionNo"]);
    assert_eq!(ids(&read), ["a", "b"]);
    // Bad operations are named, not guessed.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_blocks_edit",
            json!({"docId": id, "expectedRevision": read["revisionNo"], "operations": []})
        )
        .await,
        "invalid_arguments"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_table_goes_in_as_richtext_and_the_edit_needs_the_same_rights_as_a_save(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = page_with(&env, &token, "Rights", vec![p("a", "A")]).await;
    let id = page["id"].as_str().unwrap().to_string();
    let table = json!({"type": "table", "props": {}, "children": [],
        "content": {"type": "tableContent", "rows": [
            {"cells": [[{"type": "text", "text": "h", "styles": {}}], [{"type": "text", "text": "i", "styles": {}}]]}]}});
    let done = mcp_ok(
        &env,
        &token,
        "doc_blocks_edit",
        json!({"docId": id, "expectedRevision": page["revisionNo"], "response": "full", "operations": [
            {"op": "insert", "afterId": "a", "content": {"format": "richtext", "value": table}}]}),
    )
    .await;
    assert_eq!(done["content"]["blocks"][1]["type"], "table");
    assert_eq!(done["changed"], true);

    // Reading is not enough: the scope for writing is needed, as for doc_save.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read doc:read").await;
    assert_eq!(
        mcp_err(&env, &reader, "doc_blocks_edit", json!({"docId": id, "expectedRevision": done["revisionNo"], "operations": [{"op": "remove", "blockId": "a"}]})).await,
        "insufficient_scope"
    );
    // A person outside the Workspace does not learn the page exists.
    let stranger = token_for(&env, &env.outsider_cookie, SCOPES).await;
    assert_eq!(
        mcp_err(&env, &stranger, "doc_blocks_edit", json!({"docId": id, "expectedRevision": done["revisionNo"], "operations": [{"op": "remove", "blockId": "a"}]})).await,
        "not_found"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn richtext_array_edit_keeps_children_and_reports_saved_normalized_ids(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let mut parent = p("parent", "Before");
    parent["children"] = json!([p("child", "Keep me")]);
    let page = page_with(&env, &token, "Replace", vec![parent]).await;
    let answer = mcp_ok(
        &env,
        &token,
        "doc_blocks_edit",
        json!({
            "docId": page["id"], "expectedRevision": page["revisionNo"], "response": "full",
            "operations": [{"op": "replace", "blockId": "parent", "content": {"format": "richtext",
                "value": [p("ch!ild", "Replacement"), p("other!", "New sibling")]}}]
        }),
    )
    .await;
    let blocks = &answer["content"]["blocks"];
    assert_eq!(blocks[0]["children"][0]["id"], "child");
    assert_ne!(blocks[0]["id"], "child");
    assert_eq!(blocks[1]["id"], "other");
    assert_eq!(
        answer["results"][0]["newBlockIds"],
        json!([blocks[0]["id"], "other"])
    );
}
