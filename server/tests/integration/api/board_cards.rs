//! `GET /projects/{id}/board/cards` (PFI-221): the cards of some Tickets, as the Board itself lists them.

use super::tickets::state_id;
use super::{World, call, grant, make_ticket, new_project, user_id_of, viewer_cookie};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn get(world: &World, cookie: &str, path: &str) -> (StatusCode, Value) {
    let (status, value, _) = call(&world.app, "GET", path, Some(cookie), None, None).await;
    (status, value)
}

async fn owner_post(world: &World, path: &str, body: Value) -> Value {
    let (status, value, _) = call(
        &world.app,
        "POST",
        path,
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(body),
    )
    .await;
    assert!(status.is_success(), "{path}: {status} {value}");
    value
}

async fn ticket(world: &World, project: &str, body: Value) -> Value {
    let (status, value) = make_ticket(world, project, &Uuid::new_v4().to_string(), body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value
}

fn id(ticket: &Value) -> &str {
    ticket["id"].as_str().unwrap()
}

/// What the Board says about each of `ids`: the card and the one above it in its column.
fn on_board(board: &Value, wanted: &str) -> (Value, Value) {
    for column in board["columns"].as_array().unwrap() {
        let tickets = column["tickets"].as_array().unwrap();
        if let Some(at) = tickets.iter().position(|t| t["id"] == wanted) {
            let above = at
                .checked_sub(1)
                .map_or(Value::Null, |i| tickets[i]["id"].clone());
            return (tickets[at].clone(), above);
        }
    }
    (Value::Null, Value::Null)
}

/// Asks for the cards of `ids` and holds every answer against the whole Board read by the same person. The ids named.
async fn cards_match_the_board(
    world: &World,
    cookie: &str,
    project: &str,
    ids: &[&str],
) -> Vec<String> {
    let (status, answer) = get(
        world,
        cookie,
        &format!("/v1/projects/{project}/board/cards?ids={}", ids.join(",")),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, board) = get(world, cookie, &format!("/v1/projects/{project}/board")).await;
    assert_eq!(status, StatusCode::OK, "{board}");
    assert_eq!(answer["workflowVersion"], board["workflowVersion"]);
    let cards = answer["cards"].as_array().unwrap();
    for card in cards {
        let (held, above) = on_board(&board, id(card));
        assert_eq!(card["ticket"], held, "card of {}", card["id"]);
        assert_eq!(card["afterId"], above, "place of {}", card["id"]);
    }
    let named: Vec<String> = cards.iter().map(|c| id(c).to_owned()).collect();
    for asked in ids {
        assert!(named.iter().any(|n| n == asked), "{asked} is answered");
    }
    named
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_cards_are_the_boards_own(pool: PgPool) {
    let world = World::new(pool).await;
    let (project, workflow) = new_project(&world, world.workspace_id, "Cards").await;
    let secret = owner_post(
        &world,
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        json!({"name": "cards-secret", "visibility": "PRIVATE", "projectId": project}),
    )
    .await;
    let secret = id(&secret);
    let email = format!("cards-{}@penfii.test", Uuid::new_v4());
    let viewer = viewer_cookie(&world, world.workspace_id, &email).await;
    grant(&world, &project, user_id_of(&world, &email).await, "VIEWER").await;

    let first = ticket(
        &world,
        &project,
        json!({"title": "first", "hierarchyKind": "TASK"}),
    )
    .await;
    let hidden = ticket(
        &world,
        &project,
        json!({"title": "hidden", "hierarchyKind": "TASK", "channelId": secret}),
    )
    .await;
    let parent = ticket(
        &world,
        &project,
        json!({"title": "parent", "hierarchyKind": "TASK"}),
    )
    .await;
    let child = ticket(
        &world,
        &project,
        json!({"title": "child", "hierarchyKind": "SUBTASK", "parentId": id(&parent)}),
    )
    .await;
    let blocker = ticket(
        &world,
        &project,
        json!({"title": "blocker", "hierarchyKind": "TASK"}),
    )
    .await;
    owner_post(
        &world,
        &format!("/v1/tickets/{}/dependencies", id(&first)),
        json!({"predecessorId": id(&blocker)}),
    )
    .await;
    let done = state_id(&workflow, "DONE");
    owner_post(
        &world,
        &format!("/v1/tickets/{}/commands/change-status", id(&child)),
        json!({"statusId": done, "expectedRevision": child["revisionNo"]}),
    )
    .await;

    // A child brings its parent's count, a blocker the Ticket it blocks, and a parent its children.
    let named = cards_match_the_board(&world, &world.owner_cookie, &project, &[id(&child)]).await;
    assert!(named.iter().any(|n| n == id(&parent)));
    assert_eq!(named.len(), 2);
    let named = cards_match_the_board(&world, &world.owner_cookie, &project, &[id(&blocker)]).await;
    assert!(named.iter().any(|n| n == id(&first)));
    let named = cards_match_the_board(&world, &world.owner_cookie, &project, &[id(&parent)]).await;
    assert!(named.iter().any(|n| n == id(&child)));

    // A Ticket the person cannot see has no card for them, and the places are counted without it.
    cards_match_the_board(
        &world,
        &viewer,
        &project,
        &[id(&hidden), id(&parent), id(&first)],
    )
    .await;
    let (_, answer) = get(
        &world,
        &viewer,
        &format!("/v1/projects/{project}/board/cards?ids={}", id(&hidden)),
    )
    .await;
    assert_eq!(
        answer["cards"],
        json!([{"id": id(&hidden), "ticket": null, "afterId": null}])
    );
    cards_match_the_board(
        &world,
        &world.owner_cookie,
        &project,
        &[id(&hidden), id(&parent)],
    )
    .await;

    // Archived, a Ticket is off the Board and its parent counts one less.
    owner_post(
        &world,
        &format!("/v1/tickets/{}/commands/archive", id(&child)),
        json!({}),
    )
    .await;
    cards_match_the_board(
        &world,
        &world.owner_cookie,
        &project,
        &[id(&child), id(&parent)],
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_cards_are_refused_like_the_board(pool: PgPool) {
    let world = World::new(pool).await;
    let (project, _) = new_project(&world, world.workspace_id, "Cards refused").await;
    let one = ticket(
        &world,
        &project,
        json!({"title": "one", "hierarchyKind": "TASK"}),
    )
    .await;
    let email = format!("outside-{}@penfii.test", Uuid::new_v4());
    let outsider = viewer_cookie(&world, world.workspace_id, &email).await;
    let path = format!("/v1/projects/{project}/board/cards?ids={}", id(&one));
    let (status, _) = get(&world, &outsider, &path).await;
    let (board_status, _) = get(&world, &outsider, &format!("/v1/projects/{project}/board")).await;
    assert_eq!(status, board_status);
    let too_many: Vec<String> = (0..51).map(|_| Uuid::new_v4().to_string()).collect();
    for bad in ["".to_owned(), "nope".to_owned(), too_many.join(",")] {
        let (status, body) = get(
            &world,
            &world.owner_cookie,
            &format!("/v1/projects/{project}/board/cards?ids={bad}"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
}
