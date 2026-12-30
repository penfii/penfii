//! Doc activity and Doc versions say which AI app a thing was done through (PFI-281).

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{
    Env, add_member, modern_call, rest, setup, structured, token_for, token_for_client,
};

const SCOPES: &str = "doc:read doc:write";

fn markdown(text: &str) -> Value {
    json!({"format": "markdown", "value": text})
}

async fn tool(env: &Env, token: &str, name: &str, args: Value) -> Value {
    let reply = modern_call(&env.app, token, name, args).await;
    assert_ne!(
        reply.body["result"]["isError"], true,
        "{name}: {}",
        reply.body
    );
    structured(&reply).clone()
}

async fn web(env: &Env, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = uuid::Uuid::new_v4().to_string();
    let reply = rest(env, method, path, &env.owner_cookie, Some(&key), body).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

/// `(kind, via, count)` of the feed, newest first, read in pages of `limit`.
async fn feed(env: &Env, limit: usize) -> Vec<(String, Value, i64)> {
    let mut rows = Vec::new();
    let mut cursor = String::new();
    loop {
        let path = format!(
            "/v1/workspaces/{}/docs/activity?limit={limit}{cursor}",
            env.workspace_id
        );
        let page = web(env, "GET", &path, None).await;
        for item in page["items"].as_array().unwrap() {
            rows.push((
                item["kind"].as_str().unwrap().to_string(),
                item["via"].clone(),
                item["count"].as_i64().unwrap(),
            ));
        }
        match page["nextCursor"].as_str() {
            Some(next) => cursor = format!("&cursor={next}"),
            None => return rows,
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn activity_and_versions_name_the_app_and_nothing_else(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let made = tool(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Plan", "visibility": "WORKSPACE", "content": markdown("one")}),
    )
    .await;
    let doc = made["id"].as_str().unwrap().to_string();
    let mut revision = made["revisionNo"].as_i64().unwrap();
    let content = format!("/v1/docs/{doc}/content");
    // Two saves by the app, two on the web, one by the app: three rows, by where they were done.
    for (n, through_app) in [true, true, false, false, true].into_iter().enumerate() {
        let text = format!("text {n}");
        let saved = if through_app {
            tool(
                &env,
                &token,
                "doc_save",
                json!({"docId": doc, "expectedRevision": revision, "content": markdown(&text)}),
            )
            .await
        } else {
            web(
                &env,
                "PUT",
                &content,
                Some(json!({"expectedRevisionNo": revision, "title": "Plan", "contentMd": text})),
            )
            .await
        };
        revision = saved["revisionNo"].as_i64().unwrap();
    }
    tool(
        &env,
        &token,
        "doc_comment_create",
        json!({"docId": doc, "body": markdown("looks good")}),
    )
    .await;
    web(
        &env,
        "POST",
        &format!("/v1/docs/{doc}/comments"),
        Some(json!({"bodyMd": "from the web"})),
    )
    .await;
    tool(
        &env,
        &token,
        "doc_version_create",
        json!({"docId": doc, "expectedRevision": revision}),
    )
    .await;

    let whole = feed(&env, 50).await;
    let app = whole.last().unwrap().1.clone();
    assert!(app.is_string(), "the app made the page: {whole:?}");
    let row = |kind: &str, via: &Value, count| (kind.to_string(), via.clone(), count);
    assert_eq!(
        whole,
        vec![
            row("VERSION", &app, 1),
            row("COMMENTED", &Value::Null, 1),
            row("COMMENTED", &app, 1),
            row("EDITED", &app, 1),
            row("EDITED", &Value::Null, 2),
            row("EDITED", &app, 2),
            row("CREATED", &app, 1),
        ]
    );
    // Page boundaries lose no row and repeat none.
    for limit in [1, 2, 3] {
        assert_eq!(feed(&env, limit).await, whole, "pages of {limit}");
    }
    // The MCP read is the same list.
    let listed = tool(
        &env,
        &token,
        "doc_activity_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    assert_eq!(listed["items"][0]["via"], app);

    // A restore keeps the page as it was as a Version of its own: the app that restores made that one.
    let saved = web(
        &env,
        "PUT",
        &content,
        Some(json!({"expectedRevisionNo": revision, "title": "Plan", "contentMd": "by hand"})),
    )
    .await;
    let revision = saved["revisionNo"].as_i64().unwrap();
    tool(
        &env,
        &token,
        "doc_version_restore",
        json!({"docId": doc, "versionNo": 1, "expectedRevision": revision}),
    )
    .await;
    let saved = web(&env, "GET", &format!("/v1/docs/{doc}"), None).await;
    web(&env, "PUT", &content, Some(json!({"expectedRevisionNo": saved["revisionNo"], "title": "Plan", "contentMd": "by hand again"}))).await;
    let saved = web(&env, "GET", &format!("/v1/docs/{doc}"), None).await;
    web(
        &env,
        "POST",
        &format!("/v1/docs/{doc}/versions"),
        Some(json!({"expectedRevisionNo": saved["revisionNo"]})),
    )
    .await;
    let versions = web(&env, "GET", &format!("/v1/docs/{doc}/versions"), None).await;
    let via: Vec<Value> = versions["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["via"].clone())
        .collect();
    assert_eq!(
        via,
        vec![Value::Null, app.clone(), app.clone()],
        "{versions}"
    );
    let one = web(&env, "GET", &format!("/v1/docs/{doc}/versions/1"), None).await;
    assert_eq!(one["via"], app, "{one}");
    for answer in [&versions, &listed] {
        let text = answer.to_string();
        assert!(
            !text.contains("grantId") && !text.contains("clientPk") && !text.contains("commandId"),
            "{text}"
        );
    }

    // A person who cannot read the page sees neither.
    sqlx::query("UPDATE penfii.doc_pages SET visibility = 'RESTRICTED'")
        .execute(&env.pool)
        .await
        .unwrap();
    let other = add_member(&env, "other@penfii.test", "MEMBER").await;
    let path = format!("/v1/workspaces/{}/docs/activity", env.workspace_id);
    let theirs = rest(&env, "GET", &path, &other, None, None).await;
    assert_eq!(theirs.body["items"], json!([]), "{}", theirs.body);
    let path = format!("/v1/docs/{doc}/versions");
    let theirs = rest(&env, "GET", &path, &other, None, None).await;
    assert_eq!(theirs.status, StatusCode::NOT_FOUND, "{}", theirs.body);

    // Once the call log is gone the feed still answers, without an app; a Version keeps its app's name (PFI-356).
    sqlx::query("DELETE FROM penfii.mcp_call_log")
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(feed(&env, 50).await.iter().all(|row| row.1.is_null()));
    let versions = web(&env, "GET", &format!("/v1/docs/{doc}/versions"), None).await;
    let kept: Vec<Value> = versions["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["via"].clone())
        .collect();
    assert_eq!(kept, via, "{versions}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_apps_of_one_person_are_rows_of_their_own(pool: PgPool) {
    let env = setup(pool).await;
    let first = token_for(&env, &env.owner_cookie, SCOPES).await;
    let second = token_for_client(
        &env,
        &env.owner_cookie,
        "https://second.example/client.json",
        "Second App",
        SCOPES,
    )
    .await;
    let made = tool(
        &env,
        &first,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Plan", "visibility": "WORKSPACE", "content": markdown("one")}),
    )
    .await;
    let doc = made["id"].as_str().unwrap().to_string();
    let mut revision = made["revisionNo"].as_i64().unwrap();
    // One person, one page, well inside 30 minutes: two saves by one app, three by the other, one by the first again.
    let saves = [&first, &first, &second, &second, &second, &first];
    for (n, token) in saves.into_iter().enumerate() {
        let saved = tool(
            &env,
            token,
            "doc_save",
            json!({"docId": doc, "expectedRevision": revision, "content": markdown(&format!("text {n}"))}),
        )
        .await;
        revision = saved["revisionNo"].as_i64().unwrap();
    }

    let row = |kind: &str, via: &str, count| (kind.to_string(), json!(via), count);
    let expected = vec![
        row("EDITED", "Test Client", 1),
        row("EDITED", "Second App", 3),
        row("EDITED", "Test Client", 2),
        row("CREATED", "Test Client", 1),
    ];
    assert_eq!(feed(&env, 50).await, expected);
    assert_eq!(feed(&env, 1).await, expected, "pages of 1");
}
