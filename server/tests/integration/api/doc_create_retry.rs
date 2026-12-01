//! Creating a Doc with an Idempotency-Key: a retry of the same save after a lost answer makes no second page and
//! never writes over what others changed since; without a key, or with another key, a page is made each time.

use super::docs::{api, page_content, save_doc};
use super::{World, call, invite_member, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn create(
    world: &World,
    cookie: &str,
    ws: Uuid,
    key: Option<&str>,
    body: &Value,
) -> (StatusCode, Value) {
    let (status, value, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/docs"),
        Some(cookie),
        key,
        Some(body.clone()),
    )
    .await;
    (status, value)
}

async fn pages_titled(world: &World, title: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_pages WHERE title = $1 AND deleted_at IS NULL",
    )
    .bind(title)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

async fn created_events(world: &World, id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE target_id = $1::uuid AND event_kind = 'doc.created'",
    )
    .bind(id)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_repeated_save_with_its_key_makes_one_page_and_answers_it_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let body = json!({"title": "Release notes", "visibility": "WORKSPACE", "content": page_content("first draft")});

    // The first answer is lost; the retry with the same key and body answers the same page.
    let (status, first) = create(world, &owner, ws, Some("doc-save-1"), &body).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    assert_eq!(first["createdRevisionNo"], first["revisionNo"]);
    let (status, again) = create(world, &owner, ws, Some("doc-save-1"), &body).await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(again["id"], first["id"]);
    assert_eq!(again["content"], first["content"]);
    assert_eq!(again["revisionNo"], first["revisionNo"]);
    assert_eq!(pages_titled(world, "Release notes").await, 1);
    let id = first["id"].as_str().unwrap();
    assert_eq!(created_events(world, id).await, 1);

    // The same key with something else in it is refused, and makes nothing.
    let changed = json!({"title": "Release notes", "visibility": "WORKSPACE", "content": page_content("second draft")});
    let (status, refused) = create(world, &owner, ws, Some("doc-save-1"), &changed).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "idempotency_conflict");
    assert_eq!(pages_titled(world, "Release notes").await, 1);

    // A new save of a page with the same title is a new page: another key, or no key at all.
    let (status, other) = create(world, &owner, ws, Some("doc-save-2"), &body).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_ne!(other["id"], first["id"]);
    let (status, plain) = create(world, &owner, ws, None, &body).await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(
        plain.get("createdRevisionNo").is_none(),
        "a call without a key answers as before"
    );
    let (status, _) = create(world, &owner, ws, None, &body).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(pages_titled(world, "Release notes").await, 4);

    // A template-made page takes a key too.
    let (status, template, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/doc-templates"),
        Some(&owner),
        None,
        Some(json!({"name": "Notes", "fromDocId": id})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{template}");
    let from_template =
        json!({"title": "From template", "visibility": "WORKSPACE", "templateId": template["id"]});
    let (_, one) = create(world, &owner, ws, Some("doc-template"), &from_template).await;
    let (_, two) = create(world, &owner, ws, Some("doc-template"), &from_template).await;
    assert_eq!(one["id"], two["id"]);
    assert_eq!(pages_titled(world, "From template").await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_key_belongs_to_one_person_in_one_workspace(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (_, member) = invite_member(world, ws, "MEMBER").await;
    let body =
        json!({"title": "Shared key", "visibility": "WORKSPACE", "content": page_content("text")});
    let (_, mine) = create(world, &owner, ws, Some("same-key"), &body).await;
    // Someone else with the same key and body gets a page of their own, not the owner's answer.
    let (status, theirs) = create(world, &member, ws, Some("same-key"), &body).await;
    assert_eq!(status, StatusCode::CREATED, "{theirs}");
    assert_ne!(theirs["id"], mine["id"]);
    // The same person in another Workspace too.
    let other_ws = workspace(world, "Second").await;
    let (status, elsewhere) = create(world, &owner, other_ws, Some("same-key"), &body).await;
    assert_eq!(status, StatusCode::CREATED, "{elsewhere}");
    assert_ne!(elsewhere["id"], mine["id"]);
    assert_eq!(pages_titled(world, "Shared key").await, 3);
    // Someone outside the Workspace cannot use it at all.
    let (status, _) = create(world, &member, other_ws, Some("same-key"), &body).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_late_retry_shows_the_page_as_it_is_now_and_respects_who_may_read_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (_, editor) = invite_member(world, ws, "MEMBER").await;
    let body =
        json!({"title": "Plan", "visibility": "WORKSPACE", "content": page_content("my text")});
    let (_, made) = create(world, &editor, ws, Some("plan-1"), &body).await;
    let id = made["id"].as_str().unwrap().to_owned();
    // Meanwhile someone else saves the page.
    let (status, saved) = save_doc(world, &owner, &id, 1, "Plan", "their text").await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    // The retry neither makes a page nor puts the old text back: it shows the page now, and the revision it was
    // made at, so the client can tell it changed.
    let (status, again) = create(world, &editor, ws, Some("plan-1"), &body).await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(again["id"], id.as_str());
    assert_eq!(again["createdRevisionNo"], 1);
    assert_eq!(again["revisionNo"], 2);
    assert!(again["content"].to_string().contains("their text"));
    let (_, now) = api(world, "GET", &owner, &format!("/v1/docs/{id}"), None).await;
    assert!(now["content"].to_string().contains("their text"));
    assert_eq!(pages_titled(world, "Plan").await, 1);

    // When the person can no longer read it (here it is deleted), the retry says not found instead of making it again.
    let (status, _) = api(world, "DELETE", &owner, &format!("/v1/docs/{id}"), None).await;
    assert!(status.is_success(), "{status}");
    let (status, _) = create(world, &editor, ws, Some("plan-1"), &body).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(pages_titled(world, "Plan").await, 0);
}
