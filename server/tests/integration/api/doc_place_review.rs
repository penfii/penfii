//! Review of the place a Doc shows in `@` (a985e70): only what this reader may see, whatever hangs above it.

use super::docs::make_doc;
use super::{World, call, get_as, grant, invite_member, new_project};
use axum::http::StatusCode;
use serde_json::{Value, json};

async fn places(world: &World, cookie: &str, q: &str) -> (Vec<(String, Value)>, String) {
    let ws = world.workspace_id;
    let (status, found) = get_as(
        world,
        cookie,
        &format!("/v1/workspaces/{ws}/references/candidates?q={q}&kinds=doc&limit=8"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    let list = found["docs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| {
            (
                d["title"].as_str().unwrap().to_owned(),
                d["context"].clone(),
            )
        })
        .collect();
    (list, found.to_string())
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_docs_place_names_nothing_the_reader_may_not_see(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (member_id, member) = invite_member(world, ws, "MEMBER").await;

    // A restricted grandparent, a readable parent, a readable child: the child names the parent, never the grandparent.
    let grand = make_doc(
        world,
        &owner,
        ws,
        "Secret grandparent",
        json!({"visibility": "RESTRICTED", "participants": []}),
    )
    .await;
    let parent = make_doc(
        world,
        &owner,
        ws,
        "Open parent",
        json!({"parentId": grand["id"]}),
    )
    .await;
    make_doc(
        world,
        &owner,
        ws,
        "Leaf page",
        json!({"parentId": parent["id"]}),
    )
    .await;
    let (found, text) = places(world, &member, "leaf").await;
    assert_eq!(
        found,
        vec![("Leaf page".to_owned(), json!("Open parent"))],
        "{text}"
    );
    assert!(!text.contains("Secret grandparent"), "{text}");
    // The parent itself sits under the restricted page: no place.
    let (found, text) = places(world, &member, "open").await;
    assert_eq!(
        found,
        vec![("Open parent".to_owned(), Value::Null)],
        "{text}"
    );
    assert!(!text.contains("Secret"), "{text}");

    // A Project place disappears the moment the reader's role there is taken away, and an archived Project is still theirs.
    let (project, _) = new_project(world, ws, "Atlas").await;
    make_doc(
        world,
        &owner,
        ws,
        "Atlas notes",
        json!({"projectId": project}),
    )
    .await;
    grant(world, &project, member_id, "VIEWER").await;
    let (found, _) = places(world, &member, "atlas").await;
    assert_eq!(found, vec![("Atlas notes".to_owned(), json!("Atlas"))]);
    let (status, body, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let (found, text) = places(world, &member, "atlas").await;
    assert_eq!(
        found,
        vec![("Atlas notes".to_owned(), Value::Null)],
        "{text}"
    );
    assert!(!text.contains("\"Atlas\""), "{text}");

    // A Doc in a Project, under a restricted parent: the Project it shows is the reader's, the parent is never named.
    grant(world, &project, member_id, "VIEWER").await;
    let hidden = make_doc(
        world,
        &owner,
        ws,
        "Hidden shelf",
        json!({"visibility": "RESTRICTED", "participants": [], "projectId": project}),
    )
    .await;
    make_doc(
        world,
        &owner,
        ws,
        "Atlas minutes",
        json!({"projectId": project, "parentId": hidden["id"]}),
    )
    .await;
    let (found, text) = places(world, &member, "minutes").await;
    assert_eq!(
        found,
        vec![("Atlas minutes".to_owned(), json!("Atlas"))],
        "{text}"
    );
    assert!(!text.contains("Hidden shelf"), "{text}");
}
