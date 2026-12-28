//! Files on Tickets: body and comment attachments, access that follows the Ticket, trash and
//! restore, purge, and the rules shared with messages and Docs (a file is bound to one place).

use axum::body::Body;
use axum::http::{Request, StatusCode};
use penfii_core::files::{ObjectStore, StoreError};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{self, Person, Reply};

/// [`common::call`], or with `bytes` an upload body.
async fn raw(
    app: &axum::Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    body: Option<Value>,
    bytes: Option<Vec<u8>>,
) -> Reply {
    let Some(bytes) = bytes else {
        return common::call(app, method, path, cookie, body).await;
    };
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("x-penfii-client", "1")
        .header("content-type", "application/octet-stream")
        .header("content-length", bytes.len());
    if let Some(cookie) = cookie {
        builder = builder.header("cookie", cookie);
    }
    common::send(app, builder.body(Body::from(bytes)).unwrap()).await
}

/// The shared fixture and the object store behind its router.
struct Env {
    base: common::Env,
    objects: ObjectStore,
}

impl std::ops::Deref for Env {
    type Target = common::Env;

    fn deref(&self) -> &common::Env {
        &self.base
    }
}

async fn setup(pool: PgPool) -> Env {
    setup_with(pool, ObjectStore::in_memory()).await
}

async fn setup_with(pool: PgPool, objects: ObjectStore) -> Env {
    Env {
        base: common::Env::with_objects(pool, objects.clone()).await,
        objects,
    }
}

impl Env {
    async fn send(&self, who: &Person, method: &str, path: &str, body: Option<Value>) -> Reply {
        raw(&self.app, method, path, Some(&who.cookie), body, None).await
    }

    /// A finished upload by `who`.
    async fn upload(&self, who: &Person, name: &str, content: &[u8]) -> Uuid {
        let created = self
            .send(
                who,
                "POST",
                &format!("/v1/workspaces/{}/files", self.ws),
                Some(json!({"filename": name, "byteSize": content.len()})),
            )
            .await;
        assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
        let id = created.body["id"].as_str().unwrap().to_string();
        let put = raw(
            &self.app,
            "PUT",
            &format!("/v1/files/{id}/content"),
            Some(&who.cookie),
            None,
            Some(content.to_vec()),
        )
        .await;
        assert_eq!(put.status, StatusCode::OK, "{}", put.body);
        assert_eq!(put.body["state"], "AVAILABLE");
        id.parse().unwrap()
    }

    async fn ticket(&self, project: &str, title: &str) -> Uuid {
        let created = self
            .send(
                &self.owner,
                "POST",
                &format!("/v1/projects/{project}/tickets"),
                Some(json!({"title": title, "hierarchyKind": "TASK"})),
            )
            .await;
        assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
        created.body["id"].as_str().unwrap().parse().unwrap()
    }

    async fn file_row(&self, file: Uuid) -> (bool, i64) {
        sqlx::query_as("SELECT deleted_at IS NOT NULL, generation FROM penfii.files WHERE id = $1")
            .bind(file)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn has_object(&self, file: Uuid) -> bool {
        let key: String = sqlx::query_scalar("SELECT storage_key FROM penfii.files WHERE id = $1")
            .bind(file)
            .fetch_one(&self.pool)
            .await
            .unwrap();
        self.objects.get(&key).await.is_ok()
    }

    /// Runs the storage consumer. Other outbox rows are held aside so this does not dispatch them.
    async fn settle_storage(&self) {
        sqlx::query(
            "UPDATE penfii.outbox SET available_at = now() + interval '1 day'
             WHERE dispatched_at IS NULL
               AND event_id NOT IN (
                   SELECT event_id FROM penfii.domain_events WHERE event_kind = 'storage.file_delete'
               )",
        )
        .execute(&self.pool)
        .await
        .unwrap();
        let mut registry = penfii_core::events::Registry::default();
        registry
            .external
            .push(penfii_core::files::storage_consumer(self.objects.clone()));
        penfii_core::events::run_until_idle(&self.pool, &registry)
            .await
            .unwrap();
        sqlx::query("UPDATE penfii.outbox SET available_at = now() WHERE dispatched_at IS NULL")
            .execute(&self.pool)
            .await
            .unwrap();
    }
}

async fn project_with_editor(env: &Env, editor: &Person) -> String {
    let team = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/teams", env.ws),
            Some(json!({"name": "Dev", "members": [{"userId": editor.id, "role": "MANAGER"}]})),
        )
        .await;
    let team_id = team.body["id"].as_str().unwrap().to_string();
    let added = env
        .send(
            &env.owner,
            "PUT",
            &format!(
                "/v1/workspaces/{}/teams/{team_id}/members/{}",
                env.ws, editor.id
            ),
            Some(json!({"role": "MANAGER"})),
        )
        .await;
    assert_eq!(added.status, StatusCode::NO_CONTENT);
    let project = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/projects", env.ws),
            Some(json!({"name": "Files", "teamIds": [team_id]})),
        )
        .await;
    assert_eq!(project.status, StatusCode::CREATED, "{}", project.body);
    let id = project.body["id"].as_str().unwrap().to_string();
    let taking_part = env
        .send(
            &env.owner,
            "PUT",
            &format!("/v1/projects/{id}/teams/{team_id}/participation"),
            Some(json!({"role": "EDITOR"})),
        )
        .await;
    assert_eq!(taking_part.status, StatusCode::NO_CONTENT);
    id
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn body_and_comment_files_bind_once_and_follow_the_ticket(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let outsider = env.outsider().await;
    let project = project_with_editor(&env, &editor).await;
    let ticket = env.ticket(&project, "with files").await;
    let other_ticket = env.ticket(&project, "another").await;
    let attachments = format!("/v1/tickets/{ticket}/attachments");

    // The body: several files, repeating a call changes nothing, a file is bound to one place.
    let notes = env.upload(&editor, "notes.txt", b"plain notes").await;
    let report = env.upload(&env.owner, "report.pdf", b"%PDF-1.4 fake").await;
    let first = env
        .send(
            &editor,
            "POST",
            &attachments,
            Some(json!({"fileId": notes})),
        )
        .await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    assert_eq!(first.body["filename"], "notes.txt");
    assert!(first.body["commentId"].is_null());
    let again = env
        .send(
            &editor,
            "POST",
            &attachments,
            Some(json!({"fileId": notes})),
        )
        .await;
    assert_eq!(again.status, StatusCode::CREATED);
    assert_eq!(again.body["id"], first.body["id"]);
    let second = env
        .send(
            &env.owner,
            "POST",
            &attachments,
            Some(json!({"fileId": report})),
        )
        .await;
    assert_eq!(second.status, StatusCode::CREATED, "{}", second.body);
    let listed = env.send(&editor, "GET", &attachments, None).await;
    assert_eq!(listed.body.as_array().unwrap().len(), 2);
    let taken = env
        .send(
            &editor,
            "POST",
            &format!("/v1/tickets/{other_ticket}/attachments"),
            Some(json!({"fileId": notes})),
        )
        .await;
    assert_eq!(taken.status, StatusCode::CONFLICT, "{}", taken.body);
    assert_eq!(taken.body["code"], "file_attached");
    // Somebody else's upload is not available to bind.
    let theirs = env
        .send(
            &editor,
            "POST",
            &format!("/v1/tickets/{other_ticket}/attachments"),
            Some(json!({"fileId": report})),
        )
        .await;
    assert_ne!(theirs.status, StatusCode::CREATED);

    // A bound file is no longer a loose upload: it cannot be read or deleted that way.
    let loose = env
        .send(&editor, "GET", &format!("/v1/files/{notes}/content"), None)
        .await;
    assert_eq!(loose.status, StatusCode::NOT_FOUND);
    let delete = env
        .send(&editor, "DELETE", &format!("/v1/files/{notes}"), None)
        .await;
    assert_eq!(delete.status, StatusCode::CONFLICT, "{}", delete.body);
    assert_eq!(delete.body["code"], "file_attached");
    assert!(!env.file_row(notes).await.0);

    // Comments carry their files in the same request; a file already used fails the whole comment.
    let photo = env
        .upload(&editor, "shot.png", b"\x89PNG\r\n\x1a\nrest")
        .await;
    let comments = format!("/v1/tickets/{ticket}/comments");
    let comment = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": "see attached", "fileIds": [photo]})),
        )
        .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);
    assert_eq!(comment.body["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(comment.body["attachments"][0]["filename"], "shot.png");
    assert_eq!(
        comment.body["attachments"][0]["commentId"],
        comment.body["id"]
    );
    let reused = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": "again", "fileIds": [photo]})),
        )
        .await;
    assert_eq!(reused.status, StatusCode::CONFLICT, "{}", reused.body);
    let on_body = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": "steal", "fileIds": [notes]})),
        )
        .await;
    assert_eq!(on_body.status, StatusCode::CONFLICT);
    let listed = env.send(&editor, "GET", &comments, None).await;
    assert_eq!(
        listed.body.as_array().unwrap().len(),
        1,
        "failed comments are not kept"
    );
    assert_eq!(
        listed.body[0]["attachments"][0]["id"],
        comment.body["attachments"][0]["id"]
    );
    let plain = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": "no files"})),
        )
        .await;
    assert_eq!(plain.status, StatusCode::CREATED);
    assert_eq!(plain.body["attachments"], json!([]));

    // Downloads: bytes, image inline, other files as downloads; strangers see nothing.
    let body_id = first.body["id"].as_str().unwrap();
    let comment_att = comment.body["attachments"][0]["id"].as_str().unwrap();
    let download = env
        .send(
            &env.owner,
            "GET",
            &format!("/v1/attachments/{body_id}/content"),
            None,
        )
        .await;
    assert_eq!(download.status, StatusCode::OK);
    assert_eq!(download.bytes, b"plain notes");
    assert!(
        download
            .header("content-disposition")
            .unwrap()
            .starts_with("attachment")
    );
    let image = env
        .send(
            &env.owner,
            "GET",
            &format!("/v1/attachments/{comment_att}/content"),
            None,
        )
        .await;
    assert_eq!(image.status, StatusCode::OK);
    assert!(
        image
            .header("content-disposition")
            .unwrap()
            .starts_with("inline")
    );
    for id in [body_id, comment_att] {
        let hidden = env
            .send(
                &outsider,
                "GET",
                &format!("/v1/attachments/{id}/content"),
                None,
            )
            .await;
        assert_eq!(hidden.status, StatusCode::NOT_FOUND);
    }
    assert_eq!(
        env.send(&outsider, "GET", &attachments, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        env.send(
            &outsider,
            "POST",
            &comments,
            Some(json!({"bodyMd": "x", "fileIds": []}))
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );

    // Removing: the person who attached it (or a Project admin), never a comment's file.
    let not_theirs = env
        .send(
            &editor,
            "DELETE",
            &format!("{attachments}/{}", second.body["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(
        not_theirs.status,
        StatusCode::FORBIDDEN,
        "{}",
        not_theirs.body
    );
    let comment_file = env
        .send(
            &env.owner,
            "DELETE",
            &format!("{attachments}/{comment_att}"),
            None,
        )
        .await;
    assert_eq!(
        comment_file.status,
        StatusCode::CONFLICT,
        "{}",
        comment_file.body
    );
    assert_eq!(comment_file.body["code"], "comment_attachment");
    let removed = env
        .send(&editor, "DELETE", &format!("{attachments}/{body_id}"), None)
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    assert!(env.file_row(notes).await.0, "the file is retired");
    env.settle_storage().await;
    assert!(!env.has_object(notes).await, "and its object removed");
    assert_eq!(
        env.send(
            &env.owner,
            "GET",
            &format!("/v1/attachments/{body_id}/content"),
            None
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
    let removed_admin = env
        .send(
            &env.owner,
            "DELETE",
            &format!("{attachments}/{}", second.body["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(
        removed_admin.status,
        StatusCode::NO_CONTENT,
        "a Project admin may remove any"
    );

    // Deleting a comment takes its files with it: the file is retired, its object removed and the
    // download is gone. An edit leaves them.
    let comment_id = comment.body["id"].as_str().unwrap();
    let edited = env
        .send(
            &editor,
            "PATCH",
            &format!("{comments}/{comment_id}"),
            Some(json!({"bodyMd": "reworded"})),
        )
        .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.body);
    assert_eq!(edited.body["attachments"].as_array().unwrap().len(), 1);
    assert!(!env.file_row(photo).await.0);
    let gone = env
        .send(&editor, "DELETE", &format!("{comments}/{comment_id}"), None)
        .await;
    assert_eq!(gone.status, StatusCode::NO_CONTENT, "{}", gone.body);
    assert!(env.file_row(photo).await.0, "the comment's file is retired");
    env.settle_storage().await;
    assert!(!env.has_object(photo).await, "and its object removed");
    assert_eq!(
        env.send(
            &env.owner,
            "GET",
            &format!("/v1/attachments/{comment_att}/content"),
            None
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn trash_hides_files_restore_returns_them_and_purge_erases_them(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let ticket = env.ticket(&project, "doomed").await;
    let body_file = env.upload(&env.owner, "plan.txt", b"the plan").await;
    let comment_file = env.upload(&env.owner, "proof.txt", b"the proof").await;
    let body = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": body_file})),
        )
        .await;
    assert_eq!(body.status, StatusCode::CREATED, "{}", body.body);
    let comment = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/comments"),
            Some(json!({"bodyMd": "proof", "fileIds": [comment_file]})),
        )
        .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);
    let body_att = body.body["id"].as_str().unwrap().to_string();
    let comment_att = comment.body["attachments"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let download = |id: String, who: Person| {
        let env = &env;
        async move {
            env.send(&who, "GET", &format!("/v1/attachments/{id}/content"), None)
                .await
                .status
        }
    };
    assert_eq!(
        download(body_att.clone(), editor.clone()).await,
        StatusCode::OK
    );

    // In the trash nobody can reach the files; the comment listing shows none either.
    let cmd = |name: &str| format!("/v1/tickets/{ticket}/commands/{name}");
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("trash"), None)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    for id in [&body_att, &comment_att] {
        assert_eq!(
            download(id.clone(), editor.clone()).await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            download(id.clone(), env.owner.clone()).await,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        env.send(
            &editor,
            "GET",
            &format!("/v1/tickets/{ticket}/attachments"),
            None
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
    let in_trash = env
        .send(
            &editor,
            "GET",
            &format!("/v1/tickets/{ticket}/comments"),
            None,
        )
        .await;
    if in_trash.status == StatusCode::OK {
        assert_eq!(in_trash.body[0]["attachments"], json!([]));
    }

    // Restored, they are back, bytes intact.
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("restore-from-trash"), None)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    for id in [&body_att, &comment_att] {
        assert_eq!(download(id.clone(), editor.clone()).await, StatusCode::OK);
    }
    let again = env
        .send(
            &editor,
            "GET",
            &format!("/v1/tickets/{ticket}/comments"),
            None,
        )
        .await;
    assert_eq!(again.body[0]["attachments"].as_array().unwrap().len(), 1);

    // Purge needs the trash first, then erases rows, files and objects.
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("purge"), None)
            .await
            .status,
        StatusCode::CONFLICT
    );
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("trash"), None)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert!(env.has_object(body_file).await && env.has_object(comment_file).await);
    let purged = env.send(&env.owner, "POST", &cmd("purge"), None).await;
    assert_eq!(purged.status, StatusCode::NO_CONTENT, "{}", purged.body);
    env.settle_storage().await;
    for file in [body_file, comment_file] {
        assert!(env.file_row(file).await.0, "file retired");
        assert!(!env.has_object(file).await, "object removed");
    }
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_attachments WHERE ticket_id = $1")
            .bind(ticket)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(left, 0);
    for id in [&body_att, &comment_att] {
        assert_eq!(
            download(id.clone(), env.owner.clone()).await,
            StatusCode::NOT_FOUND
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_purge_does_not_depend_on_the_objects_still_existing(pool: PgPool) {
    // Deleting an object that is already gone succeeds, so a purge repeated after a failure (or
    // an object lost some other way) still goes through and retires the file.
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let ticket = env.ticket(&project, "gone").await;
    let file = env.upload(&env.owner, "a.txt", b"a").await;
    let attached = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": file})),
        )
        .await;
    assert_eq!(attached.status, StatusCode::CREATED);
    let key: String = sqlx::query_scalar("SELECT storage_key FROM penfii.files WHERE id = $1")
        .bind(file)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    env.objects.delete(&key).await.unwrap();
    let cmd = |name: &str| format!("/v1/tickets/{ticket}/commands/{name}");
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("trash"), None)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        env.send(&env.owner, "POST", &cmd("purge"), None)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    assert!(env.file_row(file).await.0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_bound_to_a_ticket_message_or_page_is_not_free_for_another(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let ticket = env.ticket(&project, "shared").await;
    let page = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "Page", "visibility": "WORKSPACE", "contentMd": crate::common::md_doc(&json!({"schema": "penfii.doc", "version": 1, "blocks": [
                {"id": Uuid::new_v4().to_string(), "type": "paragraph", "props": {}, "content": [{"type": "text", "text": "Page", "styles": {}}], "children": []}
            ]}), true)})),
        )
        .await;
    assert_eq!(page.status, StatusCode::CREATED, "{}", page.body);
    let page = page.body["id"].as_str().unwrap().to_string();
    let channel = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "general", "visibility": "PUBLIC", "teamId": null, "projectId": null})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);

    // A file on a Ticket cannot also go into a Doc page or a message.
    let on_ticket = env.upload(&env.owner, "t.txt", b"ticket").await;
    let bound = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": on_ticket})),
        )
        .await;
    assert_eq!(bound.status, StatusCode::CREATED, "{}", bound.body);
    let doc_try = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/docs/{page}/files"),
            Some(json!({"fileId": on_ticket})),
        )
        .await;
    assert_eq!(doc_try.status, StatusCode::NOT_FOUND, "{}", doc_try.body);
    let message = env
        .send(
            &env.owner,
            "POST",
            &format!(
                "/v1/conversations/{}/messages",
                channel.body["conversationId"]
                    .as_str()
                    .unwrap_or_else(|| channel.body["id"].as_str().unwrap())
            ),
            Some(json!({"bodyMd": "hi", "fileIds": [on_ticket]})),
        )
        .await;
    assert_ne!(message.status, StatusCode::CREATED, "{}", message.body);

    // A file in a Doc page cannot go onto a Ticket, nor be deleted as a loose upload.
    let in_page = env.upload(&env.owner, "p.txt", b"page").await;
    let attached = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/docs/{page}/files"),
            Some(json!({"fileId": in_page})),
        )
        .await;
    assert_eq!(attached.status, StatusCode::OK, "{}", attached.body);
    let on_page = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": in_page})),
        )
        .await;
    assert_eq!(on_page.status, StatusCode::CONFLICT, "{}", on_page.body);
    assert_eq!(on_page.body["code"], "file_attached");
    let delete = env
        .send(&env.owner, "DELETE", &format!("/v1/files/{in_page}"), None)
        .await;
    assert_eq!(delete.status, StatusCode::CONFLICT, "{}", delete.body);
}

