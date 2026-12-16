//! Moving the bytes of a file outside the conversation: `file_upload_start`, `file_status` and
//! `file_download_link`, and the `/v1/transfers/<secret>` address they hand out.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{self, Reply, send};
use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, rest, setup_with, structured, token_for,
};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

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

/// A file attached to a message is read by `file_download_link` with the `fileId` the message lists, by the people who may read
/// the conversation and only while they may: the same right as the web's attachment download, decided again on every use.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_opens_a_file_attached_to_a_message_only_for_those_who_may_read_it(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let owner = token_for(
        &env,
        &env.owner_cookie,
        &format!("{SCOPES} conversation:read conversation:write"),
    )
    .await;
    let reader_cookie = add_member(&env, "rae@penfii.test", "MEMBER").await;
    let reader = token_for(&env, &reader_cookie, SCOPES).await;
    let outsider_cookie = add_member(&env, "oz@penfii.test", "MEMBER").await;
    let outsider = token_for(&env, &outsider_cookie, SCOPES).await;
    let reader_id = rest(&env, "GET", "/v1/me", &reader_cookie, None, None)
        .await
        .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let channel = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/channels", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "private-files", "visibility": "PRIVATE", "teamId": null, "projectId": null})),
    )
    .await;
    assert!(channel.status.is_success(), "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap().to_string();
    let conversation = channel.body["conversationId"]
        .as_str()
        .unwrap_or(&channel_id)
        .to_string();
    let added = rest(
        &env,
        "PUT",
        &format!("/v1/channels/{channel_id}/members/{reader_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(added.status.is_success(), "{}", added.body);

    // A file bigger than the inline limit, sent by link, then attached to a message.
    let bytes: Vec<u8> = (0..300_000u32).map(|n| (n % 241) as u8).collect();
    let begun = started(&env, &owner, bytes.len()).await;
    let file_id = begun["id"].as_str().unwrap().to_string();
    assert_eq!(
        put(
            &env,
            &secret_of(begun["uploadUrl"].as_str().unwrap()),
            bytes.clone(),
            None
        )
        .await
        .status,
        StatusCode::OK
    );
    let sent = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": conversation, "body": {"format": "plain", "value": "the report"}, "fileIds": [file_id]}),
    )
    .await;
    let attachment_id = sent["attachments"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(
        sent["attachments"][0]["fileId"], file_id,
        "the message lists the fileId"
    );
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "attachment_download",
            json!({"attachmentId": attachment_id})
        )
        .await,
        "file_too_large",
        "the inline read refuses a file over the limit"
    );

    // The sender, who uploaded it, and a reader of the channel get a link; an outsider does not, and learns nothing.
    for token in [&owner, &reader] {
        let link = mcp_ok(
            &env,
            token,
            "file_download_link",
            json!({"fileId": file_id}),
        )
        .await;
        let secret = secret_of(link["downloadUrl"].as_str().unwrap());
        assert_eq!(get(&env, &secret, None).await.bytes, bytes);
        assert_eq!(
            get(&env, &secret, Some("bytes=10-19")).await.bytes,
            bytes[10..20]
        );
    }
    assert_eq!(
        mcp_err(
            &env,
            &outsider,
            "file_download_link",
            json!({"fileId": file_id})
        )
        .await,
        "not_found"
    );
    // The web's attachment download gives the same bytes to the same people and refuses the same outsider.
    let web = rest(
        &env,
        "GET",
        &format!("/v1/attachments/{attachment_id}/content"),
        &reader_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.bytes, bytes);
    let web_outsider = rest(
        &env,
        "GET",
        &format!("/v1/attachments/{attachment_id}/content"),
        &outsider_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web_outsider.status, StatusCode::NOT_FOUND);

    // A link already issued stops when the reader loses the channel.
    let link = mcp_ok(
        &env,
        &reader,
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    let secret = secret_of(link["downloadUrl"].as_str().unwrap());
    assert_eq!(get(&env, &secret, None).await.status, StatusCode::OK);
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/channels/{channel_id}/members/{reader_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{}", removed.body);
    assert_eq!(get(&env, &secret, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        mcp_err(
            &env,
            &reader,
            "file_download_link",
            json!({"fileId": file_id})
        )
        .await,
        "not_found"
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

// --- file_download_link for every place a file can be attached (PFI-113b review, note 2) ---------------------------

const ALL_SCOPES: &str = "workspace:read member:read file:read file:write ticket:read ticket:write project:read project:write doc:read doc:write conversation:read conversation:write";

/// A small file made by `person`, not yet attached anywhere.
async fn small_file(env: &Env, token: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    let made = mcp_ok(
        env,
        token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "note.txt",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(bytes)}),
    )
    .await;
    made["id"].as_str().unwrap().to_string()
}

/// The bytes the link serves to `token`, or the code the link answers instead.
async fn download(env: &Env, token: &str, file_id: &str) -> Result<Vec<u8>, String> {
    let reply = modern_call(
        &env.app,
        token,
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    if reply.body["result"]["isError"] == true {
        return Err(error_code(&reply).to_string());
    }
    let url = structured(&reply)["downloadUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let served = get(env, &secret_of(&url), None).await;
    assert_eq!(served.status, StatusCode::OK, "{:?}", served.body);
    Ok(served.bytes)
}

async fn download_after(env: &Env, token: &str, url_secret: &str) -> StatusCode {
    let _ = token;
    get(env, url_secret, None).await.status
}

struct Cast {
    owner: String,
    reader: String,
    reader_id: Uuid,
    reader_cookie: String,
    outsider: String,
}

async fn cast(env: &Env) -> Cast {
    let owner = token_for(env, &env.owner_cookie, ALL_SCOPES).await;
    let reader_cookie = add_member(env, "rae@penfii.test", "MEMBER").await;
    let reader = token_for(env, &reader_cookie, ALL_SCOPES).await;
    let outsider_cookie = add_member(env, "oz@penfii.test", "MEMBER").await;
    let outsider = token_for(env, &outsider_cookie, ALL_SCOPES).await;
    Cast {
        owner,
        reader,
        reader_id: user_id(env, "rae@penfii.test").await,
        reader_cookie,
        outsider,
    }
}

async fn set_state(env: &Env, file_id: &str, state: &str) {
    sqlx::query("UPDATE penfii.files SET state = $2 WHERE id = $1")
        .bind(Uuid::parse_str(file_id).unwrap())
        .bind(state)
        .execute(&env.pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_for_a_ticket_file_follows_who_may_read_the_ticket_and_its_archive_and_trash(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let who = cast(&env).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Files", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let grant = |role: &'static str| {
        let (env, project, reader) = (&env, project.clone(), who.reader_id);
        async move {
            let reply = rest(
                env,
                "PUT",
                &format!("/v1/projects/{project}/grants/{reader}"),
                &env.owner_cookie,
                Some(&format!("grant-{reader}-{role}")),
                Some(json!({"role": role})),
            )
            .await;
            assert_eq!(reply.status, StatusCode::NO_CONTENT, "{:?}", reply.body);
        }
    };
    let ticket = mcp_ok(
        &env,
        &who.owner,
        "ticket_create",
        json!({"projectId": project, "title": "With a file"}),
    )
    .await;
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let bytes = b"the ticket file".to_vec();
    let file_id = small_file(&env, &who.owner, &bytes).await;
    mcp_ok(
        &env,
        &who.owner,
        "ticket_attachment_add",
        json!({"ticketId": ticket_id, "fileId": file_id}),
    )
    .await;

    // Nobody but the author, who attached it, can read it yet: the Project has no grant for the reader.
    assert_eq!(download(&env, &who.owner, &file_id).await.unwrap(), bytes);
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into())
    );
    grant("EDITOR").await;
    assert_eq!(download(&env, &who.reader, &file_id).await.unwrap(), bytes);
    assert_eq!(
        download(&env, &who.outsider, &file_id).await,
        Err("not_found".into()),
        "a member with no right to the Project"
    );
    // The web's attachment route gives the same answer to the same people, here and after each change below.
    let attachment_id: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.ticket_attachments WHERE file_id = $1")
            .bind(Uuid::parse_str(&file_id).unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    let web = |cookie: String| {
        let (env, attachment_id) = (&env, attachment_id);
        async move {
            rest(
                env,
                "GET",
                &format!("/v1/attachments/{attachment_id}/content"),
                &cookie,
                None,
                None,
            )
            .await
            .status
        }
    };
    assert_eq!(web(who.reader_cookie.clone()).await, StatusCode::OK);

    // An archived Ticket is still readable (as on the web); one in the trash is for nobody, its author included.
    mcp_ok(
        &env,
        &who.owner,
        "ticket_archive",
        json!({"ticketId": ticket_id}),
    )
    .await;
    assert_eq!(
        download(&env, &who.reader, &file_id).await.unwrap(),
        bytes,
        "archived"
    );
    assert_eq!(
        web(who.reader_cookie.clone()).await,
        StatusCode::OK,
        "the web agrees: archived"
    );
    mcp_ok(
        &env,
        &who.owner,
        "ticket_unarchive",
        json!({"ticketId": ticket_id}),
    )
    .await;
    mcp_ok(
        &env,
        &who.owner,
        "ticket_trash",
        json!({"ticketId": ticket_id}),
    )
    .await;
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into()),
        "trashed"
    );
    assert_eq!(
        web(who.reader_cookie.clone()).await,
        StatusCode::NOT_FOUND,
        "the web agrees: trashed"
    );
    assert_eq!(
        download(&env, &who.owner, &file_id).await,
        Err("not_found".into()),
        "trashed, for its author too"
    );
    mcp_ok(
        &env,
        &who.owner,
        "ticket_restore_from_trash",
        json!({"ticketId": ticket_id}),
    )
    .await;
    assert_eq!(
        download(&env, &who.reader, &file_id).await.unwrap(),
        bytes,
        "restored"
    );

    // A link made while the reader could read is checked again each time it is opened.
    let link = mcp_ok(
        &env,
        &who.reader,
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    let secret = secret_of(link["downloadUrl"].as_str().unwrap());
    assert_eq!(
        download_after(&env, &who.reader, &secret).await,
        StatusCode::OK
    );
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/projects/{project}/grants/{}", who.reader_id),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{:?}", removed.body);
    assert_eq!(
        download_after(&env, &who.reader, &secret).await,
        StatusCode::NOT_FOUND,
        "the link of a person who lost the Project"
    );
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into())
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_for_a_doc_comment_file_follows_the_rights_on_the_doc(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let who = cast(&env).await;
    let page = mcp_ok(
        &env,
        &who.owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Restricted", "visibility": "RESTRICTED",
               "content": {"format": "markdown", "value": "x"},
               "participants": [{"userId": env.owner_id, "role": "MANAGER"}, {"userId": who.reader_id, "role": "VIEWER"}]}),
    )
    .await;
    let doc_id = page["id"].as_str().unwrap().to_string();
    let bytes = b"the comment file".to_vec();
    let file_id = small_file(&env, &who.owner, &bytes).await;
    mcp_ok(
        &env,
        &who.owner,
        "doc_comment_create",
        json!({"docId": doc_id, "body": {"format": "plain", "value": "see the file"}, "fileIds": [file_id]}),
    )
    .await;
    assert_eq!(download(&env, &who.owner, &file_id).await.unwrap(), bytes);
    assert_eq!(
        download(&env, &who.reader, &file_id).await.unwrap(),
        bytes,
        "a participant"
    );
    assert_eq!(
        download(&env, &who.outsider, &file_id).await,
        Err("not_found".into()),
        "a member who is not a participant of a RESTRICTED Doc"
    );
    let link = mcp_ok(
        &env,
        &who.reader,
        "file_download_link",
        json!({"fileId": file_id}),
    )
    .await;
    let secret = secret_of(link["downloadUrl"].as_str().unwrap());
    assert_eq!(
        download_after(&env, &who.reader, &secret).await,
        StatusCode::OK
    );

    // The reader is taken off the page: the old link and a new one are refused.
    mcp_ok(
        &env,
        &who.owner,
        "doc_set_participants",
        json!({"docId": doc_id, "participants": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    assert_eq!(
        download_after(&env, &who.reader, &secret).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into())
    );
    assert_eq!(download(&env, &who.owner, &file_id).await.unwrap(), bytes);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_for_a_file_in_two_places_is_open_where_one_of_them_is_readable_and_states_close_it(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let who = cast(&env).await;
    // Place one: a message in a private channel the reader is not in.
    let channel = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/channels", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "closed", "visibility": "PRIVATE", "teamId": null, "projectId": null})),
    )
    .await;
    assert!(channel.status.is_success(), "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap().to_string();
    let conversation = channel.body["conversationId"]
        .as_str()
        .unwrap_or(&channel_id)
        .to_string();
    let bytes = b"in two places".to_vec();
    let file_id = small_file(&env, &who.owner, &bytes).await;
    let sent = mcp_ok(
        &env,
        &who.owner,
        "message_send",
        json!({"conversationId": conversation, "body": {"format": "plain", "value": "private"}, "fileIds": [file_id]}),
    )
    .await;
    let message_id = sent["id"].as_str().unwrap().to_string();
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into()),
        "private channel only"
    );

    // Place two: a Ticket the reader may read (a copy of the row, as a Ticket copy makes it).
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Both", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let granted = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{}", who.reader_id),
        &env.owner_cookie,
        Some("grant-both"),
        Some(json!({"role": "EDITOR"})),
    )
    .await;
    assert_eq!(granted.status, StatusCode::NO_CONTENT, "{:?}", granted.body);
    let ticket = mcp_ok(
        &env,
        &who.owner,
        "ticket_create",
        json!({"projectId": project, "title": "Copy"}),
    )
    .await;
    sqlx::query(
        "INSERT INTO penfii.ticket_attachments(id, ticket_id, file_id, attached_by)
         VALUES (gen_random_uuid(), $1, $2, $3)",
    )
    .bind(Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap())
    .bind(Uuid::parse_str(&file_id).unwrap())
    .bind(env.owner_id)
    .execute(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        download(&env, &who.reader, &file_id).await.unwrap(),
        bytes,
        "readable at the Ticket"
    );
    assert_eq!(
        download(&env, &who.outsider, &file_id).await,
        Err("not_found".into()),
        "readable nowhere"
    );

    // A file that is not finished, was refused or is held back is served to nobody, wherever it is attached.
    for state in ["UPLOADING", "QUARANTINED", "REJECTED"] {
        set_state(&env, &file_id, state).await;
        for token in [&who.owner, &who.reader] {
            assert_eq!(
                download(&env, token, &file_id).await,
                Err("not_found".into()),
                "{state}"
            );
        }
    }
    set_state(&env, &file_id, "AVAILABLE").await;
    assert_eq!(download(&env, &who.reader, &file_id).await.unwrap(), bytes);

    // The message is deleted: the Ticket still holds the file, so the reader keeps it; the channel no longer does.
    mcp_ok(
        &env,
        &who.owner,
        "message_delete",
        json!({"messageId": message_id}),
    )
    .await;
    assert_eq!(download(&env, &who.reader, &file_id).await.unwrap(), bytes);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_link_for_an_unattached_upload_is_for_the_person_who_made_it_and_learning_the_id_gives_nothing(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let who = cast(&env).await;
    let bytes = b"loose".to_vec();
    let file_id = small_file(&env, &who.owner, &bytes).await;
    assert_eq!(download(&env, &who.owner, &file_id).await.unwrap(), bytes);
    let hidden = [
        download(&env, &who.reader, &file_id).await,
        download(&env, &who.reader, &Uuid::new_v4().to_string()).await,
    ];
    assert_eq!(
        hidden[0], hidden[1],
        "a hidden file and a missing one answer alike"
    );
    assert_eq!(hidden[0], Err("not_found".into()));

    // The reader cannot bind the owner's file to something of their own to make a path to it.
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Mine", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let granted = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{}", who.reader_id),
        &env.owner_cookie,
        Some("grant-loose"),
        Some(json!({"role": "EDITOR"})),
    )
    .await;
    assert_eq!(granted.status, StatusCode::NO_CONTENT, "{:?}", granted.body);
    let ticket = mcp_ok(
        &env,
        &who.reader,
        "ticket_create",
        json!({"projectId": project, "title": "Mine"}),
    )
    .await;
    let refused = modern_call(
        &env.app,
        &who.reader,
        "ticket_attachment_add",
        json!({"ticketId": ticket["id"], "fileId": file_id}),
    )
    .await;
    assert_eq!(
        refused.body["result"]["isError"], true,
        "{:?}",
        refused.body
    );
    assert_eq!(
        download(&env, &who.reader, &file_id).await,
        Err("not_found".into())
    );
    assert_eq!(
        download(&env, &who.owner, &file_id).await.unwrap(),
        bytes,
        "still the owner's"
    );
}
