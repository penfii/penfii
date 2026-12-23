//! Two writes that arrive together (PFI-236). Each test fixes the order: it holds one row, starts the first request
//! until it waits, starts the second until it waits too, and lets the row go.

use super::docs::{api, make_doc, save_doc};
use super::inbox::member;
use super::{World, call, make_ticket, new_project, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use std::sync::Arc;
use tokio::task::JoinHandle;

type Answer = (StatusCode, Value);

/// Sends one request from its own task.
fn send(
    world: &Arc<World>,
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> JoinHandle<Answer> {
    let world = world.clone();
    tokio::spawn(async move {
        let key = uuid::Uuid::new_v4().to_string();
        let (status, value, _) = call(
            &world.app,
            method,
            &path,
            Some(&world.owner_cookie),
            Some(&key),
            body,
        )
        .await;
        (status, value)
    })
}

/// Waits until `count` statements of this test's database wait for a lock, or `latest` has answered without waiting
/// (the assertions that follow then say what went wrong).
async fn waiting(pool: &PgPool, count: i64, latest: &JoinHandle<Answer>) {
    while !latest.is_finished() {
        let now: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if now >= count {
            return;
        }
        tokio::task::yield_now().await;
    }
}

async fn hold(world: &World, sql: &str, id: &str) -> Transaction<'static, Postgres> {
    let mut tx = world.pool.begin().await.unwrap();
    sqlx::query(sql).bind(id).execute(&mut *tx).await.unwrap();
    tx
}

const HOLD_STATE: &str = "SELECT id FROM penfii.workflow_statuses WHERE id=$1::uuid FOR UPDATE";

/// Adds a State and returns its id and the Workflow version after it.
async fn add_state(world: &World, project: &str, name: &str, category: &str) -> (String, i64) {
    let workflow = read_workflow(world, project).await;
    let (status, added, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project}/workflow/states"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"expectedWorkflowVersion": workflow["version"], "name": name, "category": category, "position": 7})),
    )
    .await;
    assert!(status.is_success(), "{added}");
    let workflow = read_workflow(world, project).await;
    let id = workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == name)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (id, workflow["version"].as_i64().unwrap())
}