/// A GET with a `Range` header.
async fn ranged(env: &Env, who: &Person, path: &str, range: &str) -> Reply {
    let request = Request::builder()
        .method("GET")
        .uri(path)
        .header("x-penfii-client", "1")
        .header("cookie", &who.cookie)
        .header("range", range)
        .body(Body::empty())
        .unwrap();
    common::send(&env.app, request).await
}

fn header<'a>(reply: &'a Reply, name: &str) -> &'a str {
    reply
        .headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_is_created_with_its_files_and_media_is_served_in_ranges(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;

    // Files named when the Ticket is created are its body attachments, in the same request.
    let mut video = b"\0\0\0\x18ftypisom\0\0\x02\0".to_vec();
    video.extend((0..200u8).collect::<Vec<_>>());
    let clip = env.upload(&editor, "clip.mp4", &video).await;
    let page = env
        .upload(&editor, "page.html", b"<script>alert(1)</script>")
        .await;
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "with files", "hierarchyKind": "TASK", "fileIds": [clip, page]})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let ticket = created.body["id"].as_str().unwrap().to_string();
    let listed = env
        .send(
            &editor,
            "GET",
            &format!("/v1/tickets/{ticket}/attachments"),
            None,
        )
        .await;
    let items = listed.body.as_array().unwrap();
    assert_eq!(items.len(), 2, "{}", listed.body);
    let by_name = |name: &str| items.iter().find(|i| i["filename"] == name).unwrap();
    assert_eq!(by_name("clip.mp4")["mime"], "video/mp4");
    assert_eq!(by_name("page.html")["mime"], "application/octet-stream");

    // A file somebody else already bound cannot be taken again.
    let again = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "second", "hierarchyKind": "TASK", "fileIds": [clip]})),
        )
        .await;
    assert_eq!(again.status, StatusCode::CONFLICT, "{}", again.body);

    // Video is shown in place, active content is a download, and neither can run anything.
    let clip_url = format!(
        "/v1/attachments/{}/content",
        by_name("clip.mp4")["id"].as_str().unwrap()
    );
    let page_url = format!(
        "/v1/attachments/{}/content",
        by_name("page.html")["id"].as_str().unwrap()
    );
    let whole = env.send(&editor, "GET", &clip_url, None).await;
    assert_eq!(whole.status, StatusCode::OK);
    assert_eq!(whole.bytes, video);
    assert_eq!(header(&whole, "accept-ranges"), "bytes");
    assert!(header(&whole, "content-disposition").starts_with("inline"));
    assert_eq!(header(&whole, "content-type"), "video/mp4");
    let page_reply = env.send(&editor, "GET", &page_url, None).await;
    assert!(header(&page_reply, "content-disposition").starts_with("attachment"));
    assert_eq!(
        header(&page_reply, "content-type"),
        "application/octet-stream"
    );
    assert!(header(&page_reply, "content-security-policy").contains("sandbox"));
    assert_eq!(header(&page_reply, "x-content-type-options"), "nosniff");

    // Ranges: a slice, an open end, the last bytes, and one past the end.
    let size = video.len();
    let slice = ranged(&env, &editor, &clip_url, "bytes=4-19").await;
    assert_eq!(slice.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(slice.bytes, video[4..20]);
    assert_eq!(
        header(&slice, "content-range"),
        format!("bytes 4-19/{size}")
    );
    assert_eq!(header(&slice, "content-length"), "16");
    let tail = ranged(&env, &editor, &clip_url, "bytes=100-").await;
    assert_eq!(tail.bytes, video[100..]);
    let last = ranged(&env, &editor, &clip_url, "bytes=-10").await;
    assert_eq!(last.bytes, video[size - 10..]);
    let clamped = ranged(&env, &editor, &clip_url, &format!("bytes=10-{}", size * 4)).await;
    assert_eq!(clamped.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(clamped.bytes, video[10..]);
    let beyond = ranged(&env, &editor, &clip_url, &format!("bytes={size}-")).await;
    assert_eq!(beyond.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(header(&beyond, "content-range"), format!("bytes */{size}"));

    // Somebody who cannot open the Ticket gets nothing, ranged or not.
    let outsider = env.outsider().await;
    let denied = ranged(&env, &outsider, &clip_url, "bytes=0-3").await;
    assert_eq!(denied.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_comments_carry_files_that_follow_the_page_and_the_comment(pool: PgPool) {
    let env = setup(pool).await;
    let reader = env.person("reader", "MEMBER").await;
    let outsider = env.outsider().await;
    let page = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "Notes", "visibility": "RESTRICTED", "contentMd": crate::common::md_doc(&json!({"schema":"penfii.doc","version":1,"blocks":[
                    {"id":"b1","type":"paragraph","props":{},"content":[{"type":"text","text":"x","styles":{}}],"children":[]}]}), true)})),
        )
        .await;
    assert_eq!(page.status, StatusCode::CREATED, "{}", page.body);
    let page = page.body["id"].as_str().unwrap().to_string();
    let comments = format!("/v1/docs/{page}/comments");

    // Files alone make a comment; text alone still has to say something.
    let shot = env
        .upload(&env.owner, "shot.png", b"\x89PNG\r\n\x1a\n")
        .await;
    let sent = env
        .send(
            &env.owner,
            "POST",
            &comments,
            Some(json!({"bodyMd": crate::common::md_doc(&json!({"type":"doc","content":[]}), false), "fileIds": [shot]})),
        )
        .await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["attachments"][0]["filename"], "shot.png");
    assert_eq!(sent.body["attachments"][0]["mime"], "image/png");
    let empty = env
        .send(
            &env.owner,
            "POST",
            &comments,
            Some(json!({"bodyMd": crate::common::md_doc(&json!({"type":"doc","content":[]}), false)})),
        )
        .await;
    assert_eq!(
        empty.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        empty.body
    );
    assert_eq!(empty.body["code"], "body_empty");

    // The file is bound to this comment only.
    let twice = env
        .send(
            &env.owner,
            "POST",
            &comments,
            Some(json!({"bodyMd": "again", "fileIds": [shot]})),
        )
        .await;
    assert_eq!(twice.status, StatusCode::CONFLICT, "{}", twice.body);
    let listed = env.send(&env.owner, "GET", &comments, None).await;
    assert_eq!(
        listed.body["items"][0]["attachments"][0]["id"],
        sent.body["attachments"][0]["id"]
    );

    // Whoever cannot read the page cannot open the file; the author can.
    let url = format!(
        "/v1/attachments/{}/content",
        sent.body["attachments"][0]["id"].as_str().unwrap()
    );
    assert_eq!(
        env.send(&env.owner, "GET", &url, None).await.status,
        StatusCode::OK
    );
    assert_eq!(
        env.send(&reader, "GET", &url, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        env.send(&outsider, "GET", &url, None).await.status,
        StatusCode::NOT_FOUND
    );

    // Deleting the comment retires the file and removes its bytes.
    assert!(env.has_object(shot).await);
    let comment = sent.body["id"].as_str().unwrap();
    let removed = env
        .send(&env.owner, "DELETE", &format!("{comments}/{comment}"), None)
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    assert!(env.file_row(shot).await.0);
    env.settle_storage().await;
    assert!(!env.has_object(shot).await);
    assert_eq!(
        env.send(&env.owner, "GET", &url, None).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn uploads_nobody_attached_are_swept_and_attached_ones_stay(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let ticket = env.ticket(&project, "keeps files").await;
    let stray = env.upload(&editor, "stray.txt", b"nobody sends this").await;
    let kept = env.upload(&editor, "kept.txt", b"attached").await;
    let attached = env
        .send(
            &editor,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": kept})),
        )
        .await;
    assert_eq!(attached.status, StatusCode::CREATED);

    // Too recent: left alone, so a form that is still open keeps its files.
    assert_eq!(
        penfii_core::files::sweep_unbound(&env.pool, 3600)
            .await
            .unwrap(),
        0
    );
    assert!(!env.file_row(stray).await.0);

    sqlx::query("UPDATE penfii.files SET created_at = now() - interval '2 days'")
        .execute(&env.pool)
        .await
        .unwrap();
    assert_eq!(
        penfii_core::files::sweep_unbound(&env.pool, 3600)
            .await
            .unwrap(),
        1
    );
    assert!(env.file_row(stray).await.0);
    env.settle_storage().await;
    assert!(!env.has_object(stray).await);
    assert!(!env.file_row(kept).await.0);
    assert!(env.has_object(kept).await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_description_or_comment_body_that_is_not_a_document_is_refused(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let tickets = format!("/v1/projects/{project}/tickets");

    // `openapi.json` says string: a number, a list or an old rich-text object would be stored but never shown.
    for bad in [
        json!(7),
        json!(["a"]),
        json!({"type": "doc", "content": []}),
    ] {
        let created = env
            .send(
                &editor,
                "POST",
                &tickets,
                Some(json!({"title": "bad", "hierarchyKind": "TASK", "descriptionMd": bad})),
            )
            .await;
        assert_eq!(
            created.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            created.body
        );
    }
    let listed = env.send(&editor, "GET", &tickets, None).await;
    assert_eq!(
        listed.body.as_array().map_or(0, Vec::len),
        0,
        "nothing was stored"
    );
    for ok in [json!(""), json!("# a heading")] {
        let created = env
            .send(
                &editor,
                "POST",
                &tickets,
                Some(json!({"title": "ok", "hierarchyKind": "TASK", "descriptionMd": ok})),
            )
            .await;
        assert_eq!(
            created.status,
            StatusCode::CREATED,
            "{ok}: {}",
            created.body
        );
    }
    let omitted = env
        .send(
            &editor,
            "POST",
            &tickets,
            Some(json!({"title": "no description", "hierarchyKind": "TASK"})),
        )
        .await;
    assert_eq!(omitted.status, StatusCode::CREATED, "{}", omitted.body);

    let ticket = env.ticket(&project, "edited").await;
    let path = format!("/v1/tickets/{ticket}");
    let revision = env.send(&editor, "GET", &path, None).await.body["revisionNo"].clone();
    // A Ticket edit needs an Idempotency-Key, which `send` does not add.
    let patch = |key: &'static str, body: Value| {
        common::send(
            &env.app,
            common::request("PATCH", &path, Some(&editor.cookie), Some(key), Some(body)),
        )
    };
    let refused = patch(
        "refused-edit",
        json!({"expectedRevision": revision, "description": "plain text"}),
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    let unchanged = env.send(&editor, "GET", &path, None).await;
    assert_eq!(
        unchanged.body["revisionNo"], revision,
        "a refused edit is no revision"
    );
    let accepted = patch(
        "accepted-edit",
        json!({"expectedRevision": revision, "descriptionMd": "fine"}),
    )
    .await;
    assert_eq!(accepted.status, StatusCode::OK, "{}", accepted.body);

    let comments = format!("{path}/comments");
    for bad in [json!(7), json!(null), json!(["a"])] {
        let refused = env
            .send(&editor, "POST", &comments, Some(json!({"bodyMd": bad})))
            .await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            refused.body
        );
    }
    let comment = env
        .send(&editor, "POST", &comments, Some(json!({"bodyMd": "hello"})))
        .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);
    let edited = env
        .send(
            &editor,
            "PATCH",
            &format!("{comments}/{}", comment.body["id"].as_str().unwrap()),
            Some(json!({"body": "plain text"})),
        )
        .await;
    assert_eq!(edited.status, StatusCode::BAD_REQUEST, "{}", edited.body);
    let list = env.send(&editor, "GET", &comments, None).await;
    assert_eq!(list.body.as_array().map_or(0, Vec::len), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_start_of_an_upload_refuses_fields_the_api_does_not_describe(pool: PgPool) {
    let env = setup(pool).await;
    let path = format!("/v1/workspaces/{}/files", env.ws);
    let extra = env
        .send(
            &env.owner,
            "POST",
            &path,
            Some(json!({"filename": "a.txt", "byteSize": 5, "evil": true})),
        )
        .await;
    assert_eq!(extra.status, StatusCode::BAD_REQUEST, "{}", extra.body);
    let plain = env
        .send(
            &env.owner,
            "POST",
            &path,
            Some(json!({"filename": "a.txt", "byteSize": 5})),
        )
        .await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_tells_the_projects_open_screens_to_look_again(pool: PgPool) {
    use penfii_core::ChangeNotice;

    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let project_id: Uuid = project.parse().unwrap();
    let ticket = env.ticket(&project, "watched").await;

    let kind_and_seq = |notice: ChangeNotice| match notice {
        ChangeNotice::Ticket {
            project_id: notified,
            ticket_id,
            change_kind,
            change_seq,
            ..
        } => {
            assert_eq!(notified, project_id);
            assert_eq!(ticket_id, ticket);
            (change_kind, change_seq)
        }
        other => panic!("not a Ticket notice: {other:?}"),
    };

    let (comment, created) = penfii_core::work::create_comment(
        &env.pool,
        editor.id,
        ticket,
        "one".to_string(),
        &[],
        None,
    )
    .await
    .unwrap();
    let (kind, first) = kind_and_seq(created.expect("a new comment sends its notice"));
    assert_eq!(kind, "ticket.commented");
    let (_, edited) = penfii_core::work::edit_comment(
        &env.pool,
        editor.id,
        ticket,
        comment.id,
        "one, edited".to_string(),
    )
    .await
    .unwrap();
    let (kind, second) = kind_and_seq(edited);
    assert_eq!(kind, "ticket.comment_edited");
    let removed = penfii_core::work::delete_comment(&env.pool, editor.id, ticket, comment.id)
        .await
        .unwrap();
    let (kind, third) = kind_and_seq(removed);
    assert_eq!(kind, "ticket.comment_deleted");
    assert!(first < second && second < third, "{first} {second} {third}");

    // The change feed holds them, and the Ticket revision did not move.
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.project_ticket_changes
         WHERE project_id = $1 AND ticket_id = $2 AND change_kind LIKE 'ticket.comment%'",
    )
    .bind(project_id)
    .bind(ticket)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(rows, 3);
    let revision = env
        .send(&editor, "GET", &format!("/v1/tickets/{ticket}"), None)
        .await;
    assert_eq!(revision.body["revisionNo"], 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_on_the_body_tells_the_projects_open_screens_to_look_again(pool: PgPool) {
    use penfii_core::ChangeNotice;

    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let project_id: Uuid = project.parse().unwrap();
    let ticket = env.ticket(&project, "watched").await;
    let kind_and_seq = |notice: ChangeNotice| match notice {
        ChangeNotice::Ticket {
            project_id: notified,
            ticket_id,
            change_kind,
            change_seq,
            ..
        } => {
            assert_eq!(notified, project_id);
            assert_eq!(ticket_id, ticket);
            (change_kind, change_seq)
        }
        other => panic!("not a Ticket notice: {other:?}"),
    };

    let file = env.upload(&editor, "notes.txt", b"plain notes").await;
    let (attached, change) =
        penfii_core::work::ticket_files::attach_body(&env.pool, editor.id, ticket, file)
            .await
            .unwrap();
    let (kind, first) = kind_and_seq(change.expect("a new file is news"));
    assert_eq!(kind, "ticket.file_attached");
    // Repeating the call binds nothing new, so it says nothing.
    let (_, repeated) =
        penfii_core::work::ticket_files::attach_body(&env.pool, editor.id, ticket, file)
            .await
            .unwrap();
    assert!(repeated.is_none());
    let removed =
        penfii_core::work::ticket_files::detach_body(&env.pool, editor.id, ticket, attached.id)
            .await
            .unwrap();
    let (kind, second) = kind_and_seq(removed);
    assert_eq!(kind, "ticket.file_detached");
    assert!(first < second, "{first} {second}");

    // The change feed holds both, and the Ticket revision did not move.
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.project_ticket_changes
         WHERE project_id = $1 AND ticket_id = $2 AND change_kind LIKE 'ticket.file_%'",
    )
    .bind(project_id)
    .bind(ticket)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(rows, 2);
    let revision = env
        .send(&editor, "GET", &format!("/v1/tickets/{ticket}"), None)
        .await;
    assert_eq!(revision.body["revisionNo"], 1);
}

/// Two requests send the same upload at once (a retry that overlaps the first try). Both are inside
/// the object write when the first finishes the file; the second must not delete the object the
/// first now stands on. The gate holds both writes before the file can be published.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_upload_sent_twice_at_once_keeps_its_bytes(pool: PgPool) {
    let (store, gate) = ObjectStore::in_memory_gated();
    let env = setup_with(pool, store).await;
    let content = b"sent twice at the same time";
    let created = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/files", env.ws),
            Some(json!({"filename": "twice.txt", "byteSize": content.len()})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let id = created.body["id"].as_str().unwrap().to_string();
    let path = format!("/v1/files/{id}/content");
    let put = || {
        raw(
            &env.app,
            "PUT",
            &path,
            Some(&env.owner.cookie),
            None,
            Some(content.to_vec()),
        )
    };
    let requests = async { tokio::join!(put(), put()) };
    tokio::pin!(requests);
    tokio::select! {
        () = gate.wait_for_arrivals(2) => gate.release(2),
        (first, second) = &mut requests => panic!("uploads returned before the gate: {}, {}", first.status, second.status),
    }
    let (first, second) = requests.await;

    let statuses = [first.status, second.status];
    assert!(
        statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::CONFLICT),
        "one request finishes the upload and the other is told it is no longer current: {statuses:?}"
    );
    let file: Uuid = id.parse().unwrap();
    assert!(
        env.has_object(file).await,
        "a finished file keeps its bytes"
    );
}

/// One pass of the storage consumer. Other outbox rows wait, so this does not dispatch them.
async fn step_storage(env: &Env) {
    sqlx::query(
        "UPDATE penfii.outbox SET available_at = now() + interval '1 day'
         WHERE dispatched_at IS NULL
           AND event_id NOT IN (
               SELECT event_id FROM penfii.domain_events WHERE event_kind = 'storage.file_delete'
           )",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    let mut registry = penfii_core::events::Registry {
        backoff_base_secs: 0,
        max_backoff_secs: 0,
        ..Default::default()
    };
    registry
        .external
        .push(penfii_core::files::storage_consumer(env.objects.clone()));
    penfii_core::events::fan_out(&env.pool, &registry, 100)
        .await
        .unwrap();
    let consumer = registry.external[0].clone();
    penfii_core::events::run_external_consumer(&env.pool, &registry, &consumer)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.outbox SET available_at = now() WHERE dispatched_at IS NULL")
        .execute(&env.pool)
        .await
        .unwrap();
}

async fn storage_receipt(env: &Env, file: Uuid) -> (String, i32) {
    sqlx::query_as(
        "SELECT r.state, r.attempts
         FROM penfii.consumer_receipts r
         JOIN penfii.domain_events e ON e.event_id = r.event_id
         WHERE r.consumer = 'storage' AND e.target_id = $1
         ORDER BY r.updated_at DESC
         LIMIT 1",
    )
    .bind(file)
    .fetch_one(&env.pool)
    .await
    .unwrap()
}

/// Object deletion follows the commit: a failed delete is retried, a missed run is caught up, a
/// repeated event and a missing object succeed, and a live file's object is left alone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn retired_files_lose_their_objects_after_commit(pool: PgPool) {
    let env = setup(pool).await;
    let gone = env.upload(&env.owner, "gone.txt", b"gone").await;
    let kept = env.upload(&env.owner, "kept.txt", b"kept").await;
    assert!(env.has_object(gone).await && env.has_object(kept).await);

    // (c) the delete commits and returns while the object is still there.
    let deleted = env
        .send(&env.owner, "DELETE", &format!("/v1/files/{gone}"), None)
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{}", deleted.body);
    assert!(env.file_row(gone).await.0);
    assert!(
        env.has_object(gone).await,
        "not removed until the consumer runs"
    );

    // (b) the first delete fails; the file stays retired and the receipt waits.
    env.objects.fail_next_deletes(1);
    step_storage(&env).await;
    assert!(env.has_object(gone).await);
    assert!(env.file_row(gone).await.0);
    let (state, attempts) = storage_receipt(&env, gone).await;
    assert_eq!(state, "PENDING");
    assert_eq!(attempts, 1);

    // The retry removes it.
    step_storage(&env).await;
    assert!(!env.has_object(gone).await);
    let (state, attempts) = storage_receipt(&env, gone).await;
    assert_eq!(state, "DONE");
    assert_eq!(
        attempts, 2,
        "the retry is a new claim; the failure itself did not add one"
    );

    // (d) the object is already gone, and a second event for the same file still succeeds.
    let mut tx = env.pool.begin().await.unwrap();
    penfii_core::events::emit_simple(
        &mut tx,
        env.ws,
        "FILE",
        gone,
        "storage.file_delete",
        None,
        json!({}),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    step_storage(&env).await;
    let (state, _) = storage_receipt(&env, gone).await;
    assert_eq!(state, "DONE");

    // (e) an event for a file that is not deleted does not remove its object.
    let mut tx = env.pool.begin().await.unwrap();
    penfii_core::events::emit_simple(
        &mut tx,
        env.ws,
        "FILE",
        kept,
        "storage.file_delete",
        None,
        json!({}),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    step_storage(&env).await;
    assert!(env.has_object(kept).await);
    assert!(!env.file_row(kept).await.0);

    // (f) retiring one file does not touch the other file's object.
    let other = env.upload(&env.owner, "other.txt", b"other").await;
    env.send(&env.owner, "DELETE", &format!("/v1/files/{kept}"), None)
        .await;
    step_storage(&env).await;
    assert!(!env.has_object(kept).await);
    assert!(env.has_object(other).await);
}

/// A delete that lands while the upload is still writing must not leave the object behind.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_delete_during_upload_leaves_no_object(pool: PgPool) {
    let (store, gate) = ObjectStore::in_memory_gated();
    let env = setup_with(pool, store).await;
    let content = b"uploaded and deleted together";
    let created = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/files", env.ws),
            Some(json!({"filename": "race.txt", "byteSize": content.len()})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let id = created.body["id"].as_str().unwrap().to_string();
    let path = format!("/v1/files/{id}/content");
    let upload = raw(
        &env.app,
        "PUT",
        &path,
        Some(&env.owner.cookie),
        None,
        Some(content.to_vec()),
    );
    tokio::pin!(upload);
    tokio::select! {
        () = gate.wait_for_arrivals(1) => {},
        uploaded = &mut upload => panic!("upload returned before the gate: {}", uploaded.status),
    }
    let deleted = env
        .send(&env.owner, "DELETE", &format!("/v1/files/{id}"), None)
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{}", deleted.body);
    gate.release(1);
    let uploaded = upload.await;
    assert_eq!(uploaded.status, StatusCode::CONFLICT, "{}", uploaded.body);
    env.settle_storage().await;
    let file: Uuid = id.parse().unwrap();
    // The write reached the store under the attempt's own key; the file never published it.
    let attempt: Uuid = sqlx::query_scalar(
        "SELECT event_id FROM penfii.domain_events
         WHERE target_id = $1 AND event_kind = 'storage.upload_cleanup'",
    )
    .bind(file)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let key = format!("workspaces/{}/files/{file}/uploads/{attempt}", env.ws);
    assert!(
        env.objects.get(&key).await.is_ok(),
        "the late write reached the store"
    );
    // Its cleanup is due after the grace period; let it run now.
    sqlx::query("UPDATE penfii.outbox SET available_at = now() WHERE event_id = $1")
        .bind(attempt)
        .execute(&env.pool)
        .await
        .unwrap();
    let mut registry = penfii_core::events::Registry::default();
    registry
        .external
        .push(penfii_core::files::storage_consumer(env.objects.clone()));
    penfii_core::events::run_until_idle(&env.pool, &registry)
        .await
        .unwrap();
    assert!(
        matches!(env.objects.get(&key).await, Err(StoreError::Missing(_))),
        "the late upload must not leave an object"
    );
}

/// A GET through `app`, with a `Range` header when one is given.
async fn get_from(app: &axum::Router, who: &Person, path: &str, range: Option<&str>) -> Reply {
    let mut request = Request::builder()
        .method("GET")
        .uri(path)
        .header("x-penfii-client", "1")
        .header("cookie", &who.cookie);
    if let Some(range) = range {
        request = request.header("range", range);
    }
    common::send(app, request.body(Body::empty()).unwrap()).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_attachment_read_tells_a_storage_outage_from_a_missing_object_after_the_access_check(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let content: Vec<u8> = (0..4096u32).map(|n| (n % 251) as u8).collect();
    let file = env.upload(&editor, "report.bin", &content).await;
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "with a file", "hierarchyKind": "TASK", "fileIds": [file]})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let ticket = created.body["id"].as_str().unwrap().to_string();
    let listed = env
        .send(
            &editor,
            "GET",
            &format!("/v1/tickets/{ticket}/attachments"),
            None,
        )
        .await;
    let attachment = listed.body[0]["id"].as_str().unwrap().to_string();
    let url = format!("/v1/attachments/{attachment}/content");
    let key: String = sqlx::query_scalar("SELECT storage_key FROM penfii.files WHERE id = $1")
        .bind(file)
        .fetch_one(&env.pool)
        .await
        .unwrap();

    // The object storage is stopped; the same database serves the requests.
    let down = penfii_http_api::router_from(penfii_http_api::RouterConfig {
        objects: Some(common::stopped_store()),
        ..penfii_http_api::RouterConfig::new(env.pool.clone(), common::limits(), false)
    });
    for range in [None, Some("bytes=0-0")] {
        let reply = get_from(&down, &editor, &url, range).await;
        assert_eq!(
            reply.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{}",
            reply.body
        );
        assert_eq!(reply.body["code"], "storage_unavailable");
        assert_eq!(reply.body["retryAfterSeconds"], 5);
        let text = reply.body.to_string();
        assert!(
            !text.contains("127.0.0.1") && !text.contains(&key) && !text.contains("outage-"),
            "nothing about the store: {text}"
        );
    }
    // Access is decided before the store is asked: no access and no such attachment stay 404.
    let outsider = env.outsider().await;
    assert_eq!(
        get_from(&down, &outsider, &url, None).await.status,
        StatusCode::NOT_FOUND
    );
    let unknown = format!("/v1/attachments/{}/content", Uuid::new_v4());
    assert_eq!(
        get_from(&down, &editor, &unknown, None).await.status,
        StatusCode::NOT_FOUND
    );
    // Work that PostgreSQL serves goes on.
    let read = get_from(&down, &editor, &format!("/v1/tickets/{ticket}"), None).await;
    assert_eq!(read.status, StatusCode::OK, "{}", read.body);
    let comment = raw(
        &down,
        "POST",
        &format!("/v1/tickets/{ticket}/comments"),
        Some(&editor.cookie),
        Some(json!({"bodyMd": "while the store is down"})),
        None,
    )
    .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);

    // The store is back: the same attachment whole and in part.
    let whole = get_from(&env.app, &editor, &url, None).await;
    assert_eq!(whole.status, StatusCode::OK);
    assert_eq!(whole.bytes, content);
    let first = get_from(&env.app, &editor, &url, Some("bytes=0-0")).await;
    assert_eq!(first.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(first.bytes, content[..1]);
    assert_eq!(header(&first, "content-range"), "bytes 0-0/4096");
    assert!(header(&first, "content-disposition").starts_with("attachment"));

    // An object that is gone while PostgreSQL still has the file is not an outage: an internal
    // error, with nothing about the store in the answer.
    env.objects.delete(&key).await.unwrap();
    let gone = get_from(&env.app, &editor, &url, None).await;
    assert_eq!(
        gone.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{}",
        gone.body
    );
    assert_eq!(gone.body["code"], "internal");
    assert!(!gone.body.to_string().contains(&key));
}

/// A description with a table, a code block and a link to an attached file.
fn description(file: &str) -> String {
    format!(
        "**Release** notes\n\n| step | state |\n| --- | --- |\n| build | ok |\n\n```sh\nmake ci\n```\n\nSee [notes.txt](penfii:file/{file}) for more."
    )
}

fn description_without_file() -> String {
    "**Release** notes\n\n| step | state |\n| --- | --- |\n| build | ok |\n\n```sh\nmake ci\n```\n\nSee notes.txt for more.".to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_carries_its_files_as_files_of_its_own_or_only_their_names(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let file = env.upload(&editor, "notes.txt", b"hello copy").await;
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(
                json!({"title": "with a file", "hierarchyKind": "TASK", "fileIds": [file],
                        "descriptionMd": description(&file.to_string())}),
            ),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let source = created.body["id"].as_str().unwrap().to_string();
    // Without the option the copy holds no file and says so.
    let plain = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{source}/commands/copy"),
            Some(&editor.cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"targetProjectId": project})),
        ),
    )
    .await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.body);
    let none: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_attachments WHERE ticket_id=$1")
            .bind(
                plain.body["ticket"]["id"]
                    .as_str()
                    .unwrap()
                    .parse::<Uuid>()
                    .unwrap(),
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(none, 0);
    // The description is the source's Markdown, byte for byte, with the uncopied file left as its name (PFI-056/101).
    assert_eq!(
        plain.body["ticket"]["descriptionMd"],
        description_without_file(),
        "{}",
        plain.body
    );

    let with = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{source}/commands/copy"),
            Some(&editor.cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"targetProjectId": project, "include": {"attachments": true}})),
        ),
    )
    .await;
    assert_eq!(with.status, StatusCode::CREATED, "{}", with.body);
    let new_id: Uuid = with.body["ticket"]["id"].as_str().unwrap().parse().unwrap();
    let copied: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id=$1 AND comment_id IS NULL",
    )
    .bind(new_id)
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(copied.len(), 1);
    assert_ne!(copied[0], file, "the copy has a file of its own");
    // The link names the copy's own file; everything else is unchanged.
    assert_eq!(
        with.body["ticket"]["descriptionMd"],
        description(&copied[0].to_string()),
        "{}",
        with.body
    );
    assert!(env.has_object(copied[0]).await);
    let state: String = sqlx::query_scalar("SELECT state FROM penfii.files WHERE id=$1")
        .bind(copied[0])
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(state, "AVAILABLE");
    // The source keeps its own file untouched.
    assert!(env.has_object(file).await);
}

