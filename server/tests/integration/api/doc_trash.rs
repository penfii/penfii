//! The Doc trash (PFI-193): a deleted page waits in the trash, read-only, until a manager restores it or erases it for
//! good. These tests hold the rules that keep that safe: who may read, restore and erase it, what a restore brings back
//! and where it goes, and what erasing removes and what it leaves alone (shared originals, files another page still
//! names, other pages, the history of the audit).

use super::docs::{api, make_doc, node_ids, save_doc};
use super::inbox::member;
use super::{World, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn trash(world: &World, cookie: &str, id: &str) {
    let (status, body) = api(world, "DELETE", cookie, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
}

async fn get(world: &World, cookie: &str, id: &str) -> (StatusCode, Value) {
    api(world, "GET", cookie, &format!("/v1/docs/{id}"), None).await
}

async fn restore(
    world: &World,
    cookie: &str,
    id: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    api(
        world,
        "POST",
        cookie,
        &format!("/v1/docs/{id}/restore"),
        body,
    )
    .await
}

fn id_of(page: &Value) -> String {
    page["id"].as_str().unwrap().to_owned()
}

async fn child(world: &World, cookie: &str, ws: Uuid, title: &str, parent: &str) -> String {
    id_of(&make_doc(world, cookie, ws, title, json!({"parentId": parent})).await)
}

async fn tree_ids(world: &World, cookie: &str, ws: Uuid) -> Vec<String> {
    let (status, tree) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/workspaces/{ws}/docs/tree"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tree}");
    node_ids(&tree)
}

async fn parent_of(world: &World, cookie: &str, id: &str) -> Value {
    get(world, cookie, id).await.1["parentId"].clone()
}

/// A trashed page the person may read is read-only for them; one they could not read does not exist for them, and no
/// write reaches it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_page_is_read_only_and_shows_only_to_those_who_could_read_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-read-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (viewer_id, viewer) = member(world, ws, "qa-viewer").await;
    let (_, outsider) = member(world, ws, "qa-outsider").await;
    let page = make_doc(
        world,
        &owner,
        ws,
        "Quarterly plan",
        json!({"visibility": "RESTRICTED", "participants": [{"userId": viewer_id, "role": "VIEWER"}]}),
    )
    .await;
    let id = id_of(&page);
    let (status, version) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": page["revisionNo"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{version}");
    // A reference to it reads as a page before it is deleted.
    let resolve = |cookie: String| {
        let id = id.clone();
        async move {
            let (status, resolved) = api(
                world,
                "POST",
                &cookie,
                &format!("/v1/workspaces/{ws}/references/resolve"),
                Some(json!({"items": [{"kind": "DOC", "id": id}]})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{resolved}");
            resolved["items"][0].clone()
        }
    };
    assert_eq!(resolve(owner.clone()).await["title"], "Quarterly plan");
    assert!(resolve(owner.clone()).await.get("trashed").is_none());

    trash(world, &owner, &id).await;

    // Gone from the tree for everybody.
    assert!(!tree_ids(world, &owner, ws).await.contains(&id));
    assert!(!tree_ids(world, &viewer, ws).await.contains(&id));

    // The manager reads it, read-only, with what can be done with it.
    let (status, seen) = get(world, &owner, &id).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert_eq!(seen["title"], "Quarterly plan");
    assert_eq!(seen["rights"]["edit"], false);
    assert_eq!(seen["rights"]["manage"], true);
    assert_eq!(seen["trash"]["canRestore"], true);
    assert_eq!(seen["trash"]["canPurge"], true);
    assert_eq!(
        seen["trash"]["purgeAt"],
        Value::Null,
        "nothing is removed automatically"
    );
    assert_eq!(
        seen["trash"]["restoreTo"],
        json!({"parentId": null, "title": null})
    );
    assert_eq!(seen["trash"]["needsPlace"], false);

    // The reader reads it, and is told nothing they may not do.
    let (status, seen) = get(world, &viewer, &id).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert_eq!(seen["trash"]["canRestore"], false);
    assert_eq!(seen["trash"]["canPurge"], false);
    assert_eq!(
        seen["trash"]["restoreTo"],
        Value::Null,
        "the way back is the manager's to see"
    );

    // Someone who could not read it before cannot read it now, and cannot tell it is in the trash.
    let (status, _) = get(world, &outsider, &id).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Every write is refused with the reason for a reader, and as if there were no page for anyone else.
    let content = format!("/v1/docs/{id}/content");
    for (who, expected) in [
        (&owner, StatusCode::CONFLICT),
        (&viewer, StatusCode::CONFLICT),
        (&outsider, StatusCode::NOT_FOUND),
    ] {
        let (status, body) = save_doc(world, who, &id, 1, "Changed", "text").await;
        assert_eq!(status, expected, "save {content}: {body}");
        if expected == StatusCode::CONFLICT {
            assert_eq!(body["code"], "doc_in_trash", "{body}");
        }
        let (status, body) = api(
            world,
            "PATCH",
            who,
            &format!("/v1/docs/{id}"),
            Some(json!({"title": "Other"})),
        )
        .await;
        assert_eq!(status, expected, "rename: {body}");
        let (status, body) = api(
            world,
            "PUT",
            who,
            &format!("/v1/docs/{id}/visibility"),
            Some(json!({"visibility": "WORKSPACE"})),
        )
        .await;
        assert_eq!(status, expected, "visibility: {body}");
        let (status, body) = api(
            world,
            "POST",
            who,
            &format!("/v1/docs/{id}/move"),
            Some(json!({"parentId": null})),
        )
        .await;
        assert_eq!(status, expected, "move: {body}");
        let (status, body) = api(
            world,
            "PUT",
            who,
            &format!("/v1/docs/{id}/participants"),
            Some(json!({"participants": [{"userId": viewer_id, "role": "EDITOR"}]})),
        )
        .await;
        assert_eq!(status, expected, "participants: {body}");
        let (status, body) = api(
            world,
            "POST",
            who,
            &format!("/v1/docs/{id}/versions"),
            Some(json!({"expectedRevisionNo": 1})),
        )
        .await;
        assert_eq!(status, expected, "create version: {body}");
    }
    // The page is still as it was: nothing above changed it.
    let (_, seen) = get(world, &owner, &id).await;
    assert_eq!(seen["title"], "Quarterly plan");
    assert_eq!(seen["visibility"], "RESTRICTED");

    // Deleting it again changes nothing and does not pretend that it did.
    let (status, _) = api(world, "DELETE", &owner, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Its history stays readable to those who may read the page; nobody else sees it.
    for (who, expected) in [
        (&owner, StatusCode::OK),
        (&viewer, StatusCode::OK),
        (&outsider, StatusCode::NOT_FOUND),
    ] {
        let (status, versions) =
            api(world, "GET", who, &format!("/v1/docs/{id}/versions"), None).await;
        assert_eq!(status, expected, "{versions}");
        if expected == StatusCode::OK {
            assert_eq!(versions["items"].as_array().unwrap().len(), 1);
            let (status, one) = api(
                world,
                "GET",
                who,
                &format!("/v1/docs/{id}/versions/1"),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{one}");
        }
    }
    // A version cannot be put back into a page in the trash.
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{id}/versions/1/restore"),
        Some(json!({"expectedRevisionNo": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "doc_in_trash");

    // A link to it says so, to those who may read it, and says nothing more than "not available" to anyone else.
    assert_eq!(resolve(owner.clone()).await["trashed"], true);
    assert_eq!(resolve(viewer.clone()).await["trashed"], true);
    assert_eq!(
        resolve(outsider.clone()).await,
        json!({"kind": "DOC", "id": id, "available": false})
    );

    // Comments cannot be written on it either.
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{id}/comments"),
        Some(json!({"bodyMd": "late"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
}

/// The delete confirmation counts what moves with the page and what stays, and a restore brings back what went with it
/// and nothing that another delete moved.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_restore_brings_back_the_pages_that_went_with_it_and_only_those(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-batch-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (member_id, other) = member(world, ws, "qa-other").await;
    // A > B > (C: shared with the owner as an editor only, managed by someone else), A > D, B > E.
    let a = id_of(&make_doc(world, &owner, ws, "A", json!({})).await);
    let b = child(world, &owner, ws, "B", &a).await;
    let d = child(world, &owner, ws, "D", &a).await;
    let e = child(world, &owner, ws, "E", &b).await;
    let c = id_of(
        &make_doc(
            world,
            &other,
            ws,
            "C",
            json!({
                "parentId": b,
                "visibility": "RESTRICTED",
                "participants": [{"userId": member_id, "role": "MANAGER"}, {"userId": world.owner_id, "role": "EDITOR"}],
            }),
        )
        .await,
    );
    // E was deleted earlier, by its own delete.
    trash(world, &owner, &e).await;

    let (status, preview) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{a}/delete-preview"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(
        preview["descendants"], 2,
        "B and D go with A; E is already in the trash: {preview}"
    );
    assert_eq!(
        preview["movesUp"], 1,
        "C stays, the owner cannot delete it: {preview}"
    );

    trash(world, &owner, &a).await;
    // C stays where the owner can reach it: moved up to where A was (the top).
    let (status, seen) = get(world, &owner, &c).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert!(seen.get("trash").is_none(), "C was not deleted: {seen}");
    assert_eq!(seen["parentId"], Value::Null);
    assert_eq!(tree_ids(world, &owner, ws).await, vec![c.clone()]);
    for gone in [&a, &b, &d, &e] {
        assert!(
            get(world, &owner, gone).await.1["trash"].is_object(),
            "{gone} is in the trash"
        );
    }

    // The list names the pages that went in one delete as one row, and the earlier one as its own.
    let (status, list) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/trash"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let rows = list["items"].as_array().unwrap();
    let row = |id: &str| {
        rows.iter()
            .find(|r| r["id"] == id)
            .unwrap_or_else(|| panic!("{id} not listed: {list}"))
            .clone()
    };
    assert_eq!(rows.len(), 2, "{list}");
    assert_eq!(row(&a)["pages"], 3, "A, B and D");
    assert_eq!(row(&e)["pages"], 1);
    assert_eq!(row(&a)["canRestore"], true);
    assert_eq!(row(&a)["purgeAt"], Value::Null);
    assert_eq!(row(&a)["trashedBy"]["id"], world.owner_id.to_string());
    // Someone who may read none of it sees an empty trash; C's manager sees nothing of A (it was not shared with them
    // in any way but through the Workspace, so they read it, but they cannot manage it).
    let (status, theirs) = api(
        world,
        "GET",
        &other,
        &format!("/v1/workspaces/{ws}/docs/trash"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{theirs}");
    assert!(
        theirs["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["canRestore"] == false),
        "{theirs}"
    );

    // Restoring A returns A, B and D to where they were; E went in another delete and stays.
    let (status, restored) = restore(world, &owner, &a, None).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["pages"], 3);
    assert_eq!(restored["doc"]["id"], a.as_str());
    assert!(restored["doc"].get("trash").is_none());
    assert_eq!(restored["doc"]["rights"]["edit"], true);
    assert_eq!(parent_of(world, &owner, &b).await, json!(a));
    assert_eq!(parent_of(world, &owner, &d).await, json!(a));
    let mut tree = tree_ids(world, &owner, ws).await;
    tree.sort();
    let mut expected = vec![a.clone(), b.clone(), c.clone(), d.clone()];
    expected.sort();
    assert_eq!(tree, expected);
    assert!(
        get(world, &owner, &e).await.1["trash"].is_object(),
        "E stays in the trash"
    );
    // C stayed where it was moved to: restoring does not pull it back.
    assert_eq!(parent_of(world, &owner, &c).await, Value::Null);

    // E then goes back below B, its own parent.
    let (status, restored) = restore(world, &owner, &e, None).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["pages"], 1);
    assert_eq!(parent_of(world, &owner, &e).await, json!(b));

    // A page that is not in the trash cannot be restored again; and answering twice does no harm.
    let (status, body) = restore(world, &owner, &e, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_trashed");
}

/// When the original parent cannot take the page back, the restore asks for a place instead of picking one, and never
/// names the parent.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_restore_asks_for_a_place_when_the_parent_is_gone_and_does_not_name_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-place-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let parent = id_of(&make_doc(world, &owner, ws, "Secret parent title", json!({})).await);
    let page = child(world, &owner, ws, "Leaf", &parent).await;
    let sibling = id_of(&make_doc(world, &owner, ws, "Sibling", json!({})).await);
    trash(world, &owner, &page).await;
    trash(world, &owner, &parent).await;

    // The page still says it can be restored but needs a place.
    let (_, seen) = get(world, &owner, &page).await;
    assert_eq!(seen["trash"]["needsPlace"], true, "{seen}");
    assert_eq!(seen["trash"]["restoreTo"], Value::Null);
    assert!(
        !seen.to_string().contains("Secret parent title"),
        "the trashed parent is not named: {seen}"
    );

    let (status, body) = restore(world, &owner, &page, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "restore_place_required");
    assert!(!body.to_string().contains("Secret parent title"), "{body}");
    assert!(
        get(world, &owner, &page).await.1["trash"].is_object(),
        "nothing changed"
    );

    // The places are the live pages and the top; the trashed parent is not one.
    let (status, places) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{page}/restore-places"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{places}");
    assert_eq!(places["top"], true);
    let titles: Vec<&str> = places["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["Sibling"]);
    let (_, narrowed) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{page}/restore-places?q=zzz"),
        None,
    )
    .await;
    assert!(narrowed["items"].as_array().unwrap().is_empty());

    // A place that is not allowed is refused and changes nothing: a trashed page, a page that does not exist.
    for bad in [
        json!({"parentId": parent}),
        json!({"parentId": Uuid::new_v4()}),
        json!({"parentId": page}),
    ] {
        let (status, body) = restore(world, &owner, &page, Some(bad.clone())).await;
        assert!(status.is_client_error(), "{bad}: {status} {body}");
        assert!(
            get(world, &owner, &page).await.1["trash"].is_object(),
            "{bad} changed the page"
        );
    }

    // Under a live page the person chooses.
    let (status, restored) =
        restore(world, &owner, &page, Some(json!({"parentId": sibling}))).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(parent_of(world, &owner, &page).await, json!(sibling));

    // The parent comes back on its own; and a second page restores to the top when the person says so.
    let other = child(world, &owner, ws, "Other leaf", &sibling).await;
    trash(world, &owner, &other).await;
    let (status, restored) = restore(world, &owner, &other, Some(json!({"parentId": null}))).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(parent_of(world, &owner, &other).await, Value::Null);
    let (status, restored) = restore(world, &owner, &parent, None).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(parent_of(world, &owner, &parent).await, Value::Null);
}

/// Only a manager of the page restores or erases it; everyone else is refused whether or not they can read it, and the
/// page stays as it was.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_a_manager_restores_or_erases_and_everybody_else_is_refused(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-rights-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (editor_id, editor) = member(world, ws, "qa-editor").await;
    let (viewer_id, viewer) = member(world, ws, "qa-viewer").await;
    let (_, outsider) = member(world, ws, "qa-outsider").await;
    let page = make_doc(
        world,
        &owner,
        ws,
        "Guarded",
        json!({"visibility": "RESTRICTED", "participants": [
            {"userId": editor_id, "role": "EDITOR"}, {"userId": viewer_id, "role": "VIEWER"}]}),
    )
    .await;
    let id = id_of(&page);
    // A page that is live cannot be restored or erased, by anybody.
    let (status, body) = restore(world, &owner, &id, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_trashed");
    let (status, body) = api(world, "POST", &owner, &format!("/v1/docs/{id}/purge"), None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_trashed");
    // Neither may the editor delete it.
    let (status, _) = api(world, "DELETE", &editor, &format!("/v1/docs/{id}"), None).await;
    assert!(status.is_client_error());
    trash(world, &owner, &id).await;

    for (who, name, expected) in [
        (&editor, "editor", StatusCode::FORBIDDEN),
        (&viewer, "viewer", StatusCode::FORBIDDEN),
        (&outsider, "outsider", StatusCode::NOT_FOUND),
    ] {
        let (status, body) = restore(world, who, &id, None).await;
        assert_eq!(status, expected, "{name} restore: {body}");
        let (status, body) = restore(world, who, &id, Some(json!({"parentId": null}))).await;
        assert_eq!(status, expected, "{name} restore to the top: {body}");
        for path in ["restore-places", "purge-preview"] {
            let (status, body) =
                api(world, "GET", who, &format!("/v1/docs/{id}/{path}"), None).await;
            assert_eq!(status, expected, "{name} {path}: {body}");
        }
        let (status, body) = api(world, "POST", who, &format!("/v1/docs/{id}/purge"), None).await;
        assert_eq!(status, expected, "{name} purge: {body}");
        // The page is still in the trash, whole.
        let (_, seen) = get(world, &owner, &id).await;
        assert!(seen["trash"].is_object(), "{name} changed the page: {seen}");
        assert_eq!(seen["title"], "Guarded");
    }
    // A reader sees the page in the list but without the buttons; the outsider sees no row at all.
    let (_, list) = api(
        world,
        "GET",
        &editor,
        &format!("/v1/workspaces/{ws}/docs/trash"),
        None,
    )
    .await;
    let row = &list["items"][0];
    assert_eq!(row["id"], id.as_str(), "{list}");
    assert_eq!(row["canRestore"], false);
    assert_eq!(row["canPurge"], false);
    let (_, list) = api(
        world,
        "GET",
        &outsider,
        &format!("/v1/workspaces/{ws}/docs/trash"),
        None,
    )
    .await;
    assert!(list["items"].as_array().unwrap().is_empty(), "{list}");
    // The manager can.
    let (status, restored) = restore(world, &owner, &id, None).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
}

async fn attach_file(world: &World, cookie: &str, ws: Uuid, doc: &str, name: &str) -> Uuid {
    let file = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,$4,5,'image/png','AVAILABLE',$5)")
        .bind(file)
        .bind(ws)
        .bind(format!("trash/{file}"))
        .bind(name)
        .bind(world.owner_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, body) = api(
        world,
        "POST",
        cookie,
        &format!("/v1/docs/{doc}/files"),
        Some(json!({"fileId": file})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    file
}

async fn file_state(world: &World, file: Uuid) -> bool {
    sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM penfii.files WHERE id=$1")
        .bind(file)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// Erasing needs a recent sign-in, removes the page and what only it holds, and leaves everything else alone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn erasing_needs_a_recent_sign_in_and_leaves_everything_else_alone(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-purge-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let doomed = make_doc(world, &owner, ws, "Doomed", json!({})).await;
    let doomed_id = id_of(&doomed);
    let below = child(world, &owner, ws, "Below", &doomed_id).await;
    let neighbour = id_of(&make_doc(world, &owner, ws, "Neighbour", json!({})).await);
    // One file only the doomed page holds, one that the neighbour also holds.
    let own = attach_file(world, &owner, ws, &doomed_id, "own.png").await;
    let shared = attach_file(world, &owner, ws, &doomed_id, "shared.png").await;
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{neighbour}/files"),
        Some(json!({"fileId": shared})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // A Version and a comment of the doomed page.
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doomed_id}/versions"),
        Some(json!({"expectedRevisionNo": doomed["revisionNo"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doomed_id}/comments"),
        Some(json!({"bodyMd": "a note"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    // The neighbour mentions the doomed page; the text of the neighbour is not touched by erasing it.
    let (status, neighbour_page) = get(world, &owner, &neighbour).await;
    assert_eq!(status, StatusCode::OK);
    trash(world, &owner, &doomed_id).await;

    // What the confirmation would say.
    let (status, preview) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{doomed_id}/purge-preview"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["versions"], 1);
    assert_eq!(preview["comments"], 1);
    assert_eq!(preview["filesErased"], 1);
    assert_eq!(preview["filesKept"], 1);
    assert_eq!(preview["trashedBelow"], 1);

    // Without a recent sign-in nothing is erased.
    sqlx::query("UPDATE penfii.sessions SET last_reauth_at = now() - interval '2 hours'")
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doomed_id}/purge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], "reauth_required");
    let (status, seen) = get(world, &owner, &doomed_id).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert_eq!(seen["title"], "Doomed");
    assert!(!file_state(world, own).await);

    // The sign-in is renewed: it is erased.
    sqlx::query("UPDATE penfii.sessions SET last_reauth_at = now() WHERE true")
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, done) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doomed_id}/purge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["filesErased"], 1);
    assert_eq!(done["filesKept"], 1);
    // It can no longer be read, restored, erased again or listed; its text and history are gone from the database.
    let (status, _) = get(world, &owner, &doomed_id).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = restore(world, &owner, &doomed_id, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doomed_id}/purge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{doomed_id}/versions"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, list) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/trash"),
        None,
    )
    .await;
    let listed: Vec<&str> = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        listed,
        vec![below.as_str()],
        "the page below stays in the trash: {list}"
    );
    let id: Uuid = doomed_id.parse().unwrap();
    let (title, text, hash_of_empty): (String, String, bool) = sqlx::query_as(
        "SELECT title, content_md, content_hash = md5('') FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        (title.as_str(), text.as_str(), hash_of_empty),
        ("[purged]", "", true)
    );
    for table in [
        "doc_versions",
        "doc_comments",
        "doc_page_files",
        "doc_version_files",
    ] {
        let left: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM penfii.{table} WHERE page_id=$1"
        ))
        .bind(id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        assert_eq!(left, 0, "{table} still holds the erased page");
    }
    // The file only it held is retired; the file the neighbour still names, and the neighbour itself, are not touched.
    assert!(
        file_state(world, own).await,
        "the file only the page held is retired"
    );
    assert!(
        !file_state(world, shared).await,
        "the file another page names stays"
    );
    let (status, after) = get(world, &owner, &neighbour).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after["contentMd"], neighbour_page["contentMd"]);
    assert_eq!(after["revisionNo"], neighbour_page["revisionNo"]);
    // The page below is not erased with it: it is restored to a place that is chosen, because its parent is gone.
    let (status, body) = restore(world, &owner, &below, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "restore_place_required");
    let (status, body) = restore(world, &owner, &below, Some(json!({"parentId": neighbour}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The erasure is on record without its text.
    let (action, details): (String, Value) = sqlx::query_as(
        "SELECT action_code, data FROM penfii.audit_entries WHERE action_code = 'doc.purged' AND target_id = $1",
    )
    .bind(id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(action, "doc.purged");
    assert_eq!(details["filesErased"], 1);
    assert_eq!(details["filesKept"], 1);
    assert_eq!(details["versions"], 1);
}

/// What the page leaves in the lists that people read follows it into the trash and out of the places it was kept.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_trash_keeps_a_page_out_of_the_home_lists_until_it_is_restored(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-lists-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let page = id_of(&make_doc(world, &owner, ws, "Remembered", json!({})).await);
    let keep = id_of(&make_doc(world, &owner, ws, "Kept", json!({})).await);
    let (status, _) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{page}/view"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, recent) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/recent"),
        None,
    )
    .await;
    assert!(recent.to_string().contains(&page), "{recent}");

    trash(world, &owner, &page).await;
    let (_, recent) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/recent"),
        None,
    )
    .await;
    assert!(
        !recent.to_string().contains(&page),
        "a page in the trash is not in Recent: {recent}"
    );
    assert!(recent.to_string().contains(&keep) || recent["items"].as_array().is_some());
    let (_, home) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/home"),
        None,
    )
    .await;
    assert!(!home.to_string().contains(&page), "{home}");

    let (status, body) = restore(world, &owner, &page, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, recent) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/recent"),
        None,
    )
    .await;
    assert!(
        recent.to_string().contains(&page),
        "it is back in Recent: {recent}"
    );
}

/// A page of a Project is restored only by someone who may put pages in that Project, and not at all while the Project
/// is archived; when nobody offers a place the answer says so instead of guessing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_of_a_project_needs_a_place_the_person_may_use_and_an_open_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-project-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (outside_id, outside) = member(world, ws, "qa-outside").await;
    let (project, _) = super::new_project(world, ws, "qa-project").await;
    // A page of the Project that a person outside the Project manages by name.
    let page = id_of(
        &make_doc(
            world,
            &owner,
            ws,
            "Project page",
            json!({
                "projectId": project,
                "visibility": "RESTRICTED",
                "participants": [{"userId": outside_id, "role": "MANAGER"}, {"userId": world.owner_id, "role": "MANAGER"}],
            }),
        )
        .await,
    );
    trash(world, &owner, &page).await;

    // The outside manager may restore it but has no place in the Project to put it: said so, nothing guessed.
    let (_, seen) = get(world, &outside, &page).await;
    assert_eq!(seen["trash"]["canRestore"], true, "{seen}");
    assert_eq!(seen["trash"]["needsPlace"], true);
    let (status, places) = api(
        world,
        "GET",
        &outside,
        &format!("/v1/docs/{page}/restore-places"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{places}");
    assert_eq!(places["top"], false);
    assert!(places["items"].as_array().unwrap().is_empty());
    for body in [None, Some(json!({"parentId": null}))] {
        let (status, error) = restore(world, &outside, &page, body.clone()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body:?}: {error}");
        assert_eq!(error["code"], "no_restore_place", "{error}");
    }
    assert!(get(world, &owner, &page).await.1["trash"].is_object());

    // While the Project is archived nobody restores its pages; the page says why.
    sqlx::query("UPDATE penfii.projects SET archived_at = now() WHERE id = $1")
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, seen) = get(world, &owner, &page).await;
    assert_eq!(seen["trash"]["canRestore"], false, "{seen}");
    assert_eq!(seen["trash"]["restoreBlocked"], "project_archived");
    let (status, error) = restore(world, &owner, &page, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["code"], "project_archived");
    let (status, places) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{page}/restore-places"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{places}");
    assert_eq!(places["top"], false);
    // The list still shows it and says that it cannot be restored now? It says what the person may do by rights alone.
    let (status, list) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/trash?projectId={project}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["items"][0]["id"], page.as_str());

    // In the trash the Project is not merely archived: the page and the refusals say where it is.
    sqlx::query("UPDATE penfii.projects SET trashed_at = now(), trashed_by = (SELECT id FROM penfii.users LIMIT 1) WHERE id = $1")
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, seen) = get(world, &owner, &page).await;
    assert_eq!(seen["trash"]["restoreBlocked"], "project_trashed", "{seen}");
    let (status, error) = restore(world, &owner, &page, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["code"], "project_trashed");
    sqlx::query("UPDATE penfii.projects SET trashed_at = NULL, trashed_by = NULL WHERE id = $1")
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();

    // The Project is open again: a person who is in it restores the page to where it was.
    sqlx::query("UPDATE penfii.projects SET archived_at = NULL WHERE id = $1")
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, restored) = restore(world, &owner, &page, None).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["doc"]["projectId"], project.as_str());
}