async fn read_workflow(world: &World, project: &str) -> Value {
    let (_, workflow, _) = call(
        &world.app,
        "GET",
        &format!("/v1/projects/{project}/workflow"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    workflow
}

async fn ticket(world: &World, project: &str, key: &str, body: Value) -> Value {
    let (status, value) = make_ticket(world, project, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value
}

fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}

async fn status_of(world: &World, ticket: &str) -> (String, String) {
    sqlx::query_as("SELECT status_id::text, project_id::text FROM penfii.tickets WHERE id=$1::uuid")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// An unused State turns into a DONE State while a Ticket is moved into it: the move is judged against the new
/// category, so the rules of completing a Ticket hold.
async fn category_change_then_move(pool: PgPool, rule: &str, code: &str) {
    let world = Arc::new(World::new(pool).await);
    let (project, _) = new_project(&world, world.workspace_id, "Race").await;
    let (review, version) = add_state(&world, &project, "Review", "IN_PROGRESS").await;
    let moved = ticket(&world, &project, "moved", json!({"title": "moved"})).await;
    let id = text(&moved["id"]);
    if rule == "subtask" {
        ticket(
            &world,
            &project,
            "child",
            json!({"title": "child", "parentId": id, "hierarchyKind": "SUBTASK"}),
        )
        .await;
    } else {
        let before = ticket(&world, &project, "before", json!({"title": "before"})).await;
        let (status, value) = send(
            &world,
            "POST",
            format!("/v1/tickets/{id}/dependencies"),
            Some(json!({"predecessorId": before["id"]})),
        )
        .await
        .unwrap();
        assert!(status.is_success(), "{value}");
    }
    let (_, current) = api(
        &world,
        "GET",
        &world.owner_cookie,
        &format!("/v1/tickets/{id}"),
        None,
    )
    .await;

    let holder = hold(&world, HOLD_STATE, &review).await;
    let edit = send(
        &world,
        "PATCH",
        format!("/v1/projects/{project}/workflow/states/{review}"),
        Some(json!({"expectedWorkflowVersion": version, "category": "DONE"})),
    );
    waiting(&world.pool, 1, &edit).await;
    let move_ = send(
        &world,
        "POST",
        format!("/v1/tickets/{id}/commands/change-status"),
        Some(json!({"expectedRevision": current["revisionNo"], "statusId": review})),
    );
    waiting(&world.pool, 2, &move_).await;
    holder.commit().await.unwrap();

    let (edit, move_) = (edit.await.unwrap(), move_.await.unwrap());
    assert!(edit.0.is_success(), "{}", edit.1);
    assert_eq!(
        (move_.0, move_.1["code"].as_str()),
        (StatusCode::CONFLICT, Some(code)),
        "{}",
        move_.1
    );
    assert_eq!(status_of(&world, &id).await.0, text(&moved["statusId"]));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_that_becomes_done_refuses_a_parent_with_open_subtasks(pool: PgPool) {
    category_change_then_move(pool, "subtask", "unfinished_subtasks").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_that_becomes_done_refuses_a_ticket_with_an_open_predecessor(pool: PgPool) {
    category_change_then_move(pool, "dependency", "dependency_blocked").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_that_becomes_done_refuses_an_open_ticket_from_another_project(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let (source, _) = new_project(&world, world.workspace_id, "Source").await;
    let (target, _) = new_project(&world, world.workspace_id, "Target").await;
    let (later, version) = add_state(&world, &target, "Later", "NOT_STARTED").await;
    let open = ticket(&world, &source, "open", json!({"title": "open"})).await;
    let id = text(&open["id"]);
    let from = text(&open["statusId"]);

    let holder = hold(&world, HOLD_STATE, &later).await;
    let edit = send(
        &world,
        "PATCH",
        format!("/v1/projects/{target}/workflow/states/{later}"),
        Some(json!({"expectedWorkflowVersion": version, "category": "DONE"})),
    );
    waiting(&world.pool, 1, &edit).await;
    let move_ = send(
        &world,
        "POST",
        format!("/v1/tickets/{id}/commands/move-to-project"),
        Some(
            json!({"targetProjectId": target, "expectedRevision": open["revisionNo"], "statusMap": {from.as_str(): later}}),
        ),
    );
    waiting(&world.pool, 2, &move_).await;
    holder.commit().await.unwrap();

    let (edit, move_) = (edit.await.unwrap(), move_.await.unwrap());
    assert!(edit.0.is_success(), "{}", edit.1);
    assert_eq!(move_.0, StatusCode::BAD_REQUEST, "{}", move_.1);
    assert_eq!(status_of(&world, &id).await, (from, source));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_deleted_first_refuses_the_move_into_it(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let (project, _) = new_project(&world, world.workspace_id, "Delete").await;
    let (review, version) = add_state(&world, &project, "Review", "IN_PROGRESS").await;
    let moved = ticket(&world, &project, "moved", json!({"title": "moved"})).await;
    let id = text(&moved["id"]);

    let holder = hold(&world, HOLD_STATE, &review).await;
    let delete = send(
        &world,
        "DELETE",
        format!(
            "/v1/projects/{project}/workflow/states/{review}?expectedWorkflowVersion={version}"
        ),
        None,
    );
    waiting(&world.pool, 1, &delete).await;
    let move_ = send(
        &world,
        "POST",
        format!("/v1/tickets/{id}/commands/change-status"),
        Some(json!({"expectedRevision": moved["revisionNo"], "statusId": review})),
    );
    waiting(&world.pool, 2, &move_).await;
    holder.commit().await.unwrap();

    let (delete, move_) = (delete.await.unwrap(), move_.await.unwrap());
    assert!(delete.0.is_success(), "{}", delete.1);
    assert_eq!(move_.0, StatusCode::BAD_REQUEST, "{}", move_.1);
    assert_eq!(status_of(&world, &id).await.0, text(&moved["statusId"]));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_moved_first_keeps_the_state_from_being_deleted(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let (project, _) = new_project(&world, world.workspace_id, "Delete").await;
    let (review, version) = add_state(&world, &project, "Review", "IN_PROGRESS").await;
    let moved = ticket(&world, &project, "moved", json!({"title": "moved"})).await;
    let id = text(&moved["id"]);

    let holder = hold(
        &world,
        "SELECT id FROM penfii.tickets WHERE id=$1::uuid FOR UPDATE",
        &id,
    )
    .await;
    let move_ = send(
        &world,
        "POST",
        format!("/v1/tickets/{id}/commands/change-status"),
        Some(json!({"expectedRevision": moved["revisionNo"], "statusId": review})),
    );
    waiting(&world.pool, 1, &move_).await;
    let delete = send(
        &world,
        "DELETE",
        format!(
            "/v1/projects/{project}/workflow/states/{review}?expectedWorkflowVersion={version}"
        ),
        None,
    );
    waiting(&world.pool, 2, &delete).await;
    holder.commit().await.unwrap();

    let (move_, delete) = (move_.await.unwrap(), delete.await.unwrap());
    assert!(move_.0.is_success(), "{}", move_.1);
    assert_eq!(
        (delete.0, delete.1["code"].as_str()),
        (StatusCode::CONFLICT, Some("state_in_use")),
        "{}",
        delete.1
    );
    assert_eq!(status_of(&world, &id).await.0, review);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_deleted_first_refuses_a_mirror_card_in_it(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let (home, _) = new_project(&world, world.workspace_id, "Home").await;
    let (other, _) = new_project(&world, world.workspace_id, "Other").await;
    let (review, version) = add_state(&world, &other, "Review", "IN_PROGRESS").await;
    let id = text(&ticket(&world, &home, "shown", json!({"title": "shown"})).await["id"]);

    let holder = hold(&world, HOLD_STATE, &review).await;
    let delete = send(
        &world,
        "DELETE",
        format!("/v1/projects/{other}/workflow/states/{review}?expectedWorkflowVersion={version}"),
        None,
    );
    waiting(&world.pool, 1, &delete).await;
    let add = send(
        &world,
        "POST",
        format!("/v1/tickets/{id}/mirrors"),
        Some(json!({"projectId": other, "statusId": review})),
    );
    waiting(&world.pool, 2, &add).await;
    holder.commit().await.unwrap();

    let (delete, add) = (delete.await.unwrap(), add.await.unwrap());
    assert!(delete.0.is_success(), "{}", delete.1);
    assert_eq!(add.0, StatusCode::BAD_REQUEST, "{}", add.1);
    let cards: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id=$1::uuid")
            .bind(&id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(cards, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_moves_to_one_place_on_the_board_both_succeed_with_their_own_ranks(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let (project, _) = new_project(&world, world.workspace_id, "Board").await;
    let mut ids = Vec::new();
    for key in ["one", "two", "three", "four"] {
        ids.push(text(
            &ticket(&world, &project, key, json!({"title": key})).await["id"],
        ));
    }
    let mv = |id: &str| {
        send(
            &world,
            "POST",
            format!("/v1/tickets/{id}/commands/move"),
            Some(json!({"beforeId": ids[0]})),
        )
    };

    let holder = hold(
        &world,
        "SELECT id FROM penfii.projects WHERE id=$1::uuid FOR NO KEY UPDATE",
        &project,
    )
    .await;
    let first = mv(&ids[2]);
    waiting(&world.pool, 1, &first).await;
    let second = mv(&ids[3]);
    waiting(&world.pool, 2, &second).await;
    holder.commit().await.unwrap();

    for answer in [first.await.unwrap(), second.await.unwrap()] {
        assert_eq!(answer.0, StatusCode::OK, "{}", answer.1);
    }
    let order: Vec<String> = sqlx::query_scalar("SELECT ticket_id::text FROM penfii.project_ticket_order WHERE project_id=$1::uuid ORDER BY sort_key")
        .bind(&project)
        .fetch_all(&world.pool)
        .await
        .unwrap();
    let ranks: i64 = sqlx::query_scalar("SELECT count(DISTINCT sort_key) FROM penfii.project_ticket_order WHERE project_id=$1::uuid")
        .bind(&project)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(ranks, 4, "no two Tickets share a rank");
    // Each went before the first Ticket as the board was when its turn came.
    assert_eq!(
        order,
        [
            ids[2].clone(),
            ids[3].clone(),
            ids[0].clone(),
            ids[1].clone()
        ]
    );
}

const HOLD_PAGE: &str = "SELECT id FROM penfii.doc_pages WHERE id=$1::uuid FOR UPDATE";

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_save_that_waits_behind_the_removal_of_its_author_is_refused(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let ws = workspace(&world, "doc-race").await;
    let (editor, editor_cookie) = member(&world, ws, "writer").await;
    let owner = world.owner_cookie.clone();
    let page = make_doc(
        &world,
        &owner,
        ws,
        "Page",
        json!({"visibility": "RESTRICTED"}),
    )
    .await;
    let id = text(&page["id"]);
    let people = format!("/v1/docs/{id}/participants");
    let (status, value) = api(&world, "PUT", &owner, &people, Some(json!({"participants": [
        {"userId": world.owner_id, "role": "MANAGER"}, {"userId": editor, "role": "EDITOR"}], "expectedParticipants": [{"userId": world.owner_id, "role": "MANAGER"}]})))
    .await;
    assert!(status.is_success(), "{value}");
    let content = || async {
        sqlx::query_as::<_, (String, i64)>(
            "SELECT content_md, revision_no FROM penfii.doc_pages WHERE id=$1::uuid",
        )
        .bind(&id)
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };
    let before = content().await;

    let holder = hold(&world, HOLD_PAGE, &id).await;
    let removal = send(
        &world,
        "PUT",
        people.clone(),
        Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    );
    waiting(&world.pool, 1, &removal).await;
    let save = {
        let (world, id, cookie, revision) =
            (world.clone(), id.clone(), editor_cookie.clone(), before.1);
        tokio::spawn(
            async move { save_doc(&world, &cookie, &id, revision, "Page", "too late").await },
        )
    };
    waiting(&world.pool, 2, &save).await;
    holder.commit().await.unwrap();

    let (removal, save) = (removal.await.unwrap(), save.await.unwrap());
    assert!(removal.0.is_success(), "{}", removal.1);
    assert_eq!(save.0, StatusCode::NOT_FOUND, "{}", save.1);
    assert_eq!(content().await, before);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_save_that_waits_behind_a_move_keeps_the_new_place(pool: PgPool) {
    let world = Arc::new(World::new(pool).await);
    let ws = workspace(&world, "doc-race").await;
    let owner = world.owner_cookie.clone();
    let parent = text(&make_doc(&world, &owner, ws, "Parent", json!({})).await["id"]);
    let page = make_doc(&world, &owner, ws, "Page", json!({})).await;
    let id = text(&page["id"]);
    let revision = page["revisionNo"].as_i64().unwrap();

    let holder = hold(&world, HOLD_PAGE, &id).await;
    let move_ = send(
        &world,
        "POST",
        format!("/v1/docs/{id}/move"),
        Some(json!({"parentId": parent})),
    );
    waiting(&world.pool, 1, &move_).await;
    let save = {
        let (world, id, owner) = (world.clone(), id.clone(), owner.clone());
        tokio::spawn(async move { save_doc(&world, &owner, &id, revision, "Page", "saved").await })
    };
    waiting(&world.pool, 2, &save).await;
    holder.commit().await.unwrap();

    let (move_, save) = (move_.await.unwrap(), save.await.unwrap());
    assert!(move_.0.is_success(), "{}", move_.1);
    assert!(save.0.is_success(), "{}", save.1);
    let (place, body): (Option<String>, String) = sqlx::query_as(
        "SELECT parent_id::text, content_md FROM penfii.doc_pages WHERE id=$1::uuid",
    )
    .bind(&id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(place, Some(parent));
    assert!(body.contains("saved"), "{body}");
}