/// CONTRACT 3: a `penfii:file` link in a Ticket description, a Ticket comment or a Doc comment must name a file of that
/// very object: one bound by the same request when it is written, one already on it when it is edited. Anything else
/// (an upload not sent along, a file of another comment, of the body, or somebody else's) is `file_unusable` with the
/// index of the link, and nothing is saved.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn file_links_in_tickets_and_comments_must_name_their_own_files(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let link = |file: Uuid| format!("text\n\n![shot](penfii:file/{file})");
    let unusable = |reply: &Reply, what: &str| {
        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{what}: {}",
            reply.body
        );
        assert_eq!(
            reply.body["code"], "file_unusable",
            "{what}: {}",
            reply.body
        );
        assert_eq!(reply.body["index"], 0, "{what}: {}", reply.body);
    };

    // Ticket description, on create.
    let body_file = env.upload(&editor, "body.png", b"\x89PNG\r\n\x1a\nb").await;
    let tickets = format!("/v1/projects/{project}/tickets");
    let refused = env
        .send(
            &editor,
            "POST",
            &tickets,
            Some(json!({"title": "files", "hierarchyKind": "TASK", "descriptionMd": link(body_file)})),
        )
        .await;
    unusable(&refused, "create without fileIds");
    let theirs = env
        .upload(&env.owner, "theirs.png", b"\x89PNG\r\n\x1a\nt")
        .await;
    let refused = env
        .send(
            &editor,
            "POST",
            &tickets,
            Some(json!({"title": "files", "hierarchyKind": "TASK", "descriptionMd": link(theirs), "fileIds": [theirs]})),
        )
        .await;
    unusable(&refused, "somebody else's upload");
    let created = env
        .send(
            &editor,
            "POST",
            &tickets,
            Some(json!({"title": "files", "hierarchyKind": "TASK", "descriptionMd": link(body_file), "fileIds": [body_file]})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let ticket = created.body["id"].as_str().unwrap().to_string();
    let tickets_made: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE project_id = $1::uuid")
            .bind(&project)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(tickets_made, 1, "refused writes left nothing");

    // Ticket comments: the comment's own files only.
    let comments = format!("/v1/tickets/{ticket}/comments");
    let comment_file = env
        .upload(&editor, "comment.png", b"\x89PNG\r\n\x1a\nc")
        .await;
    unusable(
        &env.send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": link(comment_file)})),
        )
        .await,
        "comment without fileIds",
    );
    unusable(
        &env.send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": link(body_file)})),
        )
        .await,
        "comment naming the description's file",
    );
    let with_file = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": link(comment_file), "fileIds": [comment_file]})),
        )
        .await;
    assert_eq!(with_file.status, StatusCode::CREATED, "{}", with_file.body);
    let plain = env
        .send(&editor, "POST", &comments, Some(json!({"bodyMd": "plain"})))
        .await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.body);
    let plain_path = format!("{comments}/{}", plain.body["id"].as_str().unwrap());
    unusable(
        &env.send(
            &editor,
            "PATCH",
            &plain_path,
            Some(json!({"expectedVersion": plain.body["version"], "bodyMd": link(comment_file)})),
        )
        .await,
        "edit naming another comment's file",
    );
    let own_path = format!("{comments}/{}", with_file.body["id"].as_str().unwrap());
    let kept = env
        .send(
            &editor,
            "PATCH",
            &own_path,
            Some(json!({"expectedVersion": with_file.body["version"], "bodyMd": format!("{} again", link(comment_file))})),
        )
        .await;
    assert_eq!(kept.status, StatusCode::OK, "{}", kept.body);

    // Ticket description, on edit: the body's files, not a comment's.
    let edit = format!("/v1/tickets/{ticket}");
    unusable(
        &common::send(
            &env.app,
            common::request(
                "PATCH",
                &edit,
                Some(&editor.cookie),
                Some("qa-file-link-edit-refused"),
                Some(json!({"expectedRevision": 1, "descriptionMd": link(comment_file)})),
            ),
        )
        .await,
        "description naming a comment's file",
    );
    let edited = common::send(
        &env.app,
        common::request(
            "PATCH",
            &edit,
            Some(&editor.cookie),
            Some("qa-file-link-edit"),
            Some(json!({"expectedRevision": 1, "descriptionMd": format!("{} edited", link(body_file))})),
        ),
    )
    .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.body);

    // Doc comments: the same rule.
    let page = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "Files", "visibility": "WORKSPACE", "contentMd": "page"})),
        )
        .await;
    assert_eq!(page.status, StatusCode::CREATED, "{}", page.body);
    let doc_comments = format!("/v1/docs/{}/comments", page.body["id"].as_str().unwrap());
    let doc_file = env
        .upload(&env.owner, "doc.png", b"\x89PNG\r\n\x1a\nd")
        .await;
    unusable(
        &env.send(
            &env.owner,
            "POST",
            &doc_comments,
            Some(json!({"bodyMd": link(doc_file)})),
        )
        .await,
        "doc comment without fileIds",
    );
    let doc_with = env
        .send(
            &env.owner,
            "POST",
            &doc_comments,
            Some(json!({"bodyMd": link(doc_file), "fileIds": [doc_file]})),
        )
        .await;
    assert_eq!(doc_with.status, StatusCode::CREATED, "{}", doc_with.body);
    let doc_plain = env
        .send(
            &env.owner,
            "POST",
            &doc_comments,
            Some(json!({"bodyMd": "plain"})),
        )
        .await;
    assert_eq!(doc_plain.status, StatusCode::CREATED, "{}", doc_plain.body);
    unusable(
        &env.send(
            &env.owner,
            "PATCH",
            &format!("{doc_comments}/{}", doc_plain.body["id"].as_str().unwrap()),
            Some(json!({"bodyMd": link(doc_file)})),
        )
        .await,
        "doc comment edit naming another comment's file",
    );
    let doc_kept = env
        .send(
            &env.owner,
            "PATCH",
            &format!("{doc_comments}/{}", doc_with.body["id"].as_str().unwrap()),
            Some(json!({"bodyMd": format!("{} again", link(doc_file))})),
        )
        .await;
    assert_eq!(doc_kept.status, StatusCode::OK, "{}", doc_kept.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_edit_adds_the_editors_own_uploads_and_refuses_any_other_file(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let link = |file: Uuid| format!("![shot](penfii:file/{file})");
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "edit files", "hierarchyKind": "TASK"})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let ticket = created.body["id"].as_str().unwrap().to_string();
    let comments = format!("/v1/tickets/{ticket}/comments");
    let comment = env
        .send(&editor, "POST", &comments, Some(json!({"bodyMd": "first"})))
        .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);
    let comment_id: Uuid = comment.body["id"].as_str().unwrap().parse().unwrap();
    let path = format!("{comments}/{comment_id}");
    let bound = |file: Uuid| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, Option<Uuid>>(
                "SELECT comment_id FROM penfii.ticket_attachments WHERE file_id=$1",
            )
            .bind(file)
            .fetch_all(&pool)
            .await
            .unwrap()
        }
    };
    let body_now = || {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT body_md FROM penfii.ticket_comments WHERE id=$1",
            )
            .bind(comment_id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };

    // Refused: the link names an upload that is not sent with the edit.
    let mine = env.upload(&editor, "mine.png", b"\x89PNG\r\n\x1a\nm").await;
    let refused = env
        .send(
            &editor,
            "PATCH",
            &path,
            Some(json!({"expectedVersion": 1, "bodyMd": format!("first {}", link(mine))})),
        )
        .await;
    assert_eq!(
        refused.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        refused.body
    );
    assert_eq!(refused.body["code"], "file_unusable", "{}", refused.body);
    // Refused: somebody else's upload, even when it is named in fileIds.
    let theirs = env
        .upload(&env.owner, "theirs.png", b"\x89PNG\r\n\x1a\nt")
        .await;
    let refused = env
        .send(&editor, "PATCH", &path, Some(json!({"expectedVersion": 1, "bodyMd": format!("first {}", link(theirs)), "fileIds": [theirs]})))
        .await;
    assert_eq!(
        refused.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        refused.body
    );
    assert_eq!(refused.body["code"], "file_unusable", "{}", refused.body);
    assert_eq!(refused.body["index"], 0, "{}", refused.body);
    // Refused: a file attached elsewhere (another comment), named only in fileIds.
    let other = env
        .upload(&editor, "other.png", b"\x89PNG\r\n\x1a\no")
        .await;
    let elsewhere = env
        .send(
            &editor,
            "POST",
            &comments,
            Some(json!({"bodyMd": link(other), "fileIds": [other]})),
        )
        .await;
    assert_eq!(elsewhere.status, StatusCode::CREATED, "{}", elsewhere.body);
    let refused = env
        .send(
            &editor,
            "PATCH",
            &path,
            Some(json!({"expectedVersion": 1, "bodyMd": "first", "fileIds": [mine, other]})),
        )
        .await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(refused.body["code"], "file_attached", "{}", refused.body);
    // Nothing a refused edit named was bound, and the text did not change.
    assert!(bound(mine).await.is_empty(), "a refused edit binds nothing");
    assert!(
        bound(theirs).await.is_empty(),
        "a refused edit binds nothing"
    );
    assert_eq!(body_now().await, "first");

    // Accepted: the editor's own upload, linked and sent with the edit, is bound to this comment.
    let accepted = env
        .send(&editor, "PATCH", &path, Some(json!({"expectedVersion": 1, "bodyMd": format!("first {}", link(mine)), "fileIds": [mine]})))
        .await;
    assert_eq!(accepted.status, StatusCode::OK, "{}", accepted.body);
    assert_eq!(bound(mine).await, vec![Some(comment_id)]);
    assert_eq!(
        accepted.body["attachments"].as_array().unwrap().len(),
        1,
        "{}",
        accepted.body
    );
    // Accepted: a later edit keeps the link to the comment's own file without naming it, or naming it again.
    for files in [json!([]), json!([mine])] {
        let version = env
            .send(&editor, "GET", &comments, None)
            .await
            .body
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == json!(comment_id.to_string()))
            .unwrap()["version"]
            .clone();
        let again = env
            .send(&editor, "PATCH", &path, Some(json!({"expectedVersion": version, "bodyMd": format!("second {}", link(mine)), "fileIds": files})))
            .await;
        assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    }
    assert_eq!(bound(mine).await, vec![Some(comment_id)], "bound once");
    // A file of another comment (even the editor's own) cannot be named without sending it, and stays where it is.
    let refused = env
        .send(
            &editor,
            "PATCH",
            &path,
            Some(json!({"bodyMd": format!("x {}", link(other))})),
        )
        .await;
    assert_eq!(refused.body["code"], "file_unusable", "{}", refused.body);
    assert_eq!(bound(other).await.len(), 1);
}

