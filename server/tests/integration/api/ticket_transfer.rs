//! Copy, Move and Mirror across the rest of the product: search, references, keys, private channels and My Work
//! (PFI-054 #5, PFI-056 #9, PFI-057 #3/#10/#16, PFI-058 #7/#8/#11, PFI-059 #2/#8).

use super::search::{find, index_now, search_world, titles};
use super::{World, call, get_as, grant, invite_member, make_ticket, new_project, post_as};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn made(world: &World, project: &str, body: Value) -> Value {
    let (status, value) = make_ticket(world, project, &Uuid::new_v4().to_string(), body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value
}

async fn move_to(world: &World, ticket: &Value, target: &str) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!(
            "/v1/tickets/{}/commands/move-to-project",
            ticket["id"].as_str().unwrap()
        ),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": target, "expectedRevision": ticket["revisionNo"]}),
    )
    .await
}

async fn resolve(world: &World, cookie: &str, kind: &str, id: &Value) -> Value {
    let (status, value, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/references/resolve", world.workspace_id),
        Some(cookie),
        None,
        Some(json!({"items": [{"kind": kind, "id": id}]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value["items"][0].clone()
}

async fn private_channel(world: &World, project: &str, name: &str) -> Value {
    let (status, room, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": name, "visibility": "PRIVATE", "projectId": project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{room}");
    room
}

fn initial(workflow: &Value) -> String {
    workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn state(workflow: &Value, category: &str) -> String {
    workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == category)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// PFI-054 #5 and PFI-057 #16: after a Move the old key still finds the Ticket in search, the text of its body and
/// comments is untouched, and the references in and to it resolve for whoever may read their targets, nobody else.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_moved_ticket_is_found_by_its_old_key_and_its_references_still_resolve(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let named = made(
        world,
        &a,
        json!({"title": "Named elsewhere", "hierarchyKind": "TASK"}),
    )
    .await;
    let body = format!(
        "Depends on [#](penfii:ticket/{})",
        named["id"].as_str().unwrap()
    );
    let walker = made(
        world,
        &a,
        json!({"title": "Wandering walker", "hierarchyKind": "TASK", "descriptionMd": body}),
    )
    .await;
    let walker_id = walker["id"].as_str().unwrap();
    let comment_text = format!("See [#](penfii:ticket/{})", named["id"].as_str().unwrap());
    let (status, comment) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{walker_id}/comments"),
        &Uuid::new_v4().to_string(),
        json!({"bodyMd": comment_text}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{comment}");
    let pointer = made(
        world,
        &a,
        json!({"title": "Points at the walker", "hierarchyKind": "TASK",
               "descriptionMd": format!("Follow [#](penfii:ticket/{walker_id})")}),
    )
    .await;
    let old_key = walker["key"].as_str().unwrap().to_owned();

    let (status, done) = move_to(world, &walker, &b).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let new_key = done["ticket"]["key"].as_str().unwrap().to_owned();
    assert_ne!(new_key, old_key);

    // The text is what was written, byte for byte.
    let (_, moved) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{walker_id}"),
    )
    .await;
    assert_eq!(moved["descriptionMd"], body);
    let (_, comments) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{walker_id}/comments"),
    )
    .await;
    assert!(comments.to_string().contains(&comment_text), "{comments}");

    // Search: the new key, the old key and the title all find it once, now in the target.
    index_now(&sw, ws).await;
    for query in [old_key.as_str(), new_key.as_str(), "Wandering walker"] {
        let (status, found) = find(&sw, &world.owner_cookie, ws, query, "ticket").await;
        assert_eq!(status, StatusCode::OK, "{found}");
        assert_eq!(titles(&found), ["Wandering walker"], "{query}: {found}");
    }

    // Who reads both Projects resolves both ends; the moved Ticket names its new Project.
    let (both, both_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, both, "VIEWER").await;
    grant(world, &b, both, "VIEWER").await;
    let me = resolve(world, &both_cookie, "TICKET", &walker["id"]).await;
    assert_eq!(me["available"], true, "{me}");
    assert_eq!(me["projectId"], json!(b));
    assert_eq!(
        resolve(world, &both_cookie, "TICKET", &named["id"]).await["available"],
        true
    );
    // Who reads only the target opens the Ticket, but the reference into the source stays closed to them.
    let (target_only, target_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &b, target_only, "VIEWER").await;
    let (status, _) = get_as(world, &target_cookie, &format!("/v1/tickets/{walker_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let hidden = resolve(world, &target_cookie, "TICKET", &named["id"]).await;
    assert_eq!(
        hidden,
        json!({"kind": "TICKET", "id": named["id"], "available": false})
    );
    // Who reads only the source no longer sees the moved Ticket: not by the old key, not by reference, not in search.
    let (source_only, source_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, source_only, "VIEWER").await;
    let (status, _) = get_as(world, &source_cookie, &format!("/v1/tickets/{walker_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get_as(
        world,
        &source_cookie,
        &format!("/v1/workspaces/{ws}/tickets/by-key/{old_key}"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let gone = resolve(world, &source_cookie, "TICKET", &walker["id"]).await;
    assert_eq!(gone["available"], false, "{gone}");
    let (_, pointer_read) = get_as(
        world,
        &source_cookie,
        &format!("/v1/tickets/{}", pointer["id"].as_str().unwrap()),
    )
    .await;
    assert!(
        !pointer_read.to_string().contains("Wandering"),
        "{pointer_read}"
    );
    let (_, found) = find(&sw, &source_cookie, ws, &old_key, "ticket").await;
    assert!(titles(&found).is_empty(), "{found}");
}

/// PFI-057 #3: a key a Ticket leaves behind is never issued again, not to a new Ticket and not when the Ticket comes
/// back; it keeps finding the Ticket that had it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_key_left_behind_by_a_move_is_never_issued_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let walker = made(
        world,
        &a,
        json!({"title": "Walker", "hierarchyKind": "TASK"}),
    )
    .await;
    let first_key = walker["key"].as_str().unwrap().to_owned();
    let (status, away) = move_to(world, &walker, &b).await;
    assert_eq!(status, StatusCode::OK, "{away}");

    let mut issued = Vec::new();
    for title in ["after one", "after two"] {
        issued.push(
            made(world, &a, json!({"title": title, "hierarchyKind": "TASK"})).await["key"].clone(),
        );
    }
    // And back again: a new key in its old Project, never the one it had.
    let (status, back) = move_to(world, &away["ticket"], &a).await;
    assert_eq!(status, StatusCode::OK, "{back}");
    issued.push(back["ticket"]["key"].clone());
    let issued: Vec<String> = issued
        .iter()
        .map(|k| k.as_str().unwrap().to_owned())
        .collect();
    assert!(
        !issued.contains(&first_key),
        "{first_key} issued again: {issued:?}"
    );
    let distinct: std::collections::BTreeSet<_> = issued.iter().collect();
    assert_eq!(distinct.len(), issued.len(), "{issued:?}");
    for key in [
        &first_key,
        &away["ticket"]["key"].as_str().unwrap().to_owned(),
    ] {
        let (status, found) = get_as(
            world,
            &world.owner_cookie,
            &format!("/v1/workspaces/{ws}/tickets/by-key/{key}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{found}");
        assert_eq!(found["ticket"]["id"], walker["id"], "{key}");
        assert_eq!(found["matchedBy"], "PREVIOUS");
    }
}

/// PFI-057 #10, PFI-059 #2/#8: a Ticket of a private channel is not moved, so access is never widened; someone outside
/// the channel cannot even tell it is there. Nothing changes either way.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_private_channel_ticket_is_not_moved_and_nothing_changes(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let room = private_channel(world, &a, "secret").await;
    let hidden = made(
        world,
        &a,
        json!({"title": "Hidden plan", "hierarchyKind": "TASK", "channelId": room["id"]}),
    )
    .await;
    let id = hidden["id"].as_str().unwrap();
    let (status, refused) = move_to(world, &hidden, &b).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "channel_restricted");
    // An editor of both Projects who is not in the channel: not found, as if there were nothing.
    let (editor, editor_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, editor, "EDITOR").await;
    grant(world, &b, editor, "EDITOR").await;
    let (status, refused) = post_as(
        world,
        &editor_cookie,
        &format!("/v1/tickets/{id}/commands/move-to-project"),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "expectedRevision": hidden["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert!(!refused.to_string().contains("Hidden plan"));
    let (_, after) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(after["projectId"], json!(a));
    assert_eq!(after["key"], hidden["key"]);
    assert_eq!(after["revisionNo"], hidden["revisionNo"]);
    let aliases: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_key_aliases WHERE ticket_id=$1::text::uuid",
    )
    .bind(id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(aliases, 0);
}

/// PFI-056 #9: a copy says where it came from only to whoever may read the source now.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_names_its_source_only_to_who_can_read_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(
        world,
        &a,
        json!({"title": "Secret origin", "hierarchyKind": "TASK"}),
    )
    .await;
    let (status, copied) = post_as(
        world,
        &world.owner_cookie,
        &format!(
            "/v1/tickets/{}/commands/copy",
            source["id"].as_str().unwrap()
        ),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "title": "Plain copy"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{copied}");
    let copy_path = format!("/v1/tickets/{}", copied["ticket"]["id"].as_str().unwrap());
    let (_, own) = get_as(world, &world.owner_cookie, &copy_path).await;
    assert_eq!(own["copiedFrom"]["id"], source["id"]);

    let (reader, reader_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &b, reader, "VIEWER").await;
    let (status, seen) = get_as(world, &reader_cookie, &copy_path).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert!(seen["copiedFrom"].is_null(), "{seen}");
    let text = seen.to_string();
    for leak in [
        source["id"].as_str().unwrap(),
        source["key"].as_str().unwrap(),
        "Secret origin",
    ] {
        assert!(!text.contains(leak), "{leak} leaks: {text}");
    }
    // Reading the source later shows it.
    grant(world, &a, reader, "VIEWER").await;
    let (_, seen) = get_as(world, &reader_cookie, &copy_path).await;
    assert_eq!(seen["copiedFrom"]["id"], source["id"]);
}

/// PFI-058 #7: a Mirror of a private channel's Ticket shows on the target Board only to people in that channel; an
/// editor of both Projects outside it sees no card and no count and cannot place it anywhere.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_of_a_private_channel_ticket_shows_only_to_its_members(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let (c, c_flow) = new_project(world, ws, "Third").await;
    let room = private_channel(world, &a, "inner").await;
    let hidden = made(
        world,
        &a,
        json!({"title": "Inner circle", "hierarchyKind": "TASK", "channelId": room["id"]}),
    )
    .await;
    let id = hidden["id"].as_str().unwrap();
    let column = initial(&b_flow);
    let (status, placed) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/mirrors"),
        &Uuid::new_v4().to_string(),
        json!({"projectId": b, "statusId": column}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{placed}");
    let (_, owner_board) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{b}/board"),
    )
    .await;
    assert!(
        owner_board.to_string().contains("Inner circle"),
        "the channel member sees it"
    );

    let (editor, editor_cookie) = invite_member(world, ws, "MEMBER").await;
    for project in [&a, &b, &c] {
        grant(world, project, editor, "EDITOR").await;
    }
    let (status, board) = get_as(world, &editor_cookie, &format!("/v1/projects/{b}/board")).await;
    assert_eq!(status, StatusCode::OK, "{board}");
    let text = board.to_string();
    assert!(
        !text.contains("Inner circle") && !text.contains(id),
        "{text}"
    );
    for col in board["columns"].as_array().unwrap() {
        assert_eq!(col["mirrorCount"], 0, "{col}");
    }
    let (status, _) = post_as(
        world,
        &editor_cookie,
        &format!("/v1/tickets/{id}/mirrors"),
        &Uuid::new_v4().to_string(),
        json!({"projectId": c, "statusId": initial(&c_flow)}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get_as(world, &editor_cookie, &format!("/v1/tickets/{id}/mirrors")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// PFI-058 #8 and #11: a Ticket placed on two other Boards whose workflows differ is still one Ticket: one search
/// hit, one row in My Work, one count; each placement moves on its own and the source stays as it was.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mirrors_on_two_differing_boards_stay_one_ticket_everywhere(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target one").await;
    let (c, c_before) = new_project(world, ws, "Target two").await;
    // The second target's workflow has a column the first does not.
    let (status, review) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{c}/workflow/states"),
        &Uuid::new_v4().to_string(),
        json!({"expectedWorkflowVersion": c_before["version"], "name": "Review", "category": "IN_PROGRESS", "position": 2}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{review}");
    let (_, c_flow) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{c}/workflow"),
    )
    .await;
    let review_id = c_flow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "Review")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(
        b_flow["states"].as_array().unwrap().len(),
        c_flow["states"].as_array().unwrap().len()
    );
    let source = made(
        world,
        &a,
        json!({"title": "Shared across boards", "hierarchyKind": "TASK", "assigneeId": world.owner_id}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let mut placements = Vec::new();
    for (project, column) in [(&b, initial(&b_flow)), (&c, review_id.clone())] {
        let (status, placed) = post_as(
            world,
            &world.owner_cookie,
            &format!("/v1/tickets/{id}/mirrors"),
            &Uuid::new_v4().to_string(),
            json!({"projectId": project, "statusId": column}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{placed}");
        placements.push(placed);
    }
    // One placement moves; the other and the source do not.
    let b_doing = state(&b_flow, "IN_PROGRESS");
    let (status, moved, _) = call(
        &world.app,
        "PATCH",
        &format!(
            "/v1/tickets/{id}/mirrors/{}",
            placements[0]["id"].as_str().unwrap()
        ),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"statusId": b_doing})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let (_, listed) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/mirrors"),
    )
    .await;
    let column_of = |project: &str| {
        listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["project"]["id"] == project)
            .unwrap()["status"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(column_of(&b), b_doing);
    assert_eq!(column_of(&c), review_id);
    let (_, after) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(after["statusId"], source["statusId"]);
    assert_eq!(after["revisionNo"], source["revisionNo"]);

    // My Work and search list the Ticket once.
    let (status, work) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/work?scope=WORKSPACE"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{work}");
    let rows = work["tickets"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["id"] == source["id"])
        .count();
    assert_eq!(rows, 1, "{work}");
    index_now(&sw, ws).await;
    let (_, found) = find(
        &sw,
        &world.owner_cookie,
        ws,
        "Shared across boards",
        "ticket",
    )
    .await;
    assert_eq!(titles(&found), ["Shared across boards"], "{found}");
}
