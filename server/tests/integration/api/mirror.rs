//! Mirrors: one Ticket shown on another Project's Board (6th round, PFI-058).

use super::{World, call, get_as, grant, invite_member, make_ticket, new_project, post_as};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashMap;
use uuid::Uuid;

fn state_id(workflow: &Value, name: &str) -> String {
    workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == name)
        .unwrap_or_else(|| panic!("no state {name}: {workflow}"))["id"]
        .as_str()
        .unwrap()
        .to_owned()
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

async fn ticket(world: &World, project: &str, title: &str) -> String {
    let (status, value) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title, "hierarchyKind": "TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value["id"].as_str().unwrap().to_owned()
}

async fn mirror(
    world: &World,
    cookie: &str,
    ticket: &str,
    project: &str,
    status: &str,
) -> (StatusCode, Value) {
    post_as(
        world,
        cookie,
        &format!("/v1/tickets/{ticket}/mirrors"),
        &Uuid::new_v4().to_string(),
        json!({"projectId": project, "statusId": status}),
    )
    .await
}

async fn send(
    world: &World,
    method: &str,
    cookie: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, value, _) = call(
        &world.app,
        method,
        path,
        Some(cookie),
        Some(&Uuid::new_v4().to_string()),
        body,
    )
    .await;
    (status, value)
}

async fn board(world: &World, cookie: &str, project: &str) -> Value {
    let (status, value) = get_as(world, cookie, &format!("/v1/projects/{project}/board")).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

fn column<'a>(board: &'a Value, state: &str) -> &'a Value {
    board["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["stateId"] == state)
        .unwrap()
}