/// A description can name a file the copier cannot read (text written before links were checked, or a file whose
/// Ticket moved out of the copier's reach). The copy must not carry it: no link, no name, no copied object.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_drops_a_file_the_copier_cannot_read_without_leaking_its_name(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    // A project of a team the editor is not in, with a file on one of its Tickets.
    let team = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/teams", env.ws),
            Some(
                json!({"name": "Secret", "members": [{"userId": env.owner.id, "role": "MANAGER"}]}),
            ),
        )
        .await;
    assert_eq!(team.status, StatusCode::CREATED, "{}", team.body);
    let secret_project = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/projects", env.ws),
            Some(json!({"name": "Secret", "teamIds": [team.body["id"]]})),
        )
        .await;
    assert_eq!(
        secret_project.status,
        StatusCode::CREATED,
        "{}",
        secret_project.body
    );
    let hidden = env
        .upload(&env.owner, "secret-plan.png", b"\x89PNG\r\n\x1a\ns")
        .await;
    let secret_ticket = env
        .send(
            &env.owner,
            "POST",
            &format!(
                "/v1/projects/{}/tickets",
                secret_project.body["id"].as_str().unwrap()
            ),
            Some(
                json!({"title": "secret", "hierarchyKind": "TASK", "fileIds": [hidden],
                        "descriptionMd": format!("![secret-plan.png](penfii:file/{hidden})")}),
            ),
        )
        .await;
    assert_eq!(
        secret_ticket.status,
        StatusCode::CREATED,
        "{}",
        secret_ticket.body
    );
    let peek = env
        .send(
            &editor,
            "GET",
            &format!("/v1/tickets/{}", secret_ticket.body["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(
        peek.status,
        StatusCode::NOT_FOUND,
        "the editor cannot open the secret Ticket"
    );

    // The editor's Ticket names that file and one of its own.
    let own = env.upload(&editor, "mine.txt", b"mine").await;
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(
                json!({"title": "names a hidden file", "hierarchyKind": "TASK", "fileIds": [own],
                        "descriptionMd": format!("Mine: [mine.txt](penfii:file/{own})")}),
            ),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let source: Uuid = created.body["id"].as_str().unwrap().parse().unwrap();
    sqlx::query("UPDATE penfii.tickets SET description_md=$2 WHERE id=$1")
        .bind(source)
        .bind(format!("Mine: [mine.txt](penfii:file/{own})\n\nPlan: ![secret-plan.png](penfii:file/{hidden}) end"))
        .execute(&env.pool)
        .await
        .unwrap();
    let files_before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.files")
        .fetch_one(&env.pool)
        .await
        .unwrap();

    for include in [json!({}), json!({"attachments": true})] {
        let copy = common::send(
            &env.app,
            common::request(
                "POST",
                &format!("/v1/tickets/{source}/commands/copy"),
                Some(&editor.cookie),
                Some(&Uuid::new_v4().to_string()),
                Some(json!({"targetProjectId": project, "include": include})),
            ),
        )
        .await;
        assert_eq!(copy.status, StatusCode::CREATED, "{}", copy.body);
        let text = copy.body["ticket"]["descriptionMd"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            !text.contains(&hidden.to_string()),
            "no link to the hidden file: {text}"
        );
        assert!(!text.contains("secret-plan"), "not even its name: {text}");
        assert!(
            text.starts_with("Mine: ") && text.ends_with("end"),
            "the rest is kept: {text}"
        );
        let copy_id: Uuid = copy.body["ticket"]["id"].as_str().unwrap().parse().unwrap();
        let held: Vec<String> = sqlx::query_scalar(
            "SELECT f.filename FROM penfii.ticket_attachments a JOIN penfii.files f ON f.id=a.file_id WHERE a.ticket_id=$1",
        )
        .bind(copy_id)
        .fetch_all(&env.pool)
        .await
        .unwrap();
        assert!(!held.iter().any(|name| name.contains("secret")), "{held:?}");
    }
    // Only the editor's own file was copied (once, with attachments); nothing was made from the hidden one.
    let files_after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.files")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(files_after, files_before + 1);
}

/// What a write fixture sends, with its placeholder ids replaced by real ones.
fn fixture_text(value: &Value, ids: &[(&str, String)]) -> Value {
    let mut text = value.to_string();
    for (from, to) in ids {
        text = text.replace(from, to);
    }
    serde_json::from_str(&text).unwrap()
}

/// The status and code a write fixture expects, and for a success the stored text.
fn assert_fixture(
    case: &Value,
    reply: &Reply,
    stored: Option<&Value>,
    expected_text: Option<&Value>,
) {
    let expect = &case["expect"];
    let status = expect["status"].as_u64().unwrap();
    assert_eq!(
        u64::from(reply.status.as_u16()),
        status,
        "{case}: {}",
        reply.body
    );
    if let Some(code) = expect["code"].as_str() {
        assert_eq!(reply.body["code"], code, "{case}: {}", reply.body);
    }
    if let (Some(stored), Some(expected)) = (stored, expected_text) {
        assert_eq!(stored, expected, "{case}: {}", reply.body);
    }
}

/// The HTTP cases of the shared write fixtures (`contracts/markdown-fixtures/write.json`): each is sent as the web
/// client sends it and checked against what the case expects, including what a refusal leaves behind.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_shared_write_fixtures_hold_over_http(pool: PgPool) {
    let env = setup(pool).await;
    let writer = env.person("writer", "MEMBER").await;
    let reader = env.person("reader", "MEMBER").await;
    let project = project_with_editor(&env, &writer).await;
    // Channels are made by an admin, and the messages are the owner's.
    let chat = &env.owner;
    let channel = |name: &'static str, visibility: &'static str| {
        let env = &env;
        async move {
            let made = env
                .send(
                    chat,
                    "POST",
                    &format!("/v1/workspaces/{}/channels", env.ws),
                    Some(json!({"name": name, "visibility": visibility})),
                )
                .await;
            assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
            made.body["id"].as_str().unwrap().to_string()
        }
    };
    let open = channel("fixtures", "PUBLIC").await;
    let private = channel("fixtures-private", "PRIVATE").await;
    let ticket = env.ticket(&project, "fixtures").await;
    let messages_in = |conversation: &str| {
        let pool = env.pool.clone();
        let conversation: Uuid = conversation.parse().unwrap();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.messages WHERE conversation_id = $1",
            )
            .bind(conversation)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let ids = [
        // A real person in the Workspace who is not in the private Channel.
        (
            "66666666-6666-4666-8666-666666666666",
            reader.id.to_string(),
        ),
    ];

    let mut ran = Vec::new();
    for case in common::write_fixtures::cases("http") {
        let id = case["id"].as_str().unwrap();
        let request = fixture_text(&case["request"], &ids);
        let expect = fixture_text(&case["expect"], &ids);
        let stored = expect.get("storedBody");
        match case["surface"].as_str().unwrap() {
            "message.send" if id == "idempotent-replay" => {
                let key = Uuid::new_v4().to_string();
                let path = format!("/v1/conversations/{open}/messages");
                let post = |body: &Value| {
                    common::send(
                        &env.app,
                        common::request(
                            "POST",
                            &path,
                            Some(&chat.cookie),
                            Some(&key),
                            Some(json!({"bodyMd": body})),
                        ),
                    )
                };
                let before = messages_in(&open).await;
                let first = post(&request["body"]).await;
                assert_fixture(&case, &first, None, None);
                let again = post(&request["body"]).await;
                assert_eq!(
                    u64::from(again.status.as_u16()),
                    expect["replay"]["status"],
                    "{case}: {}",
                    again.body
                );
                assert_eq!(
                    again.body["id"], first.body["id"],
                    "{case}: the same message"
                );
                // The fingerprint is the exact text: other bytes with the same key are a conflict, and stored nowhere.
                let other = post(&json!(format!("{} ", request["body"].as_str().unwrap()))).await;
                assert_eq!(other.status, StatusCode::CONFLICT, "{case}: {}", other.body);
                assert_eq!(other.body["code"], "idempotency_conflict");
                assert_eq!(messages_in(&open).await, before + 1, "{case}: one message");
            }
            "message.send" => {
                let mut files = Vec::new();
                for file in request["fileIds"].as_array().into_iter().flatten() {
                    assert_eq!(file, "<attached-file>", "{case}");
                    files.push(env.upload(chat, "only.txt", b"only").await);
                }
                let mentions_reader = request["body"]
                    .as_str()
                    .unwrap()
                    .contains(&reader.id.to_string());
                let conversation = if mentions_reader { &private } else { &open };
                let before = messages_in(conversation).await;
                let reply = env
                    .send(
                        chat,
                        "POST",
                        &format!("/v1/conversations/{conversation}/messages"),
                        Some(json!({"bodyMd": request["body"], "fileIds": files})),
                    )
                    .await;
                assert_fixture(&case, &reply, Some(&reply.body["bodyMd"]), stored);
                if !reply.status.is_success() {
                    assert_eq!(
                        messages_in(conversation).await,
                        before,
                        "{case}: a refusal stores nothing"
                    );
                }
                if expect.get("notified") == Some(&json!(false)) {
                    let mut registry = penfii_core::consumers::registry(None, None);
                    registry.backoff_base_secs = 0;
                    registry.max_backoff_secs = 0;
                    penfii_core::events::run_until_idle(&env.pool, &registry)
                        .await
                        .unwrap();
                    let told: i64 = sqlx::query_scalar(
                        "SELECT count(*) FROM penfii.inbox_items WHERE recipient_id = $1 AND notification_kind LIKE 'mention%'",
                    )
                    .bind(reader.id)
                    .fetch_one(&env.pool)
                    .await
                    .unwrap();
                    assert_eq!(told, 0, "{case}: the person cannot read the Channel");
                }
            }
            "http.message.send" => {
                let before = messages_in(&open).await;
                let reply = env
                    .send(
                        chat,
                        "POST",
                        &format!("/v1/conversations/{open}/messages"),
                        Some(request.clone()),
                    )
                    .await;
                assert_fixture(&case, &reply, None, None);
                assert_eq!(
                    reply.body["field"], expect["field"],
                    "{case}: {}",
                    reply.body
                );
                assert_eq!(reply.body["hint"], expect["hint"], "{case}: {}", reply.body);
                assert_eq!(
                    messages_in(&open).await,
                    before,
                    "{case}: nothing is stored"
                );
            }
            "message.delete" => {
                let sent = env
                    .send(
                        chat,
                        "POST",
                        &format!("/v1/conversations/{open}/messages"),
                        Some(json!({"bodyMd": "before"})),
                    )
                    .await;
                assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
                let message = sent.body["id"].as_str().unwrap().to_string();
                let reply = common::send(
                    &env.app,
                    common::request(
                        "DELETE",
                        &format!("/v1/messages/{message}"),
                        Some(&chat.cookie),
                        Some(&Uuid::new_v4().to_string()),
                        None,
                    ),
                )
                .await;
                assert_fixture(&case, &reply, None, None);
                assert_eq!(
                    reply.body["deleted"], expect["deleted"],
                    "{case}: {}",
                    reply.body
                );
                assert!(
                    reply.body["bodyMd"].is_null(),
                    "{case}: a reader gets no text"
                );
                let (body, deleted): (String, bool) = sqlx::query_as(
                    "SELECT body_md, deleted_at IS NOT NULL FROM penfii.messages WHERE id = $1::uuid",
                )
                .bind(&message)
                .fetch_one(&env.pool)
                .await
                .unwrap();
                assert_eq!(
                    (json!(body), deleted),
                    (expect["body"].clone(), true),
                    "{case}"
                );
                let history = env
                    .send(
                        chat,
                        "GET",
                        &format!("/v1/messages/{message}/history"),
                        None,
                    )
                    .await;
                assert_eq!(history.status, StatusCode::OK, "{}", history.body);
                assert_eq!(expect["previousVersionKept"], true);
                assert_eq!(
                    history.body["versions"][0]["bodyMd"], "before",
                    "{case}: {}",
                    history.body
                );
            }
            "ticket.create" => {
                let reply = env
                    .send(
                        &writer,
                        "POST",
                        &format!("/v1/projects/{project}/tickets"),
                        Some(json!({"title": request["title"], "hierarchyKind": "TASK", "descriptionMd": request["description"]})),
                    )
                    .await;
                assert_fixture(&case, &reply, Some(&reply.body["descriptionMd"]), stored);
            }
            "ticket.comment" => {
                let comments = format!("/v1/tickets/{ticket}/comments");
                let count = || {
                    let pool = env.pool.clone();
                    async move {
                        sqlx::query_scalar::<_, i64>(
                            "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id = $1",
                        )
                        .bind(ticket)
                        .fetch_one(&pool)
                        .await
                        .unwrap()
                    }
                };
                // The fixture's file id, and a real upload of the writer's that is not attached: both are unusable.
                let mut bodies = vec![request["body"].clone()];
                if id == "file-not-attached" {
                    let loose = env
                        .upload(&writer, "loose.png", b"\x89PNG\r\n\x1a\nl")
                        .await;
                    bodies.push(fixture_text(
                        &request["body"],
                        &[("44444444-4444-4444-8444-444444444444", loose.to_string())],
                    ));
                }
                for body in bodies {
                    let before = count().await;
                    let reply = env
                        .send(
                            &writer,
                            "POST",
                            &comments,
                            Some(json!({"bodyMd": body, "fileIds": request.get("fileIds").cloned().unwrap_or(json!([]))})),
                        )
                        .await;
                    assert_fixture(&case, &reply, Some(&reply.body["bodyMd"]), stored);
                    if !reply.status.is_success() {
                        assert_eq!(count().await, before, "{case}: a refusal stores nothing");
                    }
                }
            }
            "doc.create" | "doc.save" => {
                let content = if case["surface"] == "doc.create" {
                    &request["content"]
                } else {
                    &json!("first")
                };
                let created = env
                    .send(
                        &writer,
                        "POST",
                        &format!("/v1/workspaces/{}/docs", env.ws),
                        Some(json!({"title": request["title"].as_str().unwrap_or("t"), "visibility": "WORKSPACE", "contentMd": content})),
                    )
                    .await;
                let page = created.body["id"].as_str().map(str::to_string);
                let reply = if case["surface"] == "doc.create" {
                    created
                } else {
                    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
                    env.send(
                        &writer,
                        "PUT",
                        &format!("/v1/docs/{}/content", page.as_ref().unwrap()),
                        Some(json!({"expectedRevisionNo": created.body["revisionNo"], "title": "t", "contentMd": request["content"]})),
                    )
                    .await
                };
                let read = env
                    .send(&writer, "GET", &format!("/v1/docs/{}", page.unwrap()), None)
                    .await;
                assert_eq!(read.status, StatusCode::OK, "{}", read.body);
                assert_fixture(&case, &reply, Some(&read.body["contentMd"]), stored);
            }
            other => panic!("{id}: no HTTP surface {other}"),
        }
        ran.push(id.to_owned());
    }
    assert_eq!(ran.len(), 15, "{ran:?}");

    // The Inbox check above can see a mention: the same person mentioned where they may read is told.
    let joined = env
        .send(&reader, "POST", &format!("/v1/channels/{open}/join"), None)
        .await;
    assert!(joined.status.is_success(), "{}", joined.body);
    let sent = env
        .send(
            chat,
            "POST",
            &format!("/v1/conversations/{open}/messages"),
            Some(json!({"bodyMd": format!("[@](penfii:user/{})", reader.id)})),
        )
        .await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&env.pool, &registry)
        .await
        .unwrap();
    let told: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.inbox_items WHERE recipient_id = $1 AND notification_kind LIKE 'mention%'",
    )
    .bind(reader.id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(told, 1);
}

