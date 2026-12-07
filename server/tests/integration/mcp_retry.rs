//! A retried MCP call after a lost answer: no second page or comment, a clear conflict for a different
//! request under the same key, access checked again at the retry, and no text of the request kept in the
//! receipt.

use serde_json::json;
use sqlx::PgPool;

use crate::mcp_oauth::{rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write doc:read doc:write";

async fn pages_titled(pool: &PgPool, title: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_pages WHERE title = $1 AND deleted_at IS NULL",
    )
    .bind(title)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_create_with_a_key_makes_one_page_whatever_the_retries(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let args = |title: &str, key: &str| {
        json!({"workspaceId": ws, "title": title, "visibility": "WORKSPACE",
               "content": {"format": "markdown", "value": "hello"}, "idempotencyKey": key})
    };

    let first = mcp_ok(&env, &token, "doc_create", args("Retry doc", "doc-1")).await;
    let again = mcp_ok(&env, &token, "doc_create", args("Retry doc", "doc-1")).await;
    assert_eq!(
        again["id"], first["id"],
        "the retry finds the page that was made"
    );
    assert_eq!(again["createdRevisionNo"], first["createdRevisionNo"]);
    assert_eq!(pages_titled(&env.pool, "Retry doc").await, 1);

    // Another key is another piece of work.
    let other = mcp_ok(&env, &token, "doc_create", args("Retry doc", "doc-2")).await;
    assert_ne!(other["id"], first["id"]);
    assert_eq!(pages_titled(&env.pool, "Retry doc").await, 2);

    // The same key with another request is refused, and makes nothing.
    assert_eq!(
        mcp_err(&env, &token, "doc_create", args("Another title", "doc-1")).await,
        "idempotency_conflict"
    );
    assert_eq!(pages_titled(&env.pool, "Another title").await, 0);

    // Without a key every call makes a page (existing behaviour).
    let plain = json!({"workspaceId": ws, "title": "No key", "visibility": "WORKSPACE"});
    mcp_ok(&env, &token, "doc_create", plain.clone()).await;
    mcp_ok(&env, &token, "doc_create", plain).await;
    assert_eq!(pages_titled(&env.pool, "No key").await, 2);

    // A later edit by someone else is what the retry shows, with the revision it was created at.
    let doc_id = first["id"].as_str().unwrap().to_string();
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": first["revisionNo"],
               "content": {"format": "markdown", "value": "edited by someone"}}),
    )
    .await;
    let after = mcp_ok(&env, &token, "doc_create", args("Retry doc", "doc-1")).await;
    assert_eq!(after["id"], first["id"]);
    assert_eq!(after["revisionNo"], saved["revisionNo"]);
    assert_eq!(after["createdRevisionNo"], first["createdRevisionNo"]);
    assert_ne!(after["revisionNo"], after["createdRevisionNo"]);

    // The receipt holds no text of the page.
    let receipts: Vec<String> =
        sqlx::query_scalar("SELECT row_to_json(c)::text FROM penfii.commands c")
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert!(
        receipts
            .iter()
            .all(|r| !r.contains("hello") && !r.contains("edited by someone"))
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_comment_create_with_a_key_writes_one_comment_and_keeps_no_text(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let doc = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Commented", "visibility": "WORKSPACE"}),
    )
    .await;
    let doc_id = doc["id"].as_str().unwrap().to_string();
    let say = |text: &str, key: &str| json!({"docId": doc_id, "body": {"format": "plain", "value": text}, "idempotencyKey": key});

    let first = mcp_ok(
        &env,
        &token,
        "doc_comment_create",
        say("secret comment text 1", "c-1"),
    )
    .await;
    let again = mcp_ok(
        &env,
        &token,
        "doc_comment_create",
        say("secret comment text 1", "c-1"),
    )
    .await;
    assert_eq!(again["id"], first["id"]);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_comments")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_comment_create",
            say("different text", "c-1")
        )
        .await,
        "idempotency_conflict"
    );
    mcp_ok(
        &env,
        &token,
        "doc_comment_create",
        say("secret comment text 1", "c-2"),
    )
    .await;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_comments")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(count, 2);
    let receipts: Vec<String> =
        sqlx::query_scalar("SELECT row_to_json(c)::text FROM penfii.commands c")
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert!(receipts.iter().all(|r| !r.contains("secret comment text")));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_comment_with_a_key_writes_one_comment_and_access_is_checked_again(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Retry project", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ticket = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project, "title": "Retry me", "idempotencyKey": "t-1"}),
    )
    .await;
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let say = |text: &str, key: &str| json!({"ticketId": ticket_id, "body": {"format": "plain", "value": text}, "idempotencyKey": key});

    let first = mcp_ok(
        &env,
        &token,
        "ticket_comment",
        say("ticket secret text", "k-1"),
    )
    .await;
    let again = mcp_ok(
        &env,
        &token,
        "ticket_comment",
        say("ticket secret text", "k-1"),
    )
    .await;
    assert_eq!(again["id"], first["id"]);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(
        mcp_err(&env, &token, "ticket_comment", say("other text", "k-1")).await,
        "idempotency_conflict"
    );
    // The retry answers from the person's current access, not from the old receipt: the Ticket is gone.
    rest(
        &env,
        "POST",
        &format!("/v1/tickets/{ticket_id}/commands/trash"),
        &env.owner_cookie,
        Some("trash-1"),
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_comment",
            say("ticket secret text", "k-1")
        )
        .await,
        "not_found"
    );
    let receipts: Vec<String> =
        sqlx::query_scalar("SELECT row_to_json(c)::text FROM penfii.commands c")
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert!(receipts.iter().all(|r| !r.contains("ticket secret text")));
}