fn mirror_ids(column: &Value) -> Vec<String> {
    column["mirrors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["ticket"]["id"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_is_a_placement_that_counts_nothing(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, a_flow) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let id = ticket(world, &a, "Shared work").await;
    let own = ticket(world, &b, "Own work").await;
    let b_initial = initial(&b_flow);

    let (status, created) = mirror(world, &owner, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["project"]["id"], b);
    assert_eq!(created["status"]["id"], b_initial);

    // The target Board: one real card, one Mirror, and every count is of real tickets only.
    let target = board(world, &owner, &b).await;
    let col = column(&target, &b_initial);
    assert_eq!(col["ticketCount"], 1);
    assert_eq!(col["mirrorCount"], 1);
    assert_eq!(col["tickets"].as_array().unwrap().len(), 1);
    assert_eq!(col["tickets"][0]["id"], own);
    assert_eq!(mirror_ids(col), vec![id.clone()]);
    let card = &col["mirrors"][0];
    assert_eq!(card["ticket"]["projectId"], a);
    assert_eq!(card["sourceProject"]["id"], a);
    assert_eq!(card["canPlace"], true);
    // The source Board has no Mirror of its own, and its count is unchanged.
    let source = board(world, &owner, &a).await;
    for column in source["columns"].as_array().unwrap() {
        assert_eq!(column["mirrorCount"], 0);
    }
    assert_eq!(column(&source, &initial(&a_flow))["ticketCount"], 1);

    // Lists and detail show the Ticket once, in its own Project.
    let (_, list_b) = get_as(world, &owner, &format!("/v1/projects/{b}/tickets")).await;
    assert_eq!(
        list_b
            .as_array()
            .map(Vec::len)
            .unwrap_or_else(|| list_b["items"].as_array().unwrap().len()),
        1
    );
    let (_, detail) = get_as(world, &owner, &format!("/v1/tickets/{id}")).await;
    assert_eq!(detail["projectId"], a);

    // Duplicates and the Ticket's own Project are refused.
    let (status, error) = mirror(world, &owner, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["code"], "mirror_exists");
    let (status, error) = mirror(world, &owner, &id, &a, &initial(&a_flow)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["code"], "mirror_same_project");
    // A state of another Project's workflow is not a column of the target.
    let (c, _) = new_project(world, ws, "Third").await;
    let (status, _) = mirror(world, &owner, &id, &c, &b_initial).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // The Ticket's detail lists the placement.
    let (status, listed) = get_as(world, &owner, &format!("/v1/tickets/{id}/mirrors")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn placing_a_mirror_is_independent_of_the_source(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, a_flow) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let id = ticket(world, &a, "Shared work").await;
    let other = ticket(world, &a, "Second").await;
    let b_initial = initial(&b_flow);
    let b_done = state_id(&b_flow, "Done");
    let (_, one) = mirror(world, &owner, &id, &b, &b_initial).await;
    let (_, two) = mirror(world, &owner, &other, &b, &b_initial).await;

    let before: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(Uuid::parse_str(&id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    // A different column of the target's own workflow, with no transition rule involved.
    let (status, placed) = send(
        world,
        "PATCH",
        &owner,
        &format!("/v1/tickets/{id}/mirrors/{}", one["id"].as_str().unwrap()),
        Some(json!({"statusId": b_done, "expectedVersion": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{placed}");
    assert_eq!(placed["version"], 2);
    let after: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(Uuid::parse_str(&id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(before, after, "a placement is not a ticket revision");
    let source = board(world, &owner, &a).await;
    assert_eq!(column(&source, &initial(&a_flow))["ticketCount"], 2);
    let statuses: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind='ticket.status_changed' AND target_id=$1",
    )
    .bind(Uuid::parse_str(&id).unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(statuses, 0);
    let target = board(world, &owner, &b).await;
    assert_eq!(mirror_ids(column(&target, &b_done)), vec![id.clone()]);
    assert_eq!(mirror_ids(column(&target, &b_initial)), vec![other.clone()]);
    // A stale version is refused with the current one.
    let (status, stale) = send(
        world,
        "PATCH",
        &owner,
        &format!("/v1/tickets/{id}/mirrors/{}", one["id"].as_str().unwrap()),
        Some(json!({"statusId": b_initial, "expectedVersion": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");
    // Order among Mirror cards of a column: before the other one, and a stale anchor.
    let (status, moved) = send(
        world,
        "PATCH",
        &owner,
        &format!("/v1/tickets/{id}/mirrors/{}", one["id"].as_str().unwrap()),
        Some(json!({"statusId": b_initial, "placement": {"beforeId": other}})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let target = board(world, &owner, &b).await;
    assert_eq!(
        mirror_ids(column(&target, &b_initial)),
        vec![id.clone(), other.clone()]
    );
    let (status, error) = send(
        world,
        "PATCH",
        &owner,
        &format!(
            "/v1/tickets/{other}/mirrors/{}",
            two["id"].as_str().unwrap()
        ),
        Some(json!({"placement": {"afterId": Uuid::new_v4()}})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{error}");
    assert_eq!(error["code"], "stale_anchor");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mirror_permissions_follow_both_projects(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let id = ticket(world, &a, "Shared work").await;
    let b_initial = initial(&b_flow);
    let (editor, editor_cookie) = invite_member(world, ws, "MEMBER").await;
    let (viewer, viewer_cookie) = invite_member(world, ws, "MEMBER").await;
    let (outsider, outsider_cookie) = invite_member(world, ws, "MEMBER").await;
    let _ = outsider;
    grant(world, &a, editor, "VIEWER").await;
    grant(world, &b, editor, "EDITOR").await;
    grant(world, &b, viewer, "VIEWER").await;
    // Target-only access (no read of the source) cannot add, and cannot even tell the Ticket exists.
    let (target_only, target_only_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &b, target_only, "EDITOR").await;
    let (status, _) = mirror(world, &target_only_cookie, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A viewer of the target can read the source only if they hold a role there: here they do not.
    let (status, _) = mirror(world, &viewer_cookie, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    grant(world, &a, viewer, "VIEWER").await;
    let (status, _) = mirror(world, &viewer_cookie, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Reads the source, edits the target: allowed.
    let (status, created) = mirror(world, &editor_cookie, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let mirror_id = created["id"].as_str().unwrap().to_owned();

    // Hidden placement: whoever sees the target Board but cannot read the source gets no card and no count.
    let hidden = board(world, &target_only_cookie, &b).await;
    let col = column(&hidden, &b_initial);
    assert_eq!(col["mirrorCount"], 0);
    assert!(col["mirrors"].as_array().unwrap().is_empty());
    assert!(!hidden.to_string().contains("Shared work"));
    // Who reads both sees the card; a viewer cannot place or remove it.
    let seen = board(world, &viewer_cookie, &b).await;
    let card = &column(&seen, &b_initial)["mirrors"][0];
    assert_eq!(card["canPlace"], false);
    assert_eq!(card["canRemove"], false);
    let (status, _) = send(
        world,
        "PATCH",
        &viewer_cookie,
        &format!("/v1/tickets/{id}/mirrors/{mirror_id}"),
        Some(json!({"placement": {"position": "first"}})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = send(
        world,
        "DELETE",
        &viewer_cookie,
        &format!("/v1/tickets/{id}/mirrors/{mirror_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Losing read access to the source hides the card without touching the row.
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1 AND user_id=$2")
        .bind(Uuid::parse_str(&a).unwrap())
        .bind(viewer)
        .execute(&world.pool)
        .await
        .unwrap();
    let seen = board(world, &viewer_cookie, &b).await;
    assert_eq!(column(&seen, &b_initial)["mirrorCount"], 0);
    let (status, _) = send(
        world,
        "DELETE",
        &viewer_cookie,
        &format!("/v1/tickets/{id}/mirrors/{mirror_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // Nobody in the target at all: the Board is not theirs.
    let (status, _) = get_as(world, &outsider_cookie, &format!("/v1/projects/{b}/board")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // The editor of the target removes only the placement; the Ticket stays.
    let (status, removed) = send(
        world,
        "DELETE",
        &editor_cookie,
        &format!("/v1/tickets/{id}/mirrors/{mirror_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    let (status, _) = get_as(world, &owner, &format!("/v1/tickets/{id}")).await;
    assert_eq!(status, StatusCode::OK);
    let board_b = board(world, &owner, &b).await;
    assert_eq!(column(&board_b, &b_initial)["mirrorCount"], 0);
    // An admin of the source's Project may remove a placement in a Project where they are no editor.
    let (_, again) = mirror(world, &owner, &id, &b, &b_initial).await;
    let (admin, admin_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, admin, "ADMIN").await;
    grant(world, &b, admin, "VIEWER").await;
    let (status, removed) = send(
        world,
        "DELETE",
        &admin_cookie,
        &format!("/v1/tickets/{id}/mirrors/{}", again["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{removed}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_follows_the_lifecycle_of_its_source(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let id = ticket(world, &a, "Shared work").await;
    let b_initial = initial(&b_flow);
    let (_, created) = mirror(world, &owner, &id, &b, &b_initial).await;
    let shown = |board: &Value| column(board, &b_initial)["mirrorCount"].as_i64().unwrap();
    assert_eq!(shown(&board(world, &owner, &b).await), 1);

    // Archived: hidden, kept, and not mirrored again. Unarchived: back where it was.
    let (status, _) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{id}/commands/archive"),
        &Uuid::new_v4().to_string(),
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status}");
    assert_eq!(shown(&board(world, &owner, &b).await), 0);
    let (status, _) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{id}/commands/unarchive"),
        &Uuid::new_v4().to_string(),
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status}");
    assert_eq!(shown(&board(world, &owner, &b).await), 1);

    // Trashed: hidden; restored: back.
    let (status, _) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{id}/commands/trash"),
        &Uuid::new_v4().to_string(),
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status}");
    assert_eq!(shown(&board(world, &owner, &b).await), 0);
    let kept: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id=$1")
            .bind(Uuid::parse_str(&id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(kept, 1);
    let (status, _) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{id}/commands/restore-from-trash"),
        &Uuid::new_v4().to_string(),
        json!({}),
    )
    .await;
    assert!(
        status == StatusCode::OK || status == StatusCode::NO_CONTENT,
        "{status}"
    );
    assert_eq!(shown(&board(world, &owner, &b).await), 1);

    // Purged: the placement is deleted with its event.
    let ticket_id = Uuid::parse_str(&id).unwrap();
    let mut conn = world.pool.acquire().await.unwrap();
    sqlx::query("UPDATE penfii.tickets SET trashed_at=now() WHERE id=$1")
        .bind(ticket_id)
        .execute(&mut *conn)
        .await
        .unwrap();
    drop(conn);
    penfii_core::work::ticket_lifecycle::purge_ticket(&world.pool, world.owner_id, ticket_id)
        .await
        .unwrap();
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id=$1")
            .bind(ticket_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(left, 0);
    // The event is kept; its facts are erased with the rest of the purged ticket's events.
    let events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind='ticket.mirror_removed' AND target_id=$1",
    )
    .bind(ticket_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(events, 1);
    let _ = created;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_a_column_moves_its_placements_to_the_initial_state(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let id = ticket(world, &a, "Shared work").await;
    let review = state_id(&b_flow, "In Progress");
    let (status, created) = mirror(world, &owner, &id, &b, &review).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let version = b_flow["version"].as_i64().unwrap();
    let (status, deleted) = send(
        world,
        "DELETE",
        &owner,
        &format!("/v1/projects/{b}/workflow/states/{review}?expectedWorkflowVersion={version}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{deleted}");
    let target = board(world, &owner, &b).await;
    assert_eq!(mirror_ids(column(&target, &initial(&b_flow))), vec![id]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn moving_the_source_into_a_mirror_project_removes_that_placement_only(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, a_flow) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let (c, c_flow) = new_project(world, ws, "Third").await;
    let id = ticket(world, &a, "Walker").await;
    mirror(world, &owner, &id, &b, &initial(&b_flow)).await;
    mirror(world, &owner, &id, &c, &initial(&c_flow)).await;
    let (_, detail) = get_as(world, &owner, &format!("/v1/tickets/{id}")).await;
    let (status, done) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{id}/commands/move-to-project"),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "expectedRevision": detail["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let board_b = board(world, &owner, &b).await;
    assert!(mirror_ids(column(&board_b, &initial(&b_flow))).is_empty());
    assert_eq!(column(&board_b, &initial(&b_flow))["ticketCount"], 1);
    let board_c = board(world, &owner, &c).await;
    assert_eq!(
        mirror_ids(column(&board_c, &initial(&c_flow))),
        vec![id.clone()]
    );
    // The old Project may keep a placement of its former ticket.
    let (status, _) = mirror(world, &owner, &id, &a, &initial(&a_flow)).await;
    assert_eq!(status, StatusCode::CREATED);
}

/// PFI-103 (consumers.md, Mirror): a Mirror card carries no body; the Ticket it opens is the source, read with the
/// source's permissions. Who reads both Projects gets the source's Markdown (a reference they may not open masked);
/// who holds only the target gets no card, no Ticket and no text.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_shows_the_source_markdown_only_to_who_may_read_the_source(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let (hidden_project, _) = new_project(world, ws, "Elsewhere").await;
    let hidden = ticket(world, &hidden_project, "Not yours").await;
    let body =
        format!("## quartz-mirror-body\n\nDepends on [#](penfii:ticket/{hidden})\n\n- [ ] step");
    let (status, made) = make_ticket(
        world,
        &a,
        &Uuid::new_v4().to_string(),
        json!({"title": "Shared work", "hierarchyKind": "TASK", "descriptionMd": body}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id = made["id"].as_str().unwrap().to_owned();
    let b_initial = initial(&b_flow);
    let (status, placed) = mirror(world, &owner, &id, &b, &b_initial).await;
    assert_eq!(status, StatusCode::CREATED, "{placed}");
    let (both, both_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, both, "VIEWER").await;
    grant(world, &b, both, "VIEWER").await;
    let (target_only, target_only_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &b, target_only, "VIEWER").await;

    // The card on the target Board is the same for both: it never carries the body.
    let seen = board(world, &both_cookie, &b).await;
    assert_eq!(mirror_ids(column(&seen, &b_initial)), vec![id.clone()]);
    assert!(
        !seen.to_string().contains("quartz"),
        "a card carries no body: {seen}"
    );
    // Opening it reads the source Ticket: its Markdown, with the reference this reader may not open masked.
    let (status, read) = get_as(world, &both_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    let text = read["descriptionMd"].as_str().unwrap();
    assert!(
        text.starts_with("## quartz-mirror-body\n\nDepends on [restricted](penfii:restricted/"),
        "{text}"
    );
    assert!(text.ends_with("- [ ] step"), "{text}");
    assert!(!text.contains(&hidden), "{text}");
    // The owner may open everything and gets the stored text.
    let (_, full) = get_as(world, &owner, &format!("/v1/tickets/{id}")).await;
    assert_eq!(full["descriptionMd"], json!(body));

    // The target alone: no card, no Ticket, no text.
    let seen = board(world, &target_only_cookie, &b).await;
    assert!(
        column(&seen, &b_initial)["mirrors"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(!seen.to_string().contains("quartz") && !seen.to_string().contains("Shared work"));
    let (status, refused) = get_as(world, &target_only_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert!(!refused.to_string().contains("quartz"));
}

/// Every placement row and every source Ticket's status and revision, to compare before and after a move.
async fn snapshot(world: &World) -> (Vec<(Uuid, Uuid, String, i64)>, Vec<(Uuid, Uuid, i64)>) {
    let mirrors = sqlx::query_as(
        "SELECT id, status_id, sort_key::text, version FROM penfii.ticket_mirrors ORDER BY id",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let tickets =
        sqlx::query_as("SELECT id, status_id, revision_no FROM penfii.tickets ORDER BY id")
            .fetch_all(&world.pool)
            .await
            .unwrap();
    (mirrors, tickets)
}

/// The rows of `after` that differ from `before`, by id.
fn changed(before: &[(Uuid, Uuid, String, i64)], after: &[(Uuid, Uuid, String, i64)]) -> Vec<Uuid> {
    after
        .iter()
        .filter(|row| !before.contains(row))
        .map(|row| row.0)
        .collect()
}

/// PFI-058: what the web Board sends for a drag (a column and a neighbour, or a neighbour alone within the Mirror
/// group) moves that one placement. The source Tickets keep their status and revision, no status event is written,
/// and the other Mirrors of the Board and the same Ticket's Mirror on another Board stay as they were.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_dragged_mirror_moves_only_its_own_placement(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let (c, c_flow) = new_project(world, ws, "Elsewhere").await;
    let b_initial = initial(&b_flow);
    let b_done = state_id(&b_flow, "Done");
    let x = ticket(world, &a, "X").await;
    let y = ticket(world, &a, "Y").await;
    let z = ticket(world, &a, "Z").await;
    let mut placed = HashMap::new();
    for id in [&x, &y, &z] {
        let (status, made) = mirror(world, &owner, id, &b, &b_initial).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        placed.insert(id.clone(), made["id"].as_str().unwrap().to_owned());
    }
    let (status, _) = mirror(world, &owner, &x, &c, &initial(&c_flow)).await;
    assert_eq!(status, StatusCode::CREATED);
    let (_, ticket_rows) = snapshot(world).await;

    // Each step: the request a drop sends, and the order of the two columns after it.
    let steps = [
        // x into the empty Done column.
        (
            &x,
            json!({"statusId": b_done, "placement": {"position": "last"}}),
        ),
        // y into Done, before x.
        (
            &y,
            json!({"statusId": b_done, "placement": {"beforeId": x}}),
        ),
        // Within the Mirror group of Done: x back above y.
        (&x, json!({"placement": {"beforeId": y}})),
        // Within the Mirror group of the first column, z alone stays; y after it in that column.
        (
            &y,
            json!({"statusId": b_initial, "placement": {"afterId": z}}),
        ),
    ];
    let orders = [
        (vec![y.clone(), z.clone()], vec![x.clone()]),
        (vec![z.clone()], vec![y.clone(), x.clone()]),
        (vec![z.clone()], vec![x.clone(), y.clone()]),
        (vec![z.clone(), y.clone()], vec![x.clone()]),
    ];
    for ((id, body), (first, done)) in steps.iter().zip(orders) {
        let (before, _) = snapshot(world).await;
        let mirror_id = &placed[*id];
        let (status, value) = send(
            world,
            "PATCH",
            &owner,
            &format!("/v1/tickets/{id}/mirrors/{mirror_id}"),
            Some(body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}: {value}");
        let (after, tickets) = snapshot(world).await;
        assert_eq!(
            changed(&before, &after),
            vec![Uuid::parse_str(mirror_id).unwrap()],
            "{body}: only the dragged placement changed"
        );
        assert_eq!(tickets, ticket_rows, "{body}: no source Ticket changed");
        let target = board(world, &owner, &b).await;
        assert_eq!(mirror_ids(column(&target, &b_initial)), first, "{body}");
        assert_eq!(mirror_ids(column(&target, &b_done)), done, "{body}");
    }
    let events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind='ticket.status_changed'",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(events, 0);
}

/// PFI-058: a drag needs an editor of the Board who reads the source, and a neighbour the person cannot read is
/// treated as one that is not there. A refused move changes nothing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_drag_is_refused_without_rights_and_changes_nothing(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (hidden, _) = new_project(world, ws, "Hidden").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let b_initial = initial(&b_flow);
    let b_done = state_id(&b_flow, "Done");
    let x = ticket(world, &a, "X").await;
    let secret = ticket(world, &hidden, "Secret").await;
    let (_, made) = mirror(world, &owner, &x, &b, &b_initial).await;
    let x_mirror = made["id"].as_str().unwrap().to_owned();
    let (status, _) = mirror(world, &owner, &secret, &b, &b_initial).await;
    assert_eq!(status, StatusCode::CREATED);

    let (viewer, viewer_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, viewer, "VIEWER").await;
    grant(world, &b, viewer, "VIEWER").await;
    let (target_only, target_only_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &b, target_only, "EDITOR").await;
    let (editor, editor_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, editor, "VIEWER").await;
    grant(world, &b, editor, "EDITOR").await;

    let path = format!("/v1/tickets/{x}/mirrors/{x_mirror}");
    let before = snapshot(world).await;
    for (cookie, body, expected) in [
        (
            &viewer_cookie,
            json!({"statusId": b_done}),
            StatusCode::FORBIDDEN,
        ),
        (
            &target_only_cookie,
            json!({"statusId": b_done}),
            StatusCode::NOT_FOUND,
        ),
        (
            &editor_cookie,
            json!({"placement": {"beforeId": secret}}),
            StatusCode::CONFLICT,
        ),
    ] {
        let (status, value) = send(world, "PATCH", cookie, &path, Some(body.clone())).await;
        assert_eq!(status, expected, "{body}: {value}");
        if expected == StatusCode::CONFLICT {
            assert_eq!(
                value["code"], "stale_anchor",
                "a card the person cannot read is no neighbour"
            );
        }
        assert_eq!(snapshot(world).await, before, "{body}: nothing changed");
    }
    // The same editor may drag it to a column, next to nothing they cannot read.
    let (status, value) = send(
        world,
        "PATCH",
        &editor_cookie,
        &path,
        Some(json!({"statusId": b_done, "placement": {"position": "first"}})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
}

/// UI-1-S-15: Mirror cards find their neighbour by the rank as a number too.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_card_goes_where_it_is_put_whatever_the_ranks_look_like(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let column_id = initial(&b_flow);
    let ranks = [
        "-999", "9", "10", "999", "1000", "9216", "9728.5", "10240", "100000",
    ];
    let (mut ids, mut mirrors) = (Vec::new(), Vec::new());
    for rank in ranks {
        let id = ticket(world, &a, rank).await;
        let (status, made) = mirror(world, &owner, &id, &b, &column_id).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        let mirror_id = made["id"].as_str().unwrap().to_owned();
        sqlx::query("UPDATE penfii.ticket_mirrors SET sort_key=$2::numeric WHERE id=$1::uuid")
            .bind(&mirror_id)
            .bind(rank)
            .execute(&world.pool)
            .await
            .unwrap();
        ids.push(id);
        mirrors.push(mirror_id);
    }
    let mut order = ids.clone();
    let count = ids.len();
    for step in 0..60 {
        let mover = (step * 5 + 2) % count;
        let anchor = (step * 2 + step / count + 1) % count;
        let kind = ["beforeId", "afterId", "first", "last"][step % 4];
        if anchor == mover && step % 4 < 2 {
            continue;
        }
        let placement = if step % 4 < 2 {
            json!({ kind: ids[anchor] })
        } else {
            json!({"position": kind})
        };
        let (status, value) = send(
            world,
            "PATCH",
            &owner,
            &format!("/v1/tickets/{}/mirrors/{}", ids[mover], mirrors[mover]),
            Some(json!({"placement": placement})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        order.retain(|id| *id != ids[mover]);
        let near = order.iter().position(|id| *id == ids[anchor]);
        let at = match step % 4 {
            0 => near.unwrap(),
            1 => near.unwrap() + 1,
            2 => 0,
            _ => order.len(),
        };
        order.insert(at, ids[mover].clone());
        let shown = board(world, &owner, &b).await;
        assert_eq!(
            mirror_ids(column(&shown, &column_id)),
            order,
            "step {step}: {mover} {placement}"
        );
    }
}

/// UI-1-S-15: the Mirror rank spread anew after one gap was split too often, and two people moving Mirror cards at once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mirror_cards_keep_their_order_through_a_rebalance_and_two_movers(pool: PgPool) {
    const COUNT: usize = 12;
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_flow) = new_project(world, ws, "Target").await;
    let column_id = initial(&b_flow);
    let (mut ids, mut mirrors) = (Vec::new(), Vec::new());
    for n in 0..COUNT {
        let id = ticket(world, &a, &format!("h{n}")).await;
        let (status, made) = mirror(world, &owner, &id, &b, &column_id).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        mirrors.push(made["id"].as_str().unwrap().to_owned());
        ids.push(id);
    }
    let drag = |mover: usize, anchor: usize, after: bool| {
        let url = format!("/v1/tickets/{}/mirrors/{}", ids[mover], mirrors[mover]);
        let key = if after { "afterId" } else { "beforeId" };
        let body = json!({"placement": { key: ids[anchor] }});
        let owner = owner.clone();
        async move {
            let (status, value) = send(world, "PATCH", &owner, &url, Some(body)).await;
            assert_eq!(status, StatusCode::OK, "{value}");
        }
    };
    let place = |order: &mut Vec<usize>, (mover, anchor, after): (usize, usize, bool)| {
        order.retain(|n| *n != mover);
        let at = order.iter().position(|n| *n == anchor).unwrap() + usize::from(after);
        order.insert(at, mover);
    };
    let expected = |order: &[usize]| order.iter().map(|n| ids[*n].clone()).collect::<Vec<_>>();
    let shown = || async { mirror_ids(column(&board(world, &owner, &b).await, &column_id)) };
    let version = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT version::int8 FROM penfii.ticket_mirrors WHERE ticket_id=$1::uuid",
        )
        .bind(&ids[5])
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };

    let mut order: Vec<usize> = (0..COUNT).collect();
    let before = version().await;
    // The gap after the ninth card (9216 to 10240) is split until it cannot be split any more.
    for step in 0..36 {
        let turn = (step % 2, 8, true);
        drag(turn.0, turn.1, turn.2).await;
        place(&mut order, turn);
        assert_eq!(shown().await, expected(&order), "halving {step}");
    }
    assert!(version().await > before, "the ranks were never spread out");

    for round in 0..4 {
        let turns = [
            (order[COUNT - 1], order[5], false),
            (order[0], order[4], true),
        ];
        tokio::join!(
            drag(turns[0].0, turns[0].1, turns[0].2),
            drag(turns[1].0, turns[1].1, turns[1].2),
        );
        let now = shown().await;
        order = [turns, [turns[1], turns[0]]]
            .into_iter()
            .map(|turns| {
                let mut after = order.clone();
                for turn in turns {
                    place(&mut after, turn);
                }
                after
            })
            .find(|after| expected(after) == now)
            .unwrap_or_else(|| panic!("round {round}: {now:?}"));
    }
}