/// Every route that takes a body refuses the field of v0.5.4 by name (CONTRACT 6.1), even next to the new one, and
/// changes nothing: an old client can never have its JSON read as Markdown or lose the text without being told.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_route_that_takes_a_body_refuses_the_old_field_and_changes_nothing(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let owner = &env.owner;
    let old = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "old"}]}]});
    let created = |reply: Reply| {
        assert!(reply.status.is_success(), "{}", reply.body);
        reply.body
    };

    // One of each object, with the text it must keep.
    let page = created(
        env.send(
            owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "kept", "visibility": "WORKSPACE", "contentMd": "page text"})),
        )
        .await,
    );
    let page_id = page["id"].as_str().unwrap().to_string();
    let doc_comment = created(
        env.send(
            owner,
            "POST",
            &format!("/v1/docs/{page_id}/comments"),
            Some(json!({"bodyMd": "doc comment"})),
        )
        .await,
    );
    let ticket = created(
        env.send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "kept", "hierarchyKind": "TASK", "descriptionMd": "description"})),
        )
        .await,
    );
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let ticket_comment = created(
        env.send(
            &editor,
            "POST",
            &format!("/v1/tickets/{ticket_id}/comments"),
            Some(json!({"bodyMd": "comment"})),
        )
        .await,
    );
    let channel = created(
        env.send(
            owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "renamed", "visibility": "PUBLIC"})),
        )
        .await,
    );
    let channel_id = channel["id"].as_str().unwrap().to_string();
    let message = created(
        env.send(
            owner,
            "POST",
            &format!("/v1/conversations/{channel_id}/messages"),
            Some(json!({"bodyMd": "message"})),
        )
        .await,
    );
    let message_id = message["id"].as_str().unwrap().to_string();
    let counts = || {
        let pool = env.pool.clone();
        async move {
            sqlx::query_as::<_, (i64, i64, i64, i64, i64)>(
                "SELECT (SELECT count(*) FROM penfii.doc_pages), (SELECT count(*) FROM penfii.doc_comments),
                        (SELECT count(*) FROM penfii.tickets), (SELECT count(*) FROM penfii.ticket_comments),
                        (SELECT count(*) FROM penfii.messages)",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let before = counts().await;

    let routes: Vec<(&Person, &str, String, Value, &str, &str)> = vec![
        (
            owner,
            "POST",
            format!("/v1/workspaces/{}/docs", env.ws),
            json!({"title": "new", "visibility": "WORKSPACE", "content": old}),
            "content",
            "contentMd",
        ),
        (
            owner,
            "PUT",
            format!("/v1/docs/{page_id}/content"),
            json!({"expectedRevisionNo": page["revisionNo"], "title": "kept", "content": old, "contentMd": "x"}),
            "content",
            "contentMd",
        ),
        (
            owner,
            "POST",
            format!("/v1/docs/{page_id}/comments"),
            json!({"body": old}),
            "body",
            "bodyMd",
        ),
        (
            owner,
            "PATCH",
            format!(
                "/v1/docs/{page_id}/comments/{}",
                doc_comment["id"].as_str().unwrap()
            ),
            json!({"body": old, "bodyMd": "x"}),
            "body",
            "bodyMd",
        ),
        (
            &editor,
            "POST",
            format!("/v1/projects/{project}/tickets"),
            json!({"title": "new", "hierarchyKind": "TASK", "description": old}),
            "description",
            "descriptionMd",
        ),
        (
            &editor,
            "PATCH",
            format!("/v1/tickets/{ticket_id}"),
            json!({"expectedRevision": ticket["revisionNo"], "description": old}),
            "description",
            "descriptionMd",
        ),
        (
            &editor,
            "POST",
            format!("/v1/tickets/{ticket_id}/comments"),
            json!({"body": old}),
            "body",
            "bodyMd",
        ),
        (
            &editor,
            "PATCH",
            format!(
                "/v1/tickets/{ticket_id}/comments/{}",
                ticket_comment["id"].as_str().unwrap()
            ),
            json!({"body": old, "bodyMd": "x"}),
            "body",
            "bodyMd",
        ),
        (
            owner,
            "POST",
            format!("/v1/conversations/{channel_id}/messages"),
            json!({"body": old}),
            "body",
            "bodyMd",
        ),
        (
            owner,
            "PATCH",
            format!("/v1/messages/{message_id}"),
            json!({"expectedVersion": message["version"], "body": old, "bodyMd": "x"}),
            "body",
            "bodyMd",
        ),
    ];
    for (who, method, path, body, field, new) in routes {
        let reply = common::send(
            &env.app,
            common::request(
                method,
                &path,
                Some(&who.cookie),
                Some(&Uuid::new_v4().to_string()),
                Some(body),
            ),
        )
        .await;
        let what = format!("{method} {path}");
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{what}: {}",
            reply.body
        );
        assert_eq!(
            reply.body["code"], "content_field_renamed",
            "{what}: {}",
            reply.body
        );
        assert_eq!(reply.body["field"], field, "{what}: {}", reply.body);
        assert_eq!(
            reply.body["hint"],
            format!("send `{new}` as a Markdown string; see docs/api.md#markdown"),
            "{what}"
        );
    }

    // Nothing was made and every text is as it was.
    assert_eq!(counts().await, before);
    let read = |path: String| {
        let env = &env;
        async move {
            let reply = env.send(owner, "GET", &path, None).await;
            assert_eq!(reply.status, StatusCode::OK, "{path}: {}", reply.body);
            reply.body
        }
    };
    let page = read(format!("/v1/docs/{page_id}")).await;
    assert_eq!(page["contentMd"], "page text");
    let doc_comments = read(format!("/v1/docs/{page_id}/comments")).await;
    assert!(
        doc_comments
            .to_string()
            .contains("\"bodyMd\":\"doc comment\""),
        "{doc_comments}"
    );
    let ticket = read(format!("/v1/tickets/{ticket_id}")).await;
    assert_eq!(ticket["descriptionMd"], "description");
    let ticket_comments = read(format!("/v1/tickets/{ticket_id}/comments")).await;
    assert!(
        ticket_comments
            .to_string()
            .contains("\"bodyMd\":\"comment\""),
        "{ticket_comments}"
    );
    let history = read(format!("/v1/messages/{message_id}/history")).await;
    assert_eq!(
        history["versions"],
        json!([]),
        "the message was never edited: {history}"
    );
    let messages = read(format!("/v1/conversations/{channel_id}/messages")).await;
    assert!(
        messages.to_string().contains("\"bodyMd\":\"message\""),
        "{messages}"
    );
}

/// Gives `who` a direct role in a project (test setup only).
async fn grant_role(env: &Env, project: &str, who: &Person, role: &str) {
    sqlx::query("INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1::text::uuid,$2,$3) ON CONFLICT (project_id,user_id) DO UPDATE SET role=EXCLUDED.role")
        .bind(project)
        .bind(who.id)
        .bind(role)
        .execute(&env.pool)
        .await
        .unwrap();
}

async fn body_attachment(env: &Env, who: &Person, ticket: &str) -> String {
    let listed = env
        .send(
            who,
            "GET",
            &format!("/v1/tickets/{ticket}/attachments"),
            None,
        )
        .await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.body);
    listed.body[0]["id"].as_str().unwrap().to_string()
}

