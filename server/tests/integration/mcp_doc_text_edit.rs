//! Revision-checked editing of the caller's Markdown through the MCP transport.

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{Env, modern_call, setup, structured, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read doc:read doc:write";

async fn create(env: &Env, token: &str, text: &Value) -> Value {
    mcp_ok(
        env,
        token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Edit me",
               "content": {"format": "markdown", "value": text}}),
    )
    .await
}

async fn read(env: &Env, token: &str, id: &Value) -> Value {
    mcp_ok(env, token, "doc_get", json!({"docId": id})).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mcp_applies_the_shared_write_fixtures(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let mut covered = 0;
    for case in &crate::common::write_fixtures::cases("mcp_doc_text_edit") {
        covered += 1;
        let request = &case["request"];
        let expect = &case["expect"];
        let page = create(&env, &token, &request["currentText"]).await;
        let id = &page["id"];
        let fixture_expected = request["expectedRevision"].as_i64().unwrap();
        let fixture_current = request["currentRevision"]
            .as_i64()
            .unwrap_or(fixture_expected);
        let current = page["revisionNo"].as_i64().unwrap();
        let reply = modern_call(
            &env.app,
            &token,
            "doc_text_edit",
            json!({"docId": id, "expectedRevision": current + fixture_expected - fixture_current,
                   "edits": request["edits"]}),
        )
        .await;
        let result = structured(&reply);
        let after = read(&env, &token, id).await;
        if let Some(code) = expect["code"].as_str() {
            assert_eq!(result["error"]["code"], code, "{case}: {result}");
            if let Some(matches) = expect.get("matches") {
                assert_eq!(&result["error"]["details"]["matches"], matches);
            }
            if code == "version_conflict" {
                assert_eq!(result["error"]["details"]["currentRevision"], current);
            }
            assert_eq!(after["content"], request["currentText"], "{case}");
            assert_eq!(after["revisionNo"], current, "{case}");
        } else {
            assert_eq!(result["id"], *id, "{case}: {result}");
            assert_eq!(result["revisionNo"], current + 1);
            assert_eq!(after["revisionNo"], result["revisionNo"]);
            assert_eq!(after["content"], expect["storedBody"]);
            assert_eq!(result["changed"], json!([{"start": 0, "end": 5}]));
            assert_eq!(
                result["contentHash"],
                penfii_core::markdown_migration::sha256_hex(after["content"].as_str().unwrap())
            );
        }
    }
    assert_eq!(covered, 4);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn failure_after_a_successful_operation_preserves_the_revision(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    // This literal placeholder is inside code so it can be stored without a viewer token.
    let text = json!("hello `[restricted](penfii:restricted/sample_token)`");
    let page = create(&env, &token, &text).await;
    let id = &page["id"];
    let reply = modern_call(
        &env.app,
        &token,
        "doc_text_edit",
        json!({"docId": id, "expectedRevision": page["revisionNo"], "edits": [
            {"op": "replace", "find": "hello", "with": "goodbye"},
            {"op": "replace", "find": "sample_token", "with": "cut"}
        ]}),
    )
    .await;
    let error = &structured(&reply)["error"];
    assert_eq!(error["code"], "edit_touches_restricted");
    assert_eq!(error["details"]["index"], 1);
    assert!(!error.to_string().contains("sample_token"));

    let after = read(&env, &token, id).await;
    assert_eq!(after["content"], text);
    assert_eq!(after["revisionNo"], page["revisionNo"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn concurrent_calls_at_one_revision_save_only_one_edit(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = create(&env, &token, &json!("one")).await;
    let id = &page["id"];
    let args = |with: &str| {
        json!({"docId": id, "expectedRevision": page["revisionNo"],
               "edits": [{"op": "replace", "find": "one", "with": with}]})
    };
    let (left, right) = tokio::join!(
        modern_call(&env.app, &token, "doc_text_edit", args("left")),
        modern_call(&env.app, &token, "doc_text_edit", args("right")),
    );
    let results = [structured(&left), structured(&right)];
    let after = read(&env, &token, id).await;
    assert_eq!(
        after["revisionNo"],
        page["revisionNo"].as_i64().unwrap() + 1
    );
    for (body, result) in ["left", "right"].into_iter().zip(results) {
        if after["content"] == body {
            assert_eq!(result["revisionNo"], after["revisionNo"]);
        } else {
            assert_eq!(result["error"]["code"], "version_conflict");
            assert_eq!(
                result["error"]["details"]["currentRevision"],
                after["revisionNo"]
            );
        }
    }
    assert!(["left", "right"].contains(&after["content"].as_str().unwrap()));
    let reader = token_for(&env, &env.owner_cookie, "workspace:read doc:read").await;
    assert_eq!(
        mcp_err(&env, &reader, "doc_text_edit", args("again")).await,
        "insufficient_scope"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn edits_keep_hidden_references_and_versions_restore_their_stored_links(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (editor, editor_id) = editor(&env).await;
    let target = mcp_ok(
        &env, &owner, "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Hidden title", "visibility": "RESTRICTED"}),
    ).await;
    let target_id = target["id"].as_str().unwrap();
    let raw = format!("Start [doc](penfii:doc/{target_id}) end.");
    let page = mcp_ok(&env, &owner, "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Shared", "content": {"format": "markdown", "value": raw},
            "participants": [{"userId": editor_id, "role": "EDITOR"}]})).await;
    let id = &page["id"];
    let view = read(&env, &editor, id).await;
    let masked = view["content"].as_str().unwrap();
    assert!(masked.starts_with("Start [restricted](penfii:restricted/"));
    assert!(!view.to_string().contains(target_id));
    assert!(!view.to_string().contains("Hidden title"));
    let opaque = masked
        .split("penfii:restricted/")
        .nth(1)
        .unwrap()
        .split(')')
        .next()
        .unwrap();
    let version = mcp_ok(
        &env,
        &owner,
        "doc_version_create",
        json!({"docId": id, "expectedRevision": view["revisionNo"]}),
    )
    .await;

    assert_eq!(
        mcp_err(
            &env,
            &editor,
            "doc_text_edit",
            json!({"docId": id, "expectedRevision": view["revisionNo"],
            "edits": [{"op": "replace", "find": opaque, "with": "forged"}]})
        )
        .await,
        "edit_touches_restricted"
    );
    assert_eq!(
        read(&env, &editor, id).await["revisionNo"],
        view["revisionNo"]
    );

    let saved = mcp_ok(
        &env,
        &editor,
        "doc_text_edit",
        json!({"docId": id, "expectedRevision": view["revisionNo"],
        "edits": [{"op": "replace", "find": "Start", "with": "Changed"}]}),
    )
    .await;
    assert_eq!(saved["changed"], json!([{"start": 0, "end": 7}]));
    assert_eq!(
        read(&env, &owner, id).await["content"],
        raw.replace("Start", "Changed")
    );
    let after = read(&env, &editor, id).await;
    assert_ne!(after["content"], view["content"]);
    assert!(!after.to_string().contains(target_id));
    assert_eq!(
        saved["contentHash"],
        penfii_core::markdown_migration::sha256_hex(after["content"].as_str().unwrap())
    );

    let frozen_view = mcp_ok(
        &env,
        &editor,
        "doc_version_get",
        json!({"docId": id, "versionNo": version["versionNo"]}),
    )
    .await;
    assert!(
        frozen_view["content"]
            .as_str()
            .unwrap()
            .contains("penfii:restricted/")
    );
    let restored = mcp_ok(
        &env,
        &editor,
        "doc_version_restore",
        json!({"docId": id,
        "versionNo": version["versionNo"], "expectedRevision": after["revisionNo"]}),
    )
    .await;
    assert!(!restored.to_string().contains(target_id));
    assert_eq!(read(&env, &owner, id).await["content"], raw);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_comment_edit_preserves_restricted_links_with_expected_version(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (editor, _) = editor(&env).await;
    let target = create(&env, &owner, &json!("Target")).await;
    let page = create(&env, &owner, &json!("Discussion")).await;
    let id = &page["id"];
    let target_id = target["id"].as_str().unwrap();
    let comment = mcp_ok(
        &env, &editor, "doc_comment_create",
        json!({"docId": id, "body": {"format": "markdown", "value": format!("See [doc](penfii:doc/{target_id}).")}}),
    ).await;
    mcp_ok(
        &env,
        &owner,
        "doc_set_visibility",
        json!({"docId": target_id, "visibility": "RESTRICTED"}),
    )
    .await;
    let list = mcp_ok(&env, &editor, "doc_comment_list", json!({"docId": id})).await;
    let masked = list["items"][0]["body"].as_str().unwrap();
    assert!(masked.contains("penfii:restricted/"));
    assert!(!masked.contains(target_id));
    let mut args = json!({"docId": id, "commentId": comment["id"],
        "body": {"format": "markdown", "value": masked.replace("See", "Read")}});
    assert_eq!(
        mcp_err(&env, &editor, "doc_comment_edit", args.clone()).await,
        "restricted_token_invalid"
    );
    args["expectedVersion"] = list["items"][0]["version"].clone();
    let saved = mcp_ok(&env, &editor, "doc_comment_edit", args.clone()).await;
    assert_eq!(
        saved["version"],
        args["expectedVersion"].as_i64().unwrap() + 1
    );
    assert!(!saved.to_string().contains(target_id));
    assert_eq!(
        mcp_err(&env, &editor, "doc_comment_edit", args).await,
        "version_conflict"
    );
    let read_by_owner = mcp_ok(&env, &owner, "doc_comment_list", json!({"docId": id})).await;
    assert_eq!(
        read_by_owner["items"][0]["body"],
        format!("Read [doc](penfii:doc/{target_id}).")
    );
}

async fn editor(env: &Env) -> (String, uuid::Uuid) {
    let email = "qa-doc-editor@penfii.test";
    let cookie = crate::mcp_oauth::add_member(env, email, "MEMBER").await;
    let id = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key=$1")
        .bind(email)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    (token_for(env, &cookie, SCOPES).await, id)
}
