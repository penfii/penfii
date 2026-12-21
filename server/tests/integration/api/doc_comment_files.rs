//! A Doc comment's edit may keep and add files (cf583c2). Each way to get a file onto a comment that is not the
//! author's own finished, unbound upload is refused, and a refused edit changes nothing, not even the files it named first.

use super::docs::{api, make_doc};
use super::inbox::member;
use super::{World, call};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// A finished upload by `who`, bound to nothing.
pub(super) async fn upload(world: &World, who: &str, ws: Uuid, name: &str) -> Uuid {
    let content = format!("content of {name}").into_bytes();
    let (status, created, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/files"),
        Some(who),
        None,
        Some(json!({"filename": name, "byteSize": content.len()})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap().to_owned();
    let request = axum::http::Request::builder()
        .method("PUT")
        .uri(format!("/v1/files/{id}/content"))
        .header("x-penfii-client", "1")
        .header("content-type", "application/octet-stream")
        .header("content-length", content.len())
        .header("cookie", who)
        .body(axum::body::Body::from(content))
        .unwrap();
    let put = crate::common::send(&world.app, request).await;
    assert_eq!(put.status, StatusCode::OK, "{}", put.body);
    id.parse().unwrap()
}

async fn comment(world: &World, who: &str, doc: &str, body: &str, files: &[Uuid]) -> Value {
    let (status, made) = api(
        world,
        "POST",
        who,
        &format!("/v1/docs/{doc}/comments"),
        Some(json!({"bodyMd": body, "fileIds": files})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    made
}

async fn edit(
    world: &World,
    who: &str,
    doc: &str,
    comment: &Value,
    body: &str,
    files: &[Uuid],
) -> (StatusCode, Value) {
    api(
        world,
        "PATCH",
        who,
        &format!(
            "/v1/docs/{doc}/comments/{}",
            comment["id"].as_str().unwrap()
        ),
        Some(json!({"bodyMd": body, "fileIds": files, "expectedVersion": comment["version"]})),
    )
    .await
}

async fn holders(world: &World, file: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM penfii.doc_comment_files WHERE file_id=$1)
              + (SELECT count(*) FROM penfii.message_attachments WHERE file_id=$1)
              + (SELECT count(*) FROM penfii.ticket_attachments WHERE file_id=$1)",
    )
    .bind(file)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_edit_takes_only_the_authors_own_free_uploads_and_a_refusal_changes_nothing(
    pool: PgPool,
) {
    let world = &World::with_objects(pool).await;
    let ws = world.workspace_id;
    let (_, alice) = member(world, ws, "alice").await;
    let (_, bob) = member(world, ws, "bob").await;
    let page = make_doc(world, &world.owner_cookie, ws, "Review", json!({})).await;
    let doc = page["id"].as_str().unwrap().to_owned();

    let own = upload(world, &alice, ws, "own.txt").await;
    let first = comment(world, &alice, &doc, "first", &[own]).await;
    let other = comment(world, &alice, &doc, "second", &[]).await;

    // Another person's upload: refused, and it stays free for its owner.
    let bobs = upload(world, &bob, ws, "bobs.txt").await;
    let (status, body) = edit(world, &alice, &doc, &first, "first", &[bobs]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(holders(world, bobs).await, 0);

    // The same file named only inside the text, not in fileIds: refused too.
    let (status, body) = edit(
        world,
        &alice,
        &doc,
        &first,
        &format!("![x](penfii:file/{bobs})"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(holders(world, bobs).await, 0);

    // A free upload of her own named in the text but not in fileIds: refused (the link must be bound by this edit).
    let loose = upload(world, &alice, ws, "loose.txt").await;
    let (status, body) = edit(
        world,
        &alice,
        &doc,
        &first,
        &format!("![x](penfii:file/{loose})"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(holders(world, loose).await, 0);

    // A file another comment holds: refused with file_attached.
    let held = upload(world, &alice, ws, "held.txt").await;
    comment(world, &alice, &doc, "holds it", &[held]).await;
    let (status, body) = edit(world, &alice, &doc, &first, "first", &[held]).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "file_attached", "{body}");
    assert_eq!(
        holders(world, held).await,
        1,
        "still on its first comment only"
    );

    // A file a message or a Ticket holds is just as taken: the same check covers every place.
    let (status, body) = edit(world, &alice, &doc, &other, "second", &[own]).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(holders(world, own).await, 1, "the first comment keeps it");

    // A deleted upload: refused.
    let gone = upload(world, &alice, ws, "gone.txt").await;
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/files/{gone}"),
        Some(&alice),
        None,
        None,
    )
    .await;
    assert!(status.is_success(), "{status}");
    let (status, body) = edit(world, &alice, &doc, &first, "first", &[gone]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // One bad file among good ones: nothing of the edit is kept, the good one stays free.
    let good = upload(world, &alice, ws, "good.txt").await;
    let (status, _) = edit(world, &alice, &doc, &first, "changed", &[good, bobs]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        holders(world, good).await,
        0,
        "the refused edit bound nothing"
    );
    let (_, listed) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/docs/{doc}/comments"),
        None,
    )
    .await;
    let shown = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == first["id"])
        .unwrap();
    assert_eq!(shown["bodyMd"], "first", "{shown}");
    assert_eq!(shown["attachments"].as_array().unwrap().len(), 1, "{shown}");

    // The honest edit works: the own file stays, a good one is added, a repeated name changes nothing.
    let (status, body) = edit(world, &alice, &doc, &first, "changed", &[own, good, good]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["attachments"].as_array().unwrap().len(), 2, "{body}");
    assert_eq!(holders(world, good).await, 1);
    assert_eq!(holders(world, own).await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_edit_by_someone_who_lost_the_doc_binds_nothing_and_a_files_only_comment_is_allowed(
    pool: PgPool,
) {
    let world = &World::with_objects(pool).await;
    let ws = world.workspace_id;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let owner = &world.owner_cookie;
    let page = make_doc(
        world,
        owner,
        ws,
        "Private review",
        json!({"visibility": "RESTRICTED", "participants": [{"userId": alice_id, "role": "EDITOR"}]}),
    )
    .await;
    let doc = page["id"].as_str().unwrap().to_owned();
    let kept = upload(world, &alice, ws, "kept.txt").await;
    let mine = comment(world, &alice, &doc, "mine", &[kept]).await;

    // A comment may be only files; a file a comment holds cannot be deleted from under it.
    let (status, body) = edit(world, &alice, &doc, &mine, "", &[]).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a comment may be only files: {body}"
    );
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/files/{kept}"),
        Some(&alice),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "a held file is not deleted");
    let (_, listed) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/docs/{doc}/comments"),
        None,
    )
    .await;
    let current = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == mine["id"])
        .unwrap()
        .clone();
    assert_eq!(
        current["attachments"].as_array().unwrap().len(),
        1,
        "{current}"
    );

    // Access ended between opening the edit and saving it: 404, and the upload she had made is still free.
    let late = upload(world, &alice, ws, "late.txt").await;
    let (status, body) = api(
        world,
        "PUT",
        owner,
        &format!("/v1/docs/{doc}/participants"),
        Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = edit(world, &alice, &doc, &current, "late text", &[late]).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(holders(world, late).await, 0, "the upload stays free");
}