/// PFI-056 #14: a copy holds files of its own, so deleting the source's file (or the copy's) never touches the other.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_a_file_on_either_side_of_a_copy_leaves_the_other_intact(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let project = project_with_editor(&env, &editor).await;
    let file = env.upload(&editor, "notes.txt", b"hello copy").await;
    let created = env
        .send(
            &editor,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(
                json!({"title": "with a file", "hierarchyKind": "TASK", "fileIds": [file],
                        "descriptionMd": description(&file.to_string())}),
            ),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let source = created.body["id"].as_str().unwrap().to_string();
    let copy_reply = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{source}/commands/copy"),
            Some(&editor.cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"targetProjectId": project, "include": {"attachments": true}})),
        ),
    )
    .await;
    assert_eq!(
        copy_reply.status,
        StatusCode::CREATED,
        "{}",
        copy_reply.body
    );
    let copy = copy_reply.body["ticket"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let copy_text = copy_reply.body["ticket"]["descriptionMd"].clone();
    let copy_file: Uuid = sqlx::query_scalar(
        "SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id=$1::text::uuid",
    )
    .bind(&copy)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    // The source's file goes: object and all. The copy keeps its own, readable, with its link unchanged.
    let source_att = body_attachment(&env, &editor, &source).await;
    let removed = env
        .send(
            &editor,
            "DELETE",
            &format!("/v1/tickets/{source}/attachments/{source_att}"),
            None,
        )
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{}", removed.body);
    env.settle_storage().await;
    assert!(
        !env.has_object(file).await,
        "the source's object is removed"
    );
    assert!(env.has_object(copy_file).await, "the copy's object stays");
    let copy_att = body_attachment(&env, &editor, &copy).await;
    let read = env
        .send(
            &editor,
            "GET",
            &format!("/v1/attachments/{copy_att}/content"),
            None,
        )
        .await;
    assert_eq!(read.status, StatusCode::OK);
    let reread = env
        .send(&editor, "GET", &format!("/v1/tickets/{copy}"), None)
        .await;
    assert_eq!(reread.body["descriptionMd"], copy_text);

    // And the other way round: a second copy, then its file goes; the first copy's file stays.
    let second = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{copy}/commands/copy"),
            Some(&editor.cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"targetProjectId": project, "include": {"attachments": true}})),
        ),
    )
    .await;
    assert_eq!(second.status, StatusCode::CREATED, "{}", second.body);
    let second_id = second.body["ticket"]["id"].as_str().unwrap().to_string();
    let second_att = body_attachment(&env, &editor, &second_id).await;
    let removed = env
        .send(
            &editor,
            "DELETE",
            &format!("/v1/tickets/{second_id}/attachments/{second_att}"),
            None,
        )
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{}", removed.body);
    env.settle_storage().await;
    assert!(
        env.has_object(copy_file).await,
        "the first copy's object stays"
    );
}

