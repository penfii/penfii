//! Moving the bytes of a file outside the conversation: `file_upload_start`, `file_status` and
//! `file_download_link`, and the `/v1/transfers/<secret>` address they hand out.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{self, Reply, send};
use crate::mcp_oauth::{Env, add_member, rest, setup_with, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy};

const SCOPES: &str = "workspace:read file:read file:write";

fn secret_of(url: &str) -> String {
    url.rsplit("/v1/transfers/").next().unwrap().to_string()
}

async fn put(env: &Env, secret: &str, bytes: Vec<u8>, length: Option<usize>) -> Reply {
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/v1/transfers/{secret}"))
        .header("content-length", length.unwrap_or(bytes.len()).to_string())
        .header("content-type", "application/octet-stream")
        .body(Body::from(bytes))
        .unwrap();
    send(&env.app, request).await
}

async fn get(env: &Env, secret: &str, range: Option<&str>) -> Reply {
    let mut request = Request::builder()
        .method("GET")
        .uri(format!("/v1/transfers/{secret}"));
    if let Some(range) = range {
        request = request.header("range", range);
    }
    send(&env.app, request.body(Body::empty()).unwrap()).await
}

async fn started(env: &Env, token: &str, size: usize) -> Value {
    mcp_ok(
        env,
        token,
        "file_upload_start",
        json!({"workspaceId": env.workspace_id, "filename": "report.txt", "byteSize": size}),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_larger_than_a_tool_call_goes_up_and_down_by_link_without_a_session(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let bytes: Vec<u8> = (0..300_000u32).map(|n| (n % 251) as u8).collect();

    let begun = started(&env, &token, bytes.len()).await;
    assert_eq!(begun["state"], "UPLOADING");
    assert_eq!(begun["method"], "PUT");
    let url = begun["uploadUrl"].as_str().unwrap();
    assert!(
        url.starts_with("https://penfii.test/v1/transfers/"),
        "{url}"
    );
    let secret = secret_of(url);
    let file_id = begun["id"].as_str().unwrap().to_string();

    // A size that is not the one the upload was started with is refused before any byte is read.
    assert_eq!(
        put(&env, &secret, vec![1; 10], None).await.status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        mcp_ok(&env, &token, "file_status", json!({"fileId": file_id})).await["state"],
        "UPLOADING"
    );

    // The bytes go in with no cookie and no client header: the secret is the credential.
    let done = put(&env, &secret, bytes.clone(), None).await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["id"], file_id);
    let status = mcp_ok(&env, &token, "file_status", json!({"fileId": file_id})).await;
    assert_eq!(status["state"], "AVAILABLE", "{status}");
    assert_eq!(status["byteSize"], bytes.len());

    // The same address again (an answer was lost) gives the file that was made and stores nothing new.
    let again = put(&env, &secret, bytes.clone(), None).await;
    assert_eq!(
        (again.status, &again.body["id"]),
        (StatusCode::OK, &json!(file_id))
    );

    // A download link: the whole file, a range, and a second use of the same link.
    let link = mcp_ok(
        &env,
        &token,
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    assert_eq!(link["method"], "GET");
    let download = secret_of(link["downloadUrl"].as_str().unwrap());
    let whole = get(&env, &download, None).await;
    assert_eq!(whole.status, StatusCode::OK);
    assert_eq!(whole.bytes.len(), bytes.len());
    assert_eq!(&whole.bytes[..], &bytes[..]);
    let part = get(&env, &download, Some("bytes=100-199")).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(&part.bytes[..], &bytes[100..200]);
    assert_eq!(
        get(&env, &download, None).await.status,
        StatusCode::OK,
        "a download link works more than once"
    );

    // The web upload route and the small-file tool still work as before.
    let small = mcp_ok(
        &env,
        &token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "s.txt", "contentBase64": "aGk="}),
    )
    .await;
    assert_eq!(small["state"], "AVAILABLE");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_credential_stops_when_it_expires_its_grant_is_revoked_or_its_person_leaves(
    pool: PgPool,
) {
    assert_closed_credentials(pool, false).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_completed_upload_replays_only_while_its_credential_and_file_are_live(pool: PgPool) {
    assert_closed_credentials(pool, true).await;
}

async fn begin_upload(env: &Env, token: &str, completed: bool) -> Value {
    let begun = started(env, token, 4).await;
    if completed {
        let secret = secret_of(begun["uploadUrl"].as_str().unwrap());
        assert_eq!(
            put(env, &secret, b"text".to_vec(), None).await.status,
            StatusCode::OK
        );
    }
    begun
}

async fn assert_closed_credentials(pool: PgPool, completed: bool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let secret_for = |begun: &Value| secret_of(begun["uploadUrl"].as_str().unwrap());

    // No such credential.
    assert_eq!(
        put(&env, &"0".repeat(64), vec![1; 4], None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get(&env, "nonsense", None).await.status,
        StatusCode::NOT_FOUND
    );

    // Expired.
    let begun = begin_upload(&env, &member, completed).await;
    sqlx::query("UPDATE penfii.file_transfers SET expires_at = now() - interval '1 second'")
        .execute(&env.pool)
        .await
        .unwrap();
    let late = put(&env, &secret_for(&begun), vec![1; 4], None).await;
    assert_eq!(
        (late.status, &late.body["code"]),
        (StatusCode::GONE, &json!("transfer_expired"))
    );

    // The grant is revoked: the credential goes with it.
    let begun = begin_upload(&env, &member, completed).await;
    sqlx::query("UPDATE penfii.oauth_grants SET revoked_at = now()")
        .execute(&env.pool)
        .await
        .unwrap();
    assert_eq!(
        put(&env, &secret_for(&begun), vec![1; 4], None)
            .await
            .status,
        StatusCode::GONE
    );
    sqlx::query("UPDATE penfii.oauth_grants SET revoked_at = NULL")
        .execute(&env.pool)
        .await
        .unwrap();

    // The person is no longer a member.
    let begun = begin_upload(&env, &member, completed).await;
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE user_id <> $1")
        .bind(env.owner_id)
        .execute(&env.pool)
        .await
        .unwrap();
    assert_eq!(
        put(&env, &secret_for(&begun), vec![1; 4], None)
            .await
            .status,
        StatusCode::GONE
    );

    // A deleted upload cannot be finished through its credential.
    sqlx::query("UPDATE penfii.workspace_members SET state = 'ACTIVE'")
        .execute(&env.pool)
        .await
        .unwrap();
    let begun = begin_upload(&env, &member, completed).await;
    let file_id = begun["id"].as_str().unwrap().to_string();
    // Deleting is a destructive tool (off in the standard policy), so the person does it in the web app.
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/files/{file_id}"),
        &member_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{}", removed.body);
    assert_eq!(
        put(&env, &secret_for(&begun), vec![1; 4], None)
            .await
            .status,
        StatusCode::GONE
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_is_for_a_file_the_person_may_read_and_is_checked_again_when_used(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let other_cookie = add_member(&env, "other@penfii.test", "MEMBER").await;
    let other = token_for(&env, &other_cookie, SCOPES).await;
    let begun = started(&env, &owner, 5).await;
    let id = begun["id"].as_str().unwrap().to_string();
    assert_eq!(
        put(
            &env,
            &secret_of(begun["uploadUrl"].as_str().unwrap()),
            b"hello".to_vec(),
            None
        )
        .await
        .status,
        StatusCode::OK
    );

    // Another member's loose upload is not theirs to read: no link, and the answer does not say it exists.
    assert_eq!(
        mcp_err(&env, &other, "file_download_link", json!({"fileId": id})).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(&env, &other, "file_status", json!({"fileId": id})).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "file_download_link",
            json!({"fileId": Uuid::new_v4()})
        )
        .await,
        "not_found"
    );

    // The owner's link works, then the file is removed: the same link no longer opens it.
    let link = mcp_ok(&env, &owner, "file_download_link", json!({"fileId": id})).await;
    let secret = secret_of(link["downloadUrl"].as_str().unwrap());
    assert_eq!(&get(&env, &secret, None).await.bytes[..], b"hello");
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/files/{id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{}", removed.body);
    assert_eq!(get(&env, &secret, None).await.status, StatusCode::NOT_FOUND);
    // An upload credential is not a download credential, and the other way round.
    assert_eq!(
        put(&env, &secret, b"hello".to_vec(), None).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_secret_is_kept_out_of_the_database_the_receipts_the_audit_and_the_log(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let logs = common::capture_logs();
    let begun = started(&env, &token, 6).await;
    let secret = secret_of(begun["uploadUrl"].as_str().unwrap());
    assert_eq!(
        put(&env, &secret, b"secret".to_vec(), None).await.status,
        StatusCode::OK
    );
    let link = mcp_ok(
        &env,
        &token,
        "file_download_link",
        json!({"fileId": begun["id"]}),
    )
    .await;
    let download = secret_of(link["downloadUrl"].as_str().unwrap());
    get(&env, &download, None).await;

    for table in [
        "penfii.file_transfers",
        "penfii.commands",
        "penfii.audit_entries",
        "penfii.mcp_call_log",
    ] {
        let rows: Vec<String> =
            sqlx::query_scalar(&format!("SELECT row_to_json(t)::text FROM {table} t"))
                .fetch_all(&env.pool)
                .await
                .unwrap();
        for row in &rows {
            assert!(
                !row.contains(&secret) && !row.contains(&download),
                "{table} holds a secret: {row}"
            );
            assert!(
                !row.contains("/v1/transfers/"),
                "{table} holds a transfer address"
            );
        }
    }
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'file.transfer_issued'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        audited, 2,
        "each credential issued is audited, without its secret"
    );
    let text = logs.text();
    assert!(
        !text.contains(&secret) && !text.contains(&download),
        "a secret is in the log:\n{text}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn transfer_redemption_uses_the_current_workspace_policy(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let pending = begin_upload(&env, &token, false).await;
    let pending_secret = secret_of(pending["uploadUrl"].as_str().unwrap());
    let file = begin_upload(&env, &token, true).await;
    let file_secret = secret_of(file["uploadUrl"].as_str().unwrap());
    let download = mcp_ok(
        &env,
        &token,
        "file_download_link",
        json!({"fileId": file["id"]}),
    )
    .await;
    let download_secret = secret_of(download["downloadUrl"].as_str().unwrap());

    set_policy(&env, false, false, false).await;
    for secret in [&pending_secret, &file_secret] {
        assert_eq!(
            put(&env, secret, b"text".to_vec(), None).await.status,
            StatusCode::GONE
        );
    }
    assert_eq!(
        get(&env, &download_secret, None).await.status,
        StatusCode::OK
    );

    sqlx::query(
        "UPDATE penfii.workspace_mcp_policy SET mcp_enabled = false WHERE workspace_id = $1",
    )
    .bind(env.workspace_id)
    .execute(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        get(&env, &download_secret, None).await.status,
        StatusCode::GONE
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn unavailable_database_is_a_transfer_service_error(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    env.pool.close().await;
    for reply in [
        get(&env, "unused", None).await,
        put(&env, "unused", b"text".to_vec(), None).await,
    ] {
        assert_eq!(
            (reply.status, &reply.body["code"]),
            (StatusCode::SERVICE_UNAVAILABLE, &json!("db_unavailable"))
        );
    }
}
