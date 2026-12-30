//! Security review findings of the Markdown references (maint-12 F2, F3, F4, F6) and the token key (F1).

use super::docs::api;
use super::{World, call, invite_member, workspace};
use axum::http::StatusCode;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

async fn hidden_doc(world: &World, ws: Uuid) -> String {
    let (status, hidden) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(json!({"title": "Hidden document", "visibility": "RESTRICTED"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{hidden}");
    hidden["id"].as_str().unwrap().to_owned()
}

/// F2: a template that names a page the creator cannot read does not carry that reference into a new page.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_made_from_a_template_cannot_name_what_its_creator_cannot_read(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, "qa-template-reference").await;
    let (_, member) = invite_member(world, ws, "MEMBER").await;
    let owner = &world.owner_cookie;
    let target = hidden_doc(world, ws).await;
    let docs = format!("/v1/workspaces/{ws}/docs");
    let (status, source) = api(
        world,
        "POST",
        owner,
        &docs,
        Some(json!({"title": "Source", "visibility": "WORKSPACE",
                    "contentMd": format!("see [doc](penfii:doc/{target})")})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{source}");
    let (status, template) = api(
        world,
        "POST",
        owner,
        &format!("/v1/workspaces/{ws}/doc-templates"),
        Some(json!({"name": "T", "fromDocId": source["id"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{template}");
    let (status, refused) = api(
        world,
        "POST",
        &member,
        &docs,
        Some(json!({"title": "From template", "visibility": "WORKSPACE",
                    "templateId": template["id"]})),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "reference_forbidden");
    assert!(!refused.to_string().contains(&target));
    // The one who can read it still makes a page from it, and it is a backreference of the target.
    let (status, made) = api(
        world,
        "POST",
        owner,
        &docs,
        Some(json!({"title": "From template", "visibility": "WORKSPACE",
                    "templateId": template["id"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_page_targets WHERE target_id=$1::uuid")
            .bind(&target)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        rows, 2,
        "the source and the page of the owner, none of the member"
    );
}

/// F3 and F4: one code for a file that cannot be used, and an autolink is no way around the reference rules.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_create_names_unusable_files_and_refuses_autolinks_like_every_other_write(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "qa-create-codes").await;
    let docs = format!("/v1/workspaces/{ws}/docs");
    let file = Uuid::new_v4();
    let (status, value) = api(
        world,
        "POST",
        &world.owner_cookie,
        &docs,
        Some(json!({"title": "x", "visibility": "WORKSPACE",
                    "contentMd": format!("text\n\n![p](penfii:file/{file})")})),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
    assert_eq!(value["code"], "file_unusable", "{value}");
    assert_eq!(value["index"], 0, "{value}");
    let hidden = hidden_doc(world, ws).await;
    for autolink in [
        format!("<penfii:doc/{hidden}>"),
        format!("see <penfii:ticket/{}>", Uuid::new_v4()),
    ] {
        let (status, value) = api(
            world,
            "POST",
            &world.owner_cookie,
            &docs,
            Some(json!({"title": "x", "visibility": "WORKSPACE", "contentMd": autolink})),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{autolink}: {value}"
        );
        assert_eq!(value["code"], "reference_invalid", "{autolink}: {value}");
    }
    // An autolink to anything else is a plain link as before.
    let (status, value) = api(
        world,
        "POST",
        &world.owner_cookie,
        &docs,
        Some(json!({"title": "x", "visibility": "WORKSPACE", "contentMd": "<https://example.com/a>"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
}

/// F6: no read of a ticket (revisions, activity) or of its message-like texts carries the id of something the
/// viewer cannot read, however the text was written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn revision_and_activity_reads_never_contain_a_hidden_id(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "qa-hidden-id-reads").await;
    let (member_id, member) = invite_member(world, ws, "MEMBER").await;
    let owner = &world.owner_cookie;
    let hidden = hidden_doc(world, ws).await;
    let (status, project, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        Some(owner),
        None,
        Some(json!({"name": "Hidden ids", "teamIds": []})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{project}");
    let project_id = project["id"].as_str().unwrap();
    let (status, grant, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/projects/{project_id}/grants/{member_id}"),
        Some(owner),
        None,
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert!(status.is_success(), "grant: {status} {grant}");
    let (status, ticket, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        Some(owner),
        Some("hid-1"),
        Some(json!({"title": "t", "hierarchyKind": "TASK",
                    "descriptionMd": format!("first [doc](penfii:doc/{hidden})")})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let id = ticket["id"].as_str().unwrap();
    let (status, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{id}"),
        Some(owner),
        Some("hid-2"),
        Some(json!({"expectedRevision": 1,
                    "descriptionMd": format!("second [doc](penfii:doc/{hidden}) and more")})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    let (status, comment, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{id}/comments"),
        Some(owner),
        Some("hid-3"),
        Some(json!({"bodyMd": format!("note [doc](penfii:doc/{hidden})")})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{comment}");
    let mut shown = Vec::new();
    for path in [
        format!("/v1/tickets/{id}"),
        format!("/v1/tickets/{id}/revisions"),
        format!("/v1/tickets/{id}/revisions/1"),
        format!("/v1/tickets/{id}/revisions/2"),
        format!("/v1/tickets/{id}/revisions/1?include=snapshot"),
        format!("/v1/tickets/{id}/revisions/2?include=snapshot"),
        format!("/v1/tickets/{id}/activity"),
        format!("/v1/tickets/{id}/comments"),
        format!("/v1/projects/{project_id}/activity"),
    ] {
        let (status, value, _) = call(&world.app, "GET", &path, Some(&member), None, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {value}");
        let text = value.to_string();
        assert!(!text.contains(&hidden), "{path} shows a hidden id: {text}");
        if text.contains("penfii:restricted/") {
            shown.push(path);
        }
    }
    // The reads that carry the text show the placeholder, not nothing.
    for path in [
        format!("/v1/tickets/{id}"),
        format!("/v1/tickets/{id}/comments"),
        format!("/v1/tickets/{id}/revisions/1?include=snapshot"),
        format!("/v1/tickets/{id}/revisions/2?include=snapshot"),
    ] {
        assert!(
            shown.contains(&path),
            "{path} shows no placeholder: {shown:?}"
        );
    }
    // A revision shows the text as a preview, in which the hidden reference is simply absent.
    let (_, first, _) = call(
        &world.app,
        "GET",
        &format!("/v1/tickets/{id}/revisions/1"),
        Some(&member),
        None,
        None,
    )
    .await;
    assert!(first.to_string().contains("first"), "{first}");
    // The owner reads it all.
    let (_, value, _) = call(
        &world.app,
        "GET",
        &format!("/v1/tickets/{id}"),
        Some(owner),
        None,
        None,
    )
    .await;
    assert!(value.to_string().contains(&hidden), "{value}");
}