/// PFI-057 #16: after a Move the files linked in the body and in a comment open for readers of the target Project,
/// and no longer for someone who only reads the old one. The text is unchanged.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn file_links_of_a_moved_ticket_follow_it_to_the_target(pool: PgPool) {
    let env = setup(pool).await;
    let editor = env.person("editor", "MEMBER").await;
    let source_project = project_with_editor(&env, &editor).await;
    let target_project = project_with_editor(&env, &editor).await;
    let file = env.upload(&editor, "notes.txt", b"moving file").await;
    let shot = env
        .upload(&editor, "shot.png", b"\x89PNG\r\n\x1a\nshot")
        .await;
    let text = description(&file.to_string());
    let created = env
        .send(&editor, "POST", &format!("/v1/projects/{source_project}/tickets"),
            Some(json!({"title": "mover", "hierarchyKind": "TASK", "fileIds": [file], "descriptionMd": text})))
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let ticket = created.body["id"].as_str().unwrap().to_string();
    let comment_text = format!("look ![shot.png](penfii:file/{shot})");
    let comment = env
        .send(
            &editor,
            "POST",
            &format!("/v1/tickets/{ticket}/comments"),
            Some(json!({"bodyMd": comment_text, "fileIds": [shot]})),
        )
        .await;
    assert_eq!(comment.status, StatusCode::CREATED, "{}", comment.body);
    let comment_att = comment.body["attachments"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let body_att = body_attachment(&env, &editor, &ticket).await;

    let target_reader = env.person("target-reader", "MEMBER").await;
    grant_role(&env, &target_project, &target_reader, "VIEWER").await;
    let source_reader = env.person("source-reader", "MEMBER").await;
    grant_role(&env, &source_project, &source_reader, "VIEWER").await;
    for att in [&body_att, &comment_att] {
        let path = format!("/v1/attachments/{att}/content");
        assert_eq!(
            env.send(&source_reader, "GET", &path, None).await.status,
            StatusCode::OK
        );
        assert_eq!(
            env.send(&target_reader, "GET", &path, None).await.status,
            StatusCode::NOT_FOUND
        );
    }

    let moved = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{ticket}/commands/move-to-project"),
            Some(&editor.cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"targetProjectId": target_project, "expectedRevision": created.body["revisionNo"]})),
        ),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{}", moved.body);
    for att in [&body_att, &comment_att] {
        let path = format!("/v1/attachments/{att}/content");
        assert_eq!(
            env.send(&target_reader, "GET", &path, None).await.status,
            StatusCode::OK,
            "{path}"
        );
        assert_eq!(
            env.send(&source_reader, "GET", &path, None).await.status,
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let read = env
        .send(
            &target_reader,
            "GET",
            &format!("/v1/tickets/{ticket}"),
            None,
        )
        .await;
    assert_eq!(read.body["descriptionMd"], text);
    let comments = env
        .send(
            &target_reader,
            "GET",
            &format!("/v1/tickets/{ticket}/comments"),
            None,
        )
        .await;
    assert_eq!(comments.body[0]["bodyMd"], comment_text);
    assert!(
        env.has_object(file).await && env.has_object(shot).await,
        "the move copies and deletes nothing"
    );
}

/// fix2 step 1 (leak): a file is read through the pages it is on. Someone who put their upload on a RESTRICTED Doc and
/// was then taken off that Doc cannot put the same file on a page others read (an open Doc) and so open it again for
/// themselves and the whole Workspace. A file they may still read can be put on another page, as before.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_of_a_restricted_doc_one_left_cannot_be_put_on_another_page(pool: PgPool) {
    let env = setup(pool).await;
    let uploader = env.person("uploader", "MEMBER").await;
    let reader = env.person("reader", "MEMBER").await;
    let body = crate::common::md_doc(
        &json!({"schema":"penfii.doc","version":1,"blocks":[
        {"id":"b1","type":"paragraph","props":{},"content":[{"type":"text","text":"x","styles":{}}],"children":[]}]}),
        true,
    );
    let secret = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(
                json!({"title": "Secret", "visibility": "RESTRICTED", "contentMd": body,
                "participants": [{"userId": uploader.id, "role": "EDITOR"}]}),
            ),
        )
        .await;
    assert_eq!(secret.status, StatusCode::CREATED, "{}", secret.body);
    let secret = secret.body["id"].as_str().unwrap().to_string();
    let open = env
        .send(
            &uploader,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "Open", "visibility": "WORKSPACE", "contentMd": body})),
        )
        .await;
    assert_eq!(open.status, StatusCode::CREATED, "{}", open.body);
    let open = open.body["id"].as_str().unwrap().to_string();

    let file = env.upload(&uploader, "salaries.csv", b"secret,1").await;
    let put = env
        .send(
            &uploader,
            "POST",
            &format!("/v1/docs/{secret}/files"),
            Some(json!({"fileId": file})),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK, "{}", put.body);

    // Still a participant: the same file may go on another page they edit.
    let kept = env.upload(&uploader, "kept.txt", b"kept").await;
    for page in [&secret, &open] {
        let put = env
            .send(
                &uploader,
                "POST",
                &format!("/v1/docs/{page}/files"),
                Some(json!({"fileId": kept})),
            )
            .await;
        assert_eq!(put.status, StatusCode::OK, "{}", put.body);
    }

    // Taken off the RESTRICTED Doc.
    let set = env
        .send(
            &env.owner,
            "PUT",
            &format!("/v1/docs/{secret}/participants"),
            Some(json!({"participants": [{"userId": env.owner.id, "role": "MANAGER"}]})),
        )
        .await;
    assert!(set.status.is_success(), "{}", set.body);
    assert_eq!(
        env.send(&uploader, "GET", &format!("/v1/files/{file}/content"), None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let again = env
        .send(
            &uploader,
            "POST",
            &format!("/v1/docs/{open}/files"),
            Some(json!({"fileId": file})),
        )
        .await;
    assert_eq!(again.status, StatusCode::NOT_FOUND, "{}", again.body);
    for who in [&uploader, &reader] {
        assert_eq!(
            env.send(who, "GET", &format!("/v1/files/{file}/content"), None)
                .await
                .status,
            StatusCode::NOT_FOUND
        );
    }
}

/// PFI-266: deleting a message deletes the files nothing else names; a file still named elsewhere stays.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_deleted_message_takes_its_own_files_with_it(pool: PgPool) {
    let env = setup(pool).await;
    let channel = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "general", "visibility": "PUBLIC"})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let channel = channel.body["id"].as_str().unwrap().to_string();
    let post = async |files: &[Uuid]| -> String {
        let sent = env
            .send(
                &env.owner,
                "POST",
                &format!("/v1/conversations/{channel}/messages"),
                Some(json!({"bodyMd": "with files", "fileIds": files})),
            )
            .await;
        assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
        sent.body["id"].as_str().unwrap().to_string()
    };
    let delete = async |message: &str| {
        let request = common::request(
            "DELETE",
            &format!("/v1/messages/{message}"),
            Some(&env.owner.cookie),
            Some(&Uuid::new_v4().to_string()),
            None,
        );
        let deleted = common::send(&env.app, request).await;
        assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.body);
    };

    let own = env.upload(&env.owner, "own.txt", b"own").await;
    let kept = env.upload(&env.owner, "kept.txt", b"kept").await;
    let message = post(&[own]).await;
    // The other message's file is also named by this one, as data of an earlier release could have it.
    post(&[kept]).await;
    sqlx::query(
        "INSERT INTO penfii.message_attachments (id, message_id, file_id) VALUES (gen_random_uuid(), $1, $2)",
    )
    .bind(message.parse::<Uuid>().unwrap())
    .bind(kept)
    .execute(&env.pool)
    .await
    .unwrap();

    delete(&message).await;
    assert!(env.file_row(own).await.0);
    assert!(!env.file_row(kept).await.0);
    let events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind = 'storage.file_delete'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(events, 1);
    let rows: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM penfii.message_attachments WHERE message_id = $1)
              + (SELECT count(*) FROM penfii.message_version_files WHERE message_id = $1)",
    )
    .bind(message.parse::<Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(rows, 0);
    assert!(env.has_object(own).await);
    env.settle_storage().await;
    assert!(!env.has_object(own).await);
    assert!(env.has_object(kept).await);

    // An attach on its way while the delete holds the file: it waits and is refused, never bound to a retired file.
    let raced = env.upload(&env.owner, "raced.txt", b"raced").await;
    let message = post(&[raced]).await;
    let mut held = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.files WHERE id = $1 FOR UPDATE")
        .bind(raced)
        .execute(&mut *held)
        .await
        .unwrap();
    let waiting = async |count: i64| loop {
        let blocked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&env.pool)
        .await
        .unwrap();
        if blocked >= count {
            break;
        }
        tokio::task::yield_now().await;
    };
    let attach_path = format!("/v1/conversations/{channel}/messages");
    let attach = async {
        waiting(1).await;
        env.send(
            &env.owner,
            "POST",
            &attach_path,
            Some(json!({"bodyMd": "again", "fileIds": [raced]})),
        )
        .await
    };
    let release = async {
        waiting(2).await;
        held.commit().await.unwrap();
    };
    let ((), attached, ()) = tokio::join!(delete(&message), attach, release);
    assert!(attached.status.is_client_error(), "{}", attached.body);
    assert!(env.file_row(raced).await.0);
    let bound: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.message_attachments WHERE file_id = $1")
            .bind(raced)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(bound, 0);
}

