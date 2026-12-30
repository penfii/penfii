//! PFI-355: automatic records of a Doc. A save keeps what it replaces when somebody else (a person and their AI app)
//! wrote it or ten minutes into one writer's saves; only editors read them; they expire, and a manager can delete one.
//! Time passes here by moving stored times back, never by waiting.

use base64::Engine;
use penfii_core::docs::records;
use penfii_core::erasure::operator;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::Reply;
use crate::mcp_oauth::{
    Env, add_member, modern_call, rest, setup, setup_with, token_for, token_for_client,
};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

const SCOPES: &str = "workspace:read doc:read doc:write doc:delete file:read file:write";

struct Person {
    cookie: String,
    id: Uuid,
}

async fn person(env: &Env, name: &str) -> Person {
    let email = format!("qa-record-{name}@penfii.test");
    let cookie = add_member(env, &email, "MEMBER").await;
    Person {
        id: user_id(env, &email).await,
        cookie,
    }
}

async fn send(env: &Env, cookie: &str, method: &str, path: &str, body: Option<Value>) -> Reply {
    let key = Uuid::new_v4().to_string();
    let key = (method != "GET").then_some(key.as_str());
    rest(env, method, path, cookie, key, body).await
}

/// A page of the owner's that only the named people share; its id.
async fn page(env: &Env, token: &str, text: &str, participants: &[(&Person, &str)]) -> String {
    let participants: Vec<Value> = participants
        .iter()
        .map(|(person, role)| json!({"userId": person.id, "role": role}))
        .collect();
    mcp_ok(
        env,
        token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Runbook", "visibility": "RESTRICTED",
               "content": {"format": "markdown", "value": text}, "participants": participants}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn revision(env: &Env, page: &str) -> i64 {
    sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id = $1::uuid")
        .bind(page)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

/// The web app's save.
async fn save(env: &Env, cookie: &str, page: &str, title: &str, text: &str) -> Reply {
    let body =
        json!({"expectedRevisionNo": revision(env, page).await, "title": title, "contentMd": text});
    send(
        env,
        cookie,
        "PUT",
        &format!("/v1/docs/{page}/content"),
        Some(body),
    )
    .await
}

async fn saved(env: &Env, cookie: &str, page: &str, text: &str) {
    let reply = save(env, cookie, page, "Runbook", text).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
}

async fn saved_by_app(env: &Env, token: &str, page: &str, text: &str) {
    mcp_ok(
        env,
        token,
        "doc_save",
        json!({"docId": page, "expectedRevision": revision(env, page).await, "title": "Runbook",
               "content": {"format": "markdown", "value": text}}),
    )
    .await;
}

/// The current writer's run of saves began this many minutes earlier than it did.
async fn later(env: &Env, page: &str, minutes: i32) {
    sqlx::query(
        "UPDATE penfii.doc_pages SET content_run_started_at = content_run_started_at - make_interval(mins => $2)
         WHERE id = $1::uuid",
    )
    .bind(page)
    .bind(minutes)
    .execute(&env.pool)
    .await
    .unwrap();
}

/// Content, writer's app, replacer's app and reason of each record, oldest first.
async fn kept(env: &Env, page: &str) -> Vec<(String, Option<String>, Option<String>, String)> {
    sqlx::query_as(
        "SELECT content_md, written_via, replaced_via, reason FROM penfii.doc_records
         WHERE page_id = $1::uuid AND deleted_at IS NULL ORDER BY replaced_at, id",
    )
    .bind(page)
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

async fn count(env: &Env, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(&env.pool).await.unwrap()
}

async fn records_of(env: &Env, cookie: &str, page: &str) -> Value {
    let reply = send(
        env,
        cookie,
        "GET",
        &format!("/v1/docs/{page}/records"),
        None,
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    reply.body
}

/// The id of the record that holds this text.
async fn record_id(env: &Env, text: &str) -> Uuid {
    sqlx::query_scalar("SELECT id FROM penfii.doc_records WHERE content_md = $1")
        .bind(text)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_save_keeps_what_it_replaces_when_the_writer_changes_or_the_run_is_old(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let claude = token_for(&env, &owner, SCOPES).await;
    let codex = token_for_client(
        &env,
        &owner,
        "https://codex.example/oauth/client.json",
        "Codex",
        SCOPES,
    )
    .await;
    let b = person(&env, "b").await;
    let web = owner.clone();
    let id = page(&env, &claude, "p0", &[(&b, "EDITOR")]).await;
    // A page saved before this release: nothing says who began a run.
    sqlx::query("UPDATE penfii.doc_pages SET content_via = NULL, content_run_started_at = NULL, updated_by = $2
                 WHERE id = $1::uuid")
        .bind(&id)
        .bind(b.id)
        .execute(&env.pool)
        .await
        .unwrap();
    let app = Some("Test Client".to_string());
    let texts = |rows: Vec<(String, Option<String>, Option<String>, String)>| {
        rows.into_iter().map(|row| row.0).collect::<Vec<_>>()
    };

    // The first save after the upgrade keeps the stored text; the person's next four within the run keep nothing.
    for text in ["s1", "s2", "s3", "s4", "s5"] {
        saved(&env, &web, &id, text).await;
        later(&env, &id, 1).await;
    }
    assert_eq!(texts(kept(&env, &id).await), ["p0"]);
    // The same person through an AI app is another writer, another app another one, another person another one.
    saved_by_app(&env, &claude, &id, "s6").await;
    saved_by_app(&env, &codex, &id, "s7").await;
    saved(&env, &b.cookie, &id, "s8").await;
    // Eleven minutes into one person's run their own text is kept.
    later(&env, &id, 11).await;
    saved(&env, &b.cookie, &id, "s9").await;
    let rows = kept(&env, &id).await;
    assert_eq!(texts(rows.clone()), ["p0", "s5", "s6", "s7", "s8"]);
    assert_eq!(rows[1].1, None);
    assert_eq!(rows[1].2, app);
    assert_eq!(rows[2].1, app);
    assert_eq!(rows[2].2.as_deref(), Some("Codex"));
    assert_eq!(rows[3].1.as_deref(), Some("Codex"));
    assert_eq!(rows[3].2, None);
    let reasons: Vec<&str> = rows.iter().map(|row| row.3.as_str()).collect();
    assert_eq!(
        reasons,
        ["writer", "writer", "writer", "writer", "interval"]
    );

    // The same text again is no revision and no record, and neither is a refused save.
    later(&env, &id, 11).await;
    saved(&env, &b.cookie, &id, "s9").await;
    let stale = json!({"expectedRevisionNo": 1, "title": "Runbook", "contentMd": "lost"});
    let reply = send(
        &env,
        &web,
        "PUT",
        &format!("/v1/docs/{id}/content"),
        Some(stale),
    )
    .await;
    assert_eq!(reply.body["code"], "version_conflict", "{}", reply.body);
    assert_eq!(kept(&env, &id).await.len(), 5);

    // Two saves at once from the same revision: one is refused and the change is kept once.
    let at = revision(&env, &id).await;
    let body =
        |text: &str| json!({"expectedRevisionNo": at, "title": "Runbook", "contentMd": text});
    let path = format!("/v1/docs/{id}/content");
    let (first, second) = tokio::join!(
        send(&env, &web, "PUT", &path, Some(body("t1"))),
        send(&env, &web, "PUT", &path, Some(body("t2"))),
    );
    let mut statuses = [first.status.as_u16(), second.status.as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 409], "{} {}", first.body, second.body);
    assert_eq!(kept(&env, &id).await.len(), 6);

    // A rename keeps the state under the old title.
    later(&env, &id, 11).await;
    let reply = send(
        &env,
        &web,
        "PATCH",
        &format!("/v1/docs/{id}"),
        Some(json!({"title": "Runbook 2"})),
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(
        count(
            &env,
            "SELECT count(*) FROM penfii.doc_records WHERE reason = 'title' AND title = 'Runbook'"
        )
        .await,
        1
    );

    // What a Version holds is not kept a second time, and a restore keeps a Version instead of a record.
    let before = kept(&env, &id).await.len();
    let version = json!({"expectedRevisionNo": revision(&env, &id).await});
    let reply = send(
        &env,
        &web,
        "POST",
        &format!("/v1/docs/{id}/versions"),
        Some(version),
    )
    .await;
    assert_eq!(reply.status, 201, "{}", reply.body);
    saved(&env, &b.cookie, &id, "u1").await;
    assert_eq!(kept(&env, &id).await.len(), before);
    saved(&env, &web, &id, "u2").await;
    let target = record_id(&env, "p0").await;
    let body = json!({"expectedRevisionNo": revision(&env, &id).await});
    let restore = format!("/v1/docs/{id}/records/{target}/restore");
    let reply = send(&env, &b.cookie, "POST", &restore, Some(body)).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(reply.body["contentMd"], "p0");
    assert_eq!(reply.body["restoredRecordId"], target.to_string());
    assert!(reply.body["keptVersionNo"].is_number(), "{}", reply.body);
    // The Version a restore from a record keeps says so, as one kept by a Version restore does.
    let path = format!("/v1/docs/{id}/versions/{}", reply.body["keptVersionNo"]);
    let kept_version = send(&env, &web, "GET", &path, None).await;
    assert_eq!(
        kept_version.body["origin"], "beforeRestore",
        "{}",
        kept_version.body
    );
    // u1 was kept when the owner replaced it; u2 is in the new Version.
    assert_eq!(kept(&env, &id).await.len(), before + 1);
    assert_eq!(
        count(
            &env,
            "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'doc.record_restored'"
        )
        .await,
        1
    );

    // A run that began in the future (the clock went back) is not a run.
    let before_skew = kept(&env, &id).await.len();
    saved(&env, &web, &id, "v1").await;
    later(&env, &id, -180).await;
    saved(&env, &web, &id, "v2").await;
    assert!(kept(&env, &id).await.iter().any(|row| row.0 == "v1"));
    assert!(kept(&env, &id).await.len() > before_skew);

    // An hour of one writer saving every two minutes leaves six records.
    let steady = page(&env, &claude, "h0", &[]).await;
    for step in 1..=30 {
        later(&env, &steady, 2).await;
        saved_by_app(&env, &claude, &steady, &format!("h{step}")).await;
    }
    assert_eq!(kept(&env, &steady).await.len(), 6);

    let list = records_of(&env, &web, &id).await;
    let items = list["items"].as_array().unwrap();
    assert_eq!(items.len(), kept(&env, &id).await.len());
    assert_eq!(list["retentionDays"], 90);
    assert!(list["recordedSince"].is_string());
    assert!(items[0]["contentMd"].is_null(), "{list}");
    // Pages of two follow each other without a gap or a repeat.
    let mut seen = Vec::new();
    let mut cursor = String::new();
    loop {
        let path = format!("/v1/docs/{id}/records?limit=2{cursor}");
        let part = send(&env, &web, "GET", &path, None).await.body;
        seen.extend(part["items"].as_array().unwrap().iter().cloned());
        let Some(next) = part["nextBefore"].as_str() else {
            break;
        };
        cursor = format!("&before={next}");
    }
    assert_eq!(&seen, items);
    // Versions are answered as before.
    let versions = send(&env, &web, "GET", &format!("/v1/docs/{id}/versions"), None).await;
    assert_eq!(
        versions.body["items"].as_array().unwrap().len(),
        2,
        "{}",
        versions.body
    );
}

/// The record and the app of each deletion, as the administrator's audit list shows them, oldest first.
async fn deleted_via(env: &Env) -> Vec<(String, Value)> {
    let path = format!(
        "/v1/workspaces/{}/audit?action=doc.record_deleted",
        env.workspace_id
    );
    let reply = send(env, &env.owner_cookie, "GET", &path, None).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    let mut entries: Vec<(String, Value)> = reply.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            (
                item["data"]["recordId"].as_str().unwrap().to_string(),
                item["via"].clone(),
            )
        })
        .collect();
    entries.reverse();
    entries
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_editors_read_records_and_only_a_manager_deletes_one(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, false).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let editor = person(&env, "editor").await;
    let viewer = person(&env, "viewer").await;
    let outsider = person(&env, "outsider").await;
    let id = page(
        &env,
        &owner,
        "secret one",
        &[(&editor, "EDITOR"), (&viewer, "VIEWER")],
    )
    .await;
    saved(&env, &editor.cookie, &id, "two").await;
    let record = record_id(&env, "secret one").await;
    let missing = Uuid::new_v4();
    let viewer_token = token_for(&env, &viewer.cookie, SCOPES).await;
    let editor_token = token_for(&env, &editor.cookie, SCOPES).await;
    let outsider_token = token_for(&env, &outsider.cookie, SCOPES).await;

    // A reader is refused alike for a record that is there and one that is not, by REST and MCP, and the page says
    // nothing of records.
    for target in [record, missing] {
        for (method, suffix, body) in [
            ("GET", String::new(), None),
            (
                "POST",
                "/restore".to_string(),
                Some(json!({"expectedRevisionNo": 2})),
            ),
            ("DELETE", String::new(), None),
        ] {
            let path = format!("/v1/docs/{id}/records/{target}{suffix}");
            let reply = send(&env, &viewer.cookie, method, &path, body.clone()).await;
            assert_eq!(reply.status, 403, "{method} {path}: {}", reply.body);
            let reply = send(&env, &outsider.cookie, method, &path, body).await;
            assert_eq!(reply.status, 404, "{method} {path}: {}", reply.body);
        }
        for (tool, extra) in [
            ("doc_record_get", json!({})),
            ("doc_record_restore", json!({"expectedRevision": 2})),
            ("doc_record_delete", json!({})),
        ] {
            let mut args = json!({"docId": id, "recordId": target});
            args.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert_eq!(
                mcp_err(&env, &viewer_token, tool, args.clone()).await,
                "forbidden",
                "{tool}"
            );
            assert_eq!(
                mcp_err(&env, &outsider_token, tool, args).await,
                "not_found",
                "{tool}"
            );
        }
    }
    let reply = send(
        &env,
        &viewer.cookie,
        "GET",
        &format!("/v1/docs/{id}/records"),
        None,
    )
    .await;
    assert_eq!(reply.status, 403, "{}", reply.body);
    let doc = send(&env, &viewer.cookie, "GET", &format!("/v1/docs/{id}"), None).await;
    assert!(
        !doc.body.to_string().to_lowercase().contains("record"),
        "{}",
        doc.body
    );

    // An editor reads by both, with the same answer, but does not delete.
    let web = send(
        &env,
        &editor.cookie,
        "GET",
        &format!("/v1/docs/{id}/records/{record}"),
        None,
    )
    .await;
    assert_eq!(web.body["contentMd"], "secret one", "{}", web.body);
    let app = mcp_ok(
        &env,
        &editor_token,
        "doc_record_get",
        json!({"docId": id, "recordId": record}),
    )
    .await;
    assert_eq!(app["content"], "secret one");
    for key in ["id", "writtenAt", "replacedAt", "reason", "writtenByName"] {
        assert_eq!(app[key], web.body[key], "{key}");
    }
    let path = format!("/v1/docs/{id}/records/{record}");
    let reply = send(&env, &editor.cookie, "DELETE", &path, None).await;
    assert_eq!(reply.status, 403, "{}", reply.body);
    assert_eq!(
        mcp_err(
            &env,
            &editor_token,
            "doc_record_delete",
            json!({"docId": id, "recordId": record})
        )
        .await,
        "forbidden"
    );

    // Deleting needs the scope and a Workspace that allows destructive actions.
    let args = json!({"docId": id, "recordId": record});
    let narrow = token_for_client(
        &env,
        &env.owner_cookie,
        "https://narrow.example/oauth/client.json",
        "Narrow",
        "workspace:read doc:read doc:write",
    )
    .await;
    let reply = modern_call(&env.app, &narrow, "doc_record_delete", args.clone()).await;
    assert!(reply.body["result"]["isError"] != false, "{}", reply.body);
    set_policy(&env, true, false, false).await;
    let reply = modern_call(&env.app, &owner, "doc_record_delete", args.clone()).await;
    assert!(reply.body["result"]["isError"] != false, "{}", reply.body);
    set_policy(&env, true, true, false).await;
    assert_eq!(kept(&env, &id).await.len(), 1);

    // Losing the edit right takes the records at once.
    sqlx::query(
        "UPDATE penfii.doc_page_participants SET access_role = 'VIEWER' WHERE user_id = $1",
    )
    .bind(editor.id)
    .execute(&env.pool)
    .await
    .unwrap();
    let reply = send(&env, &editor.cookie, "GET", &path, None).await;
    assert_eq!(reply.status, 403, "{}", reply.body);

    // The manager deletes it: it is gone for everyone, its text is nowhere, and the audit names the app.
    mcp_ok(&env, &owner, "doc_record_delete", args.clone()).await;
    assert_eq!(
        mcp_err(&env, &owner, "doc_record_get", args.clone()).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(&env, &owner, "doc_record_delete", args).await,
        "not_found"
    );
    assert_eq!(
        records_of(&env, &env.owner_cookie, &id).await["items"],
        json!([])
    );
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_records
                     WHERE deleted_at IS NOT NULL AND content_md IS NULL AND title IS NULL AND content_hash IS NULL").await,
        1
    );
    let audit: Value = sqlx::query_scalar(
        "SELECT data FROM penfii.audit_entries WHERE action_code = 'doc.record_deleted'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(audit["via"], "mcp");
    assert_eq!(audit["appName"], "Test Client");
    assert_eq!(audit["recordId"], record.to_string());
    assert!(!audit.to_string().contains("secret"), "{audit}");

    // The audit list names the app of a deletion made by one, and none for one made in the web app; the name stays
    // the one of that time when the app is renamed, and when the call log and the client are gone.
    saved(&env, &env.owner_cookie, &id, "two and a half").await;
    later(&env, &id, 11).await;
    saved(&env, &env.owner_cookie, &id, "two and three quarters").await;
    let by_hand = record_id(&env, "two and a half").await;
    let reply = send(
        &env,
        &env.owner_cookie,
        "DELETE",
        &format!("/v1/docs/{id}/records/{by_hand}"),
        None,
    )
    .await;
    assert_eq!(reply.status, 204, "{}", reply.body);
    assert_eq!(
        deleted_via(&env).await,
        [
            (record.to_string(), json!("Test Client")),
            (by_hand.to_string(), Value::Null)
        ]
    );
    let renamed = sqlx::query("UPDATE penfii.oauth_clients SET client_name = 'Renamed'")
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(renamed.rows_affected() > 0);
    assert_eq!(deleted_via(&env).await[0].1, json!("Test Client"));
    sqlx::raw_sql(
        "BEGIN; SET LOCAL session_replication_role = replica;
         DELETE FROM penfii.mcp_call_log; DELETE FROM penfii.oauth_clients; COMMIT;",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    assert_eq!(deleted_via(&env).await[0].1, json!("Test Client"));

    // A page in the trash gives no records.
    saved(&env, &env.owner_cookie, &id, "three").await;
    let held = record_id(&env, "two").await;
    let reply = send(
        &env,
        &env.owner_cookie,
        "DELETE",
        &format!("/v1/docs/{id}"),
        None,
    )
    .await;
    assert!(reply.status.is_success(), "{}", reply.body);
    let path = format!("/v1/docs/{id}/records/{held}");
    let reply = send(&env, &env.owner_cookie, "GET", &path, None).await;
    assert!(reply.status == 403 || reply.status == 404, "{}", reply.body);
}

/// A page that showed a picture until an AI app removed it, past the grace period; the record holds the picture alone.
struct Picture {
    env: Env,
    owner: String,
    editor: Person,
    viewer: Person,
    page: String,
    file: Uuid,
    text: String,
}

async fn removed_picture(pool: PgPool) -> Picture {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let editor = person(&env, "editor").await;
    let viewer = person(&env, "viewer").await;
    let file: Uuid = mcp_ok(
        &env,
        &owner,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "plan.txt",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(b"secret plan")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let text = format!("[plan](penfii:file/{file})");
    let page = page(
        &env,
        &owner,
        &text,
        &[(&editor, "EDITOR"), (&viewer, "VIEWER")],
    )
    .await;
    sqlx::query("UPDATE penfii.doc_page_files SET attached_at = now() - interval '2 days'")
        .execute(&env.pool)
        .await
        .unwrap();
    // The server stores its own form of the link.
    let text: String = sqlx::query_scalar("SELECT content_md FROM penfii.doc_pages")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    // The web app is another writer than the app that made the page: the text with the picture is kept.
    saved(&env, &env.owner_cookie, &page, "removed").await;
    // The page's own row goes once the grace period is over.
    sqlx::query("UPDATE penfii.doc_page_files SET unreferenced_since = now() - interval '2 days'")
        .execute(&env.pool)
        .await
        .unwrap();
    saved(&env, &env.owner_cookie, &page, "removed again").await;
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_page_files").await,
        0
    );
    Picture {
        env,
        owner,
        editor,
        viewer,
        page,
        file,
        text,
    }
}

async fn downloads(env: &Env, cookie: &str, file: Uuid) -> bool {
    let path = format!("/v1/files/{file}/content");
    send(env, cookie, "GET", &path, None).await.status.as_u16() < 400
}

async fn retired(env: &Env, file: Uuid) -> bool {
    sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM penfii.files WHERE id = $1")
        .bind(file)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_record_keeps_a_removed_picture_for_editors_and_restoring_shows_it_again(pool: PgPool) {
    let Picture {
        env,
        owner,
        editor,
        viewer,
        page,
        file,
        text,
    } = removed_picture(pool).await;
    assert!(downloads(&env, &editor.cookie, file).await);
    assert!(!downloads(&env, &viewer.cookie, file).await);
    // It is nobody's loose upload: its uploader cannot delete it, the sweep leaves it, and it counts as a Doc's file.
    let reply = send(
        &env,
        &env.owner_cookie,
        "DELETE",
        &format!("/v1/files/{file}"),
        None,
    )
    .await;
    assert_eq!(reply.body["code"], "file_attached", "{}", reply.body);
    penfii_core::files::sweep_unbound(&env.pool, 0)
        .await
        .unwrap();
    assert!(!retired(&env, file).await);
    let usage = penfii_core::files::workspace_storage(
        &env.pool,
        &crate::common::limits(),
        env.owner_id,
        env.workspace_id,
    )
    .await
    .unwrap();
    let usage = serde_json::to_value(usage).unwrap();
    assert!(usage.to_string().contains("DOC"), "{usage}");

    let record = record_id(&env, &text).await;
    let done = mcp_ok(
        &env,
        &owner,
        "doc_record_restore",
        json!({"docId": page, "recordId": record, "expectedRevision": revision(&env, &page).await}),
    )
    .await;
    assert_eq!(done["content"], text);
    assert!(
        downloads(&env, &viewer.cookie, file).await,
        "the page shows it again"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_expired_record_is_nowhere_before_it_is_cleaned_up_and_versions_stay(pool: PgPool) {
    let Picture {
        env,
        editor,
        page,
        file,
        text,
        ..
    } = removed_picture(pool).await;
    let record = record_id(&env, &text).await;
    let version = json!({"expectedRevisionNo": revision(&env, &page).await});
    let path = format!("/v1/docs/{page}/versions");
    assert_eq!(
        send(&env, &env.owner_cookie, "POST", &path, Some(version))
            .await
            .status,
        201
    );
    sqlx::query("UPDATE penfii.doc_records SET replaced_at = now() - interval '91 days'")
        .execute(&env.pool)
        .await
        .unwrap();

    let list = records_of(&env, &editor.cookie, &page).await;
    assert_eq!(list["items"], json!([]));
    let path = format!("/v1/docs/{page}/records/{record}");
    assert_eq!(
        send(&env, &editor.cookie, "GET", &path, None).await.status,
        404
    );
    let body = json!({"expectedRevisionNo": revision(&env, &page).await});
    let reply = send(
        &env,
        &editor.cookie,
        "POST",
        &format!("{path}/restore"),
        Some(body),
    )
    .await;
    assert_eq!(reply.status, 404, "{}", reply.body);
    assert!(!downloads(&env, &editor.cookie, file).await);
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_records").await,
        1
    );

    // Kept for ever, it is there again; with the period back the clean-up removes it and its file.
    records::set_retention(&env.pool, 0).await.unwrap();
    assert_eq!(records::purge_expired(&env.pool).await.unwrap(), 0);
    assert!(downloads(&env, &editor.cookie, file).await);
    records::set_retention(&env.pool, 90).await.unwrap();
    assert_eq!(records::purge_expired(&env.pool).await.unwrap(), 1);
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_records").await,
        0
    );
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_record_files").await,
        0
    );
    assert!(retired(&env, file).await);
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_versions").await,
        1
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_deletion_is_applied_again_to_a_restored_backup_and_a_purged_page_leaves_no_record(
    pool: PgPool,
) {
    let Picture {
        env,
        page,
        file,
        text,
        ..
    } = removed_picture(pool).await;
    let record = record_id(&env, &text).await;
    let row: Value =
        sqlx::query_scalar("SELECT to_jsonb(r) FROM penfii.doc_records r WHERE id = $1")
            .bind(record)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    records::delete(&env.pool, env.owner_id, page.parse().unwrap(), record)
        .await
        .unwrap();
    assert!(retired(&env, file).await);
    let list = operator::export(&env.pool).await.unwrap();
    assert!(list.contains("\"kind\":\"docRecord\""), "{list}");

    // The database as an older backup had it: the record full and holding its file.
    sqlx::query("UPDATE penfii.files SET deleted_at = NULL WHERE id = $1")
        .bind(file)
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE penfii.doc_records SET title = $2->>'title', content_md = $2->>'content_md',
             content_hash = $2->>'content_hash', deleted_at = NULL, deleted_by = NULL WHERE id = $1",
    )
    .bind(record)
    .bind(&row)
    .execute(&env.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.doc_record_files VALUES ($1, $2)")
        .bind(record)
        .bind(file)
        .execute(&env.pool)
        .await
        .unwrap();
    let done = operator::apply(&env.pool, &list, true).await.unwrap();
    assert_eq!(done.kinds["docRecord"]["erased"], 1, "{}", done.to_json());
    assert!(retired(&env, file).await);
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_records WHERE id IS NOT NULL AND content_md LIKE '%penfii:file%'").await,
        0
    );
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_record_files").await,
        0
    );
    let again = operator::apply(&env.pool, &list, true).await.unwrap();
    assert_eq!(again.kinds["docRecord"]["alreadyErased"], 1);

    // Erasing the page takes its records, full or empty.
    saved(&env, &env.owner_cookie, &page, "last").await;
    let id: Uuid = page.parse().unwrap();
    penfii_core::docs::delete(&env.pool, env.owner_id, id)
        .await
        .unwrap();
    penfii_core::docs::trash::purge(&env.pool, env.owner_id, id)
        .await
        .unwrap();
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_records").await,
        0
    );
    assert_eq!(
        count(&env, "SELECT count(*) FROM penfii.doc_record_files").await,
        0
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_whose_clean_up_fails_does_not_stop_the_others(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    for text in ["a0", "b0"] {
        let id = page(&env, &owner, text, &[]).await;
        saved(&env, &env.owner_cookie, &id, "next").await;
    }
    sqlx::query("UPDATE penfii.doc_records SET replaced_at = now() - interval '91 days'")
        .execute(&env.pool)
        .await
        .unwrap();
    // The page the pass takes first cannot be cleaned.
    let first: Uuid =
        sqlx::query_scalar("SELECT page_id FROM penfii.doc_records ORDER BY page_id LIMIT 1")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION penfii.refuse() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN IF OLD.page_id = '{first}' THEN RAISE 'refused'; END IF; RETURN OLD; END $$;
         CREATE TRIGGER refuse BEFORE DELETE ON penfii.doc_records
             FOR EACH ROW EXECUTE FUNCTION penfii.refuse();"
    ))
    .execute(&env.pool)
    .await
    .unwrap();
    assert_eq!(records::purge_expired(&env.pool).await.unwrap(), 1);
    let left: Vec<Uuid> = sqlx::query_scalar("SELECT page_id FROM penfii.doc_records")
        .fetch_all(&env.pool)
        .await
        .unwrap();
    assert_eq!(left, [first]);
}

/// `admin-cli after-restore` on a database that holds records: they stay as they are and are read and restored.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn records_are_read_and_restored_after_the_after_restore_step(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let id = page(&env, &owner, "before", &[]).await;
    saved(&env, &env.owner_cookie, &id, "after").await;
    let record = record_id(&env, "before").await;
    let row = |pool: PgPool| async move {
        sqlx::query_scalar::<_, Value>("SELECT to_jsonb(r) FROM penfii.doc_records r")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let was = row(env.pool.clone()).await;
    penfii_core::after_restore::run(&env.pool, true)
        .await
        .unwrap();
    assert_eq!(row(env.pool.clone()).await, was);
    let body = json!({"expectedRevisionNo": revision(&env, &id).await});
    let path = format!("/v1/docs/{id}/records/{record}/restore");
    let reply = send(&env, &env.owner_cookie, "POST", &path, Some(body)).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(reply.body["contentMd"], "before");
}

/// How a record is taken away.
#[derive(Debug, Clone, Copy)]
enum Gone {
    Deleted,
    Expired,
    AppliedToABackup,
}

async fn upload(env: &Env, token: &str) -> Uuid {
    mcp_ok(
        env,
        token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "secret.txt",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(b"secret")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

async fn take_away(env: &Env, page: &str, record: Uuid, file: Uuid, how: Gone) {
    let id: Uuid = page.parse().unwrap();
    match how {
        Gone::Deleted => records::delete(&env.pool, env.owner_id, id, record)
            .await
            .unwrap(),
        Gone::Expired => {
            sqlx::query("UPDATE penfii.doc_records SET replaced_at = now() - interval '91 days' WHERE id = $1")
                .bind(record)
                .execute(&env.pool)
                .await
                .unwrap();
            assert_eq!(records::purge_expired(&env.pool).await.unwrap(), 1);
        }
        Gone::AppliedToABackup => {
            let row: Value =
                sqlx::query_scalar("SELECT to_jsonb(r) FROM penfii.doc_records r WHERE id = $1")
                    .bind(record)
                    .fetch_one(&env.pool)
                    .await
                    .unwrap();
            records::delete(&env.pool, env.owner_id, id, record)
                .await
                .unwrap();
            let list = operator::export(&env.pool).await.unwrap();
            // The database as the backup had it.
            sqlx::query(
                "UPDATE penfii.doc_records SET title = $2->>'title', content_md = $2->>'content_md',
                     content_hash = $2->>'content_hash', deleted_at = NULL, deleted_by = NULL WHERE id = $1",
            )
            .bind(record)
            .bind(&row)
            .execute(&env.pool)
            .await
            .unwrap();
            sqlx::query("UPDATE penfii.files SET deleted_at = NULL WHERE id = $1")
                .bind(file)
                .execute(&env.pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO penfii.doc_record_files VALUES ($1, $2)")
                .bind(record)
                .bind(file)
                .execute(&env.pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO penfii.doc_page_files(page_id, file_id, attached_by) VALUES ($1, $2, $3)
                 ON CONFLICT DO NOTHING",
            )
            .bind(id)
            .bind(file)
            .bind(env.owner_id)
            .execute(&env.pool)
            .await
            .unwrap();
            operator::apply(&env.pool, &list, true).await.unwrap();
        }
    }
}

/// The page still has its own row for a file the last save removed: readers could open it through that row.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_files_only_a_record_held_go_with_it_though_the_page_had_not_tidied_them(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let editor = person(&env, "editor").await;
    let viewer = person(&env, "viewer").await;
    let shared = [(&editor, "EDITOR"), (&viewer, "VIEWER")];
    for how in [Gone::Deleted, Gone::Expired, Gone::AppliedToABackup] {
        // Removed within a day of its attach, and later.
        for late in [false, true] {
            let file = upload(&env, &owner).await;
            let text = format!("[secret](penfii:file/{file})");
            let id = page(&env, &owner, &text, &shared).await;
            if late {
                sqlx::query("UPDATE penfii.doc_page_files SET attached_at = now() - interval '2 days' WHERE page_id = $1::uuid")
                    .bind(&id)
                    .execute(&env.pool)
                    .await
                    .unwrap();
            }
            saved(&env, &env.owner_cookie, &id, "removed").await;
            let record: Uuid =
                sqlx::query_scalar("SELECT id FROM penfii.doc_records WHERE page_id = $1::uuid")
                    .bind(&id)
                    .fetch_one(&env.pool)
                    .await
                    .unwrap();
            assert!(downloads(&env, &viewer.cookie, file).await);
            take_away(&env, &id, record, file, how).await;
            assert!(
                !downloads(&env, &viewer.cookie, file).await,
                "{how:?} late={late}"
            );
            assert!(
                !downloads(&env, &editor.cookie, file).await,
                "{how:?} late={late}"
            );
            assert!(retired(&env, file).await, "{how:?} late={late}");
            // Putting it back afterwards is the ordinary refusal of a missing file.
            let reply = save(&env, &editor.cookie, &id, "Runbook", &text).await;
            assert_eq!(reply.body["code"], "file_unusable", "{}", reply.body);
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_something_else_holds_stays_readable_when_a_record_goes(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let editor = person(&env, "editor").await;
    let viewer = person(&env, "viewer").await;
    let shared = [(&editor, "EDITOR"), (&viewer, "VIEWER")];
    let oldest = |id: String| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM penfii.doc_records WHERE page_id = $1::uuid ORDER BY replaced_at, id LIMIT 1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    for holder in ["record", "version", "text", "page"] {
        let file = upload(&env, &owner).await;
        let link = format!("[secret](penfii:file/{file})");
        let id = page(&env, &owner, &format!("{link} one"), &shared).await;
        if holder == "version" {
            let version = json!({"expectedRevisionNo": revision(&env, &id).await});
            let path = format!("/v1/docs/{id}/versions");
            assert_eq!(
                send(&env, &env.owner_cookie, "POST", &path, Some(version))
                    .await
                    .status,
                201
            );
        }
        if holder == "page" {
            page(&env, &owner, &link, &shared).await;
        }
        // The first save keeps "one".
        saved(&env, &env.owner_cookie, &id, &format!("{link} two")).await;
        if holder == "version" {
            // Kept by the Version already: give the record its own text.
            later(&env, &id, 11).await;
        }
        if holder != "text" {
            later(&env, &id, 11).await;
            saved(&env, &env.owner_cookie, &id, "removed").await;
        }
        let record = oldest(id.clone()).await;
        records::delete(&env.pool, env.owner_id, id.parse().unwrap(), record)
            .await
            .unwrap();
        assert!(!retired(&env, file).await, "{holder}");
        assert!(downloads(&env, &editor.cookie, file).await, "{holder}");
        if holder != "record" {
            assert!(downloads(&env, &viewer.cookie, file).await, "{holder}");
        }
    }
}