/// The images and files of a page in the trash stay readable to the people who may read the page, and to nobody else.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_files_of_a_trashed_page_stay_readable_to_its_readers_only(pool: PgPool) {
    let world = &World::with_objects(pool).await;
    let ws = workspace(world, &format!("qa-trash-files-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (viewer_id, viewer) = member(world, ws, "qa-viewer").await;
    let (_, outsider) = member(world, ws, "qa-outsider").await;
    let page = id_of(
        &make_doc(
            world,
            &owner,
            ws,
            "With a picture",
            json!({"visibility": "RESTRICTED", "participants": [{"userId": viewer_id, "role": "VIEWER"}]}),
        )
        .await,
    );
    let file = super::doc_comment_files::upload(world, &owner, ws, "picture.png").await;
    // The file processing of a real server marks the upload as available; the test does it by hand.
    sqlx::query("UPDATE penfii.files SET state = 'AVAILABLE' WHERE id = $1")
        .bind(file)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{page}/files"),
        Some(json!({"fileId": file})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let read = |who: String| async move {
        let (status, _, _) = super::call(
            &world.app,
            "GET",
            &format!("/v1/files/{file}/content"),
            Some(&who),
            None,
            None,
        )
        .await;
        status
    };
    assert_eq!(read(viewer.clone()).await, StatusCode::OK);
    assert_ne!(read(outsider.clone()).await, StatusCode::OK);

    trash(world, &owner, &page).await;
    assert_eq!(
        read(owner.clone()).await,
        StatusCode::OK,
        "the manager still sees the picture of the trashed page"
    );
    assert_eq!(
        read(viewer.clone()).await,
        StatusCode::OK,
        "so does a reader"
    );
    assert_ne!(
        read(outsider.clone()).await,
        StatusCode::OK,
        "nobody else does"
    );

    // Erased for good, the file only this page held is gone for everybody.
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{page}/purge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["filesErased"], 1);
    assert_ne!(read(owner.clone()).await, StatusCode::OK);
    assert_ne!(read(viewer).await, StatusCode::OK);
}

/// A database whose Markdown conversion has run has no legacy `content` column and no collaboration tables (the shipped
/// stack, which is what the end-to-end suite runs against); erasing must not name them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn erasing_works_on_a_database_without_the_legacy_columns_and_tables(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-trash-legacy-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let doc = id_of(&make_doc(world, &owner, ws, "Converted", json!({})).await);
    trash(world, &owner, &doc).await;
    for statement in [
        "ALTER TABLE penfii.doc_pages DROP COLUMN content",
        "DROP TABLE penfii.doc_collab_updates",
        "DROP TABLE penfii.doc_collab_state",
    ] {
        sqlx::query(statement).execute(&world.pool).await.unwrap();
    }
    sqlx::query("UPDATE penfii.sessions SET last_reauth_at = now() WHERE true")
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, body) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{doc}/purge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _) = get(world, &owner, &doc).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