/// PFI-266: an upload that the store cannot take says whether to try again or to tell the administrator.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_upload_says_whether_storage_is_down_or_full(pool: PgPool) {
    let env = setup(pool).await;
    let created = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/files", env.ws),
            Some(json!({"filename": "a.txt", "byteSize": 3})),
        )
        .await;
    let path = format!("/v1/files/{}/content", created.body["id"].as_str().unwrap());
    let put = async || {
        raw(
            &env.app,
            "PUT",
            &path,
            Some(&env.owner.cookie),
            None,
            Some(b"abc".to_vec()),
        )
        .await
    };
    env.objects.fail_next_puts(1);
    let down = put().await;
    assert_eq!(
        down.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        down.body
    );
    assert_eq!(down.body["code"], "storage_unavailable");
    env.objects.fill_up(1);
    let full = put().await;
    assert_eq!(
        full.status,
        StatusCode::INSUFFICIENT_STORAGE,
        "{}",
        full.body
    );
    assert_eq!(full.body["code"], "storage_full");
    // The same upload works once there is room again.
    let done = put().await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
}

/// PFI-266: the storage card's numbers. A file counts once, under the first of Doc, Ticket, message; another
/// Workspace's files and a member's question are kept out.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn workspace_storage_counts_each_file_once(pool: PgPool) {
    let env = setup(pool).await;
    let member = env.person("member", "MEMBER").await;
    let created = |reply: Reply| {
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    };
    let project = project_with_editor(&env, &member).await;
    let ticket = env.ticket(&project, "holds a file").await;
    let page = created(
        env.send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "page", "visibility": "WORKSPACE"})),
        )
        .await,
    );
    let channel = created(
        env.send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "general", "visibility": "PUBLIC"})),
        )
        .await,
    );
    let in_doc = env.upload(&env.owner, "d.txt", b"1").await;
    let on_ticket = env.upload(&env.owner, "t.txt", b"22").await;
    let in_message = env.upload(&env.owner, "m.txt", b"333").await;
    env.upload(&env.owner, "u.txt", b"4444").await;
    let removed = env.upload(&env.owner, "r.txt", b"55555").await;
    let in_page = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/docs/{page}/files"),
            Some(json!({"fileId": in_doc})),
        )
        .await;
    assert_eq!(in_page.status, StatusCode::OK, "{}", in_page.body);
    created(
        env.send(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket}/attachments"),
            Some(json!({"fileId": on_ticket})),
        )
        .await,
    );
    created(
        env.send(
            &env.owner,
            "POST",
            &format!("/v1/conversations/{channel}/messages"),
            Some(json!({"bodyMd": "a file", "fileIds": [in_message]})),
        )
        .await,
    );
    // Named by a message as well as by the Ticket: counted once, as the Ticket's.
    sqlx::query(
        "INSERT INTO penfii.message_attachments (id, message_id, file_id)
         SELECT gen_random_uuid(), message_id, $1 FROM penfii.message_attachments LIMIT 1",
    )
    .bind(on_ticket)
    .execute(&env.pool)
    .await
    .unwrap();
    let dropped = env
        .send(&env.owner, "DELETE", &format!("/v1/files/{removed}"), None)
        .await;
    assert!(dropped.status.is_success(), "{}", dropped.body);
    let other = common::add_workspace(&env.pool, env.owner.id, "Elsewhere").await;
    sqlx::query("UPDATE penfii.files SET workspace_id = $1 WHERE id = $2")
        .bind(other)
        .bind(env.upload(&env.owner, "o.txt", b"666666").await)
        .execute(&env.pool)
        .await
        .unwrap();

    let path = format!("/v1/workspaces/{}/storage", env.ws);
    let refused = env.send(&member, "GET", &path, None).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.body);
    let storage = env.send(&env.owner, "GET", &path, None).await;
    assert_eq!(storage.status, StatusCode::OK, "{}", storage.body);
    let uses = |body: &Value| -> Vec<(String, i64, i64)> {
        body["files"]["byUse"]
            .as_array()
            .unwrap()
            .iter()
            .map(|one| {
                (
                    one["use"].as_str().unwrap().to_string(),
                    one["count"].as_i64().unwrap(),
                    one["bytes"].as_i64().unwrap(),
                )
            })
            .collect()
    };
    let expected = |pending: (i64, i64)| {
        [
            ("DOC", 1, 1),
            ("TICKET", 1, 2),
            ("MESSAGE", 1, 3),
            ("UNBOUND", 1, 4),
            ("REMOVED_PENDING", pending.0, pending.1),
        ]
        .map(|(name, count, bytes)| (name.to_string(), count, bytes))
        .to_vec()
    };
    assert_eq!(uses(&storage.body), expected((1, 5)));
    assert_eq!(storage.body["files"]["totalCount"], 5);
    assert_eq!(storage.body["files"]["totalBytes"], 15);
    assert!(storage.body["limits"]["fileMaxBytes"].is_i64());
    assert!(storage.body["limits"]["spaceCleanupDays"].is_null());

    let report = penfii_core::files::server_storage(&env.pool).await.unwrap();
    assert_eq!(report["deletionPending"], json!({"count": 1, "bytes": 5}));
    assert!(report["databaseBytes"].as_i64().unwrap() > 0);
    assert_eq!(report["largestTables"].as_array().unwrap().len(), 15);
    let elsewhere: Vec<&Value> = report["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["workspace"] == "Elsewhere")
        .collect();
    assert_eq!(elsewhere.len(), 1);
    assert_eq!(elsewhere[0]["bytes"], 6);
    // A removed file is not listed as taking space: only the line about waiting ones counts it.
    let listed: i64 = report["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["count"].as_i64().unwrap())
        .sum();
    assert_eq!(listed, 5);

    // Once the object is gone the removed file is no longer counted.
    env.settle_storage().await;
    let after = env.send(&env.owner, "GET", &path, None).await;
    assert_eq!(uses(&after.body), expected((0, 0)));
}

/// Waits, without a clock, until `count` sessions of this database wait for a lock.
async fn lock_waiters(pool: &PgPool, count: i64) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        tokio::task::yield_now().await;
    }
}

/// A channel with one message that carries one file: the channel's conversation, the message and the file.
async fn message_with_file(env: &Env) -> (String, Uuid) {
    let channel = env
        .send(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "general", "visibility": "PUBLIC"})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let file = env.upload(&env.owner, "f.txt", b"f").await;
    let sent = env
        .send(
            &env.owner,
            "POST",
            &format!(
                "/v1/conversations/{}/messages",
                channel.body["id"].as_str().unwrap()
            ),
            Some(json!({"bodyMd": "a file", "fileIds": [file]})),
        )
        .await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    (sent.body["id"].as_str().unwrap().to_string(), file)
}

async fn delete_message(env: &Env, message: &str, key: &str) -> Reply {
    let request = common::request(
        "DELETE",
        &format!("/v1/messages/{message}"),
        Some(&env.owner.cookie),
        Some(key),
        None,
    );
    common::send(&env.app, request).await
}

/// PFI-266 review: the delete has retired the file but not committed. A Doc that links the file must wait for it and
/// then be refused, not keep a link to an object that is about to be deleted.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_new_doc_cannot_take_a_file_a_message_delete_is_retiring(pool: PgPool) {
    let env = setup(pool).await;
    let (message, file) = message_with_file(&env).await;
    let mut hold = env.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.conversation_changes IN EXCLUSIVE MODE")
        .execute(&mut *hold)
        .await
        .unwrap();
    let docs = format!("/v1/workspaces/{}/docs", env.ws);
    let body = json!({"title": "late", "visibility": "WORKSPACE",
        "contentMd": format!("[f.txt](penfii:file/{file})")});
    let (deleted, created, ()) = tokio::join!(
        delete_message(&env, &message, "one"),
        async {
            lock_waiters(&env.pool, 1).await;
            env.send(&env.owner, "POST", &docs, Some(body)).await
        },
        async {
            lock_waiters(&env.pool, 2).await;
            hold.commit().await.unwrap();
        }
    );
    assert_eq!(deleted.status, StatusCode::OK, "{}", deleted.body);
    assert_eq!(
        created.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        created.body
    );
    assert_eq!(created.body["code"], "file_unusable");
    let linked: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_page_files WHERE file_id = $1")
            .bind(file)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(linked, 0);
    assert!(env.file_row(file).await.0);
}

/// PFI-266 review: a second delete at the same time, and the first one sent again, ask for the object's removal once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_a_message_twice_removes_its_file_once(pool: PgPool) {
    let env = setup(pool).await;
    let (message, file) = message_with_file(&env).await;
    let mut hold = env.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.conversation_changes IN EXCLUSIVE MODE")
        .execute(&mut *hold)
        .await
        .unwrap();
    let (first, second, ()) = tokio::join!(
        delete_message(&env, &message, "one"),
        async {
            lock_waiters(&env.pool, 1).await;
            delete_message(&env, &message, "two").await
        },
        async {
            lock_waiters(&env.pool, 2).await;
            hold.commit().await.unwrap();
        }
    );
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    assert!(!second.status.is_server_error(), "{}", second.body);
    let again = delete_message(&env, &message, "one").await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    let asked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind = 'storage.file_delete'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(asked, 1);
    assert!(env.file_row(file).await.0);
}
