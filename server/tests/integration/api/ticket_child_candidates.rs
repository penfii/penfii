//! Adding existing Tickets as children (PFI-168): the candidate list the picker and the MCP tool share.

use super::{World, call, get_as, grant, make_ticket, new_project, user_id_of, viewer_cookie};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

async fn ticket(world: &World, project: &str, key: &str, body: Value) -> Value {
    let (status, created) = make_ticket(world, project, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    created
}

async fn candidates(
    world: &World,
    cookie: &str,
    parent: &Value,
    query: &str,
) -> (StatusCode, Value) {
    get_as(
        world,
        cookie,
        &format!(
            "/v1/tickets/{}/child-candidates{query}",
            parent["id"].as_str().unwrap()
        ),
    )
    .await
}

fn keys(found: &Value) -> Vec<String> {
    found["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["key"].as_str().unwrap().to_owned())
        .collect()
}

async fn command(world: &World, ticket: &Value, command: &str, key: &str) {
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!(
            "/v1/tickets/{}/commands/{command}",
            ticket["id"].as_str().unwrap()
        ),
        Some(&world.owner_cookie),
        Some(key),
        Some(json!({})),
    )
    .await;
    assert!(status.is_success(), "{command}: {status} {body}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_epic_offers_the_tasks_of_its_project_that_are_not_its_own(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Epics").await;
    let (other, _) = new_project(world, world.workspace_id, "Elsewhere").await;
    let epic = ticket(
        world,
        &project,
        "e-1",
        json!({"title": "The epic", "hierarchyKind": "EPIC"}),
    )
    .await;
    let other_epic = ticket(
        world,
        &project,
        "e-2",
        json!({"title": "Another epic", "hierarchyKind": "EPIC"}),
    )
    .await;
    let own = ticket(
        world,
        &project,
        "e-3",
        json!({"title": "Already inside", "hierarchyKind": "TASK", "parentId": epic["id"]}),
    )
    .await;
    let loose = ticket(world, &project, "e-4", json!({"title": "Loose task"})).await;
    let moved = ticket(world, &project, "e-5", json!({"title": "Belongs elsewhere", "hierarchyKind": "TASK", "parentId": other_epic["id"]})).await;
    let archived = ticket(world, &project, "e-6", json!({"title": "Archived task"})).await;
    let trashed = ticket(world, &project, "e-7", json!({"title": "Trashed task"})).await;
    let foreign = ticket(world, &other, "e-8", json!({"title": "Other project task"})).await;
    let subtask = ticket(
        world,
        &project,
        "e-9",
        json!({"title": "A subtask", "hierarchyKind": "SUBTASK", "parentId": loose["id"]}),
    )
    .await;
    command(world, &archived, "archive", "e-arch").await;
    command(world, &trashed, "trash", "e-trash").await;
    let _ = (&foreign, &subtask, &own);

    let (status, found) = candidates(world, &world.owner_cookie, &epic, "").await;
    assert_eq!(status, StatusCode::OK, "{found}");
    // Most recently updated first; only live Tasks of this Project that are not already children.
    assert_eq!(
        keys(&found),
        vec![
            moved["key"].as_str().unwrap().to_owned(),
            loose["key"].as_str().unwrap().to_owned()
        ]
    );
    assert_eq!(found["hasMore"], false);
    let moved_row = &found["items"][0];
    assert_eq!(moved_row["hierarchyKind"], "TASK");
    assert_eq!(moved_row["currentParent"]["key"], other_epic["key"]);
    assert_eq!(moved_row["currentParent"]["title"], "Another epic");
    assert!(
        moved_row.get("sprintChange").is_none(),
        "a Task keeps its own Sprint: {moved_row}"
    );
    assert!(found["items"][1].get("currentParent").is_none());
    assert_eq!(found["items"][1]["statusCategory"], "NOT_STARTED");

    // By key (whole or part) and by title text, any case.
    let key = loose["key"].as_str().unwrap();
    let (_, by_key) = candidates(
        world,
        &world.owner_cookie,
        &epic,
        &format!("?q={}", key.to_lowercase()),
    )
    .await;
    assert_eq!(keys(&by_key), vec![key.to_owned()]);
    let (_, by_title) = candidates(world, &world.owner_cookie, &epic, "?q=ELSEWHERE").await;
    assert_eq!(
        keys(&by_title),
        vec![moved["key"].as_str().unwrap().to_owned()]
    );
    let (_, none) = candidates(world, &world.owner_cookie, &epic, "?q=nothing%20like%20it").await;
    assert_eq!(
        (keys(&none), none["hasMore"].clone()),
        (vec![], json!(false))
    );
    // LIKE characters in the query are plain characters.
    let (_, percent) = candidates(world, &world.owner_cookie, &epic, "?q=%25").await;
    assert_eq!(keys(&percent), Vec::<String>::new());

    // The limit counts and says when there is more.
    let (_, one) = candidates(world, &world.owner_cookie, &epic, "?limit=1").await;
    assert_eq!(
        (
            one["items"].as_array().unwrap().len(),
            one["hasMore"].clone()
        ),
        (1, json!(true))
    );
    for bad in ["?limit=0", "?limit=21", &format!("?q={}", "x".repeat(101))] {
        let (status, _) = candidates(world, &world.owner_cookie, &epic, bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = candidates(world, &world.owner_cookie, &epic, "?unknown=1").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // A Ticket that cannot take children and one that is gone.
    let (status, refused) = candidates(world, &world.owner_cookie, &subtask, "").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    let (status, _) = candidates(world, &world.owner_cookie, &archived, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = candidates(world, &world.owner_cookie, &trashed, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Adding one is the ordinary parent change, and it leaves the list.
    let (status, patched, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{}", moved["id"].as_str().unwrap()),
        Some(&world.owner_cookie),
        Some("e-move"),
        Some(json!({"expectedRevision": moved["revisionNo"], "parentId": epic["id"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    let (_, after) = candidates(world, &world.owner_cookie, &epic, "").await;
    assert_eq!(keys(&after), vec![key.to_owned()]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_task_offers_the_subtasks_of_its_channel_and_says_when_the_sprint_changes(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Tasks").await;
    let channel_id = |name: &'static str| {
        let project = project.clone();
        async move {
            let (status, channel, _) = call(
                &world.app,
                "POST",
                &format!("/v1/workspaces/{}/channels", world.workspace_id),
                Some(&world.owner_cookie),
                None,
                Some(json!({"name": name, "visibility": "PUBLIC", "projectId": project})),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{channel}");
            channel["id"].clone()
        }
    };
    let general = channel_id("general work").await;
    let other_channel = channel_id("other work").await;
    let task = ticket(
        world,
        &project,
        "t-1",
        json!({"title": "Parent task", "channelId": general}),
    )
    .await;
    let rival = ticket(
        world,
        &project,
        "t-2",
        json!({"title": "Rival task", "channelId": general}),
    )
    .await;
    let same = ticket(world, &project, "t-3", json!({"title": "Same channel subtask", "hierarchyKind": "SUBTASK", "parentId": rival["id"], "channelId": general})).await;
    let orphan_channel = ticket(world, &project, "t-4", json!({"title": "Other channel subtask", "hierarchyKind": "SUBTASK", "parentId": ticket(world, &project, "t-4p", json!({"title": "Other parent", "channelId": other_channel})).await["id"], "channelId": other_channel})).await;
    let plain_task = ticket(
        world,
        &project,
        "t-5",
        json!({"title": "A task, not a subtask", "channelId": general}),
    )
    .await;
    let _ = (&orphan_channel, &plain_task);

    let (status, found) = candidates(world, &world.owner_cookie, &task, "").await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(keys(&found), vec![same["key"].as_str().unwrap().to_owned()]);
    assert_eq!(found["items"][0]["hierarchyKind"], "SUBTASK");
    assert_eq!(found["items"][0]["currentParent"]["key"], rival["key"]);
    assert!(
        found["items"][0].get("sprintChange").is_none(),
        "neither Task is in a Sprint"
    );

    // Put the new parent into a Sprint: the Subtask would change Sprint with it.
    let (status, sprint, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project}/sprints"),
        Some(&world.owner_cookie),
        Some("t-sprint"),
        Some(json!({"name": "Sprint 7", "startsOn": "2026-12-14", "endsOn": "2026-12-27"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sprint}");
    let (status, assigned, _) = call(
        &world.app,
        "POST",
        &format!(
            "/v1/tickets/{}/commands/assign-sprint",
            task["id"].as_str().unwrap()
        ),
        Some(&world.owner_cookie),
        Some("t-assign"),
        Some(json!({"sprintId": sprint["id"]})),
    )
    .await;
    assert!(status.is_success(), "{status} {assigned}");
    let (_, found) = candidates(world, &world.owner_cookie, &task, "").await;
    assert_eq!(
        found["items"][0]["sprintChange"],
        json!({"from": null, "to": "Sprint 7"}),
        "{found}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_someone_who_may_edit_the_parent_gets_candidates_and_hidden_tickets_stay_hidden(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Hidden").await;
    let epic = ticket(
        world,
        &project,
        "h-1",
        json!({"title": "Epic", "hierarchyKind": "EPIC"}),
    )
    .await;
    ticket(world, &project, "h-2", json!({"title": "Visible task"})).await;
    let (status, channel, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "secret work", "visibility": "PRIVATE", "projectId": project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{channel}");
    let secret = ticket(
        world,
        &project,
        "h-3",
        json!({"title": "Secret task", "channelId": channel["id"]}),
    )
    .await;
    let editor = viewer_cookie(world, world.workspace_id, "cc-editor@penfii.test").await;
    grant(
        world,
        &project,
        user_id_of(world, "cc-editor@penfii.test").await,
        "EDITOR",
    )
    .await;
    let viewer = viewer_cookie(world, world.workspace_id, "cc-viewer@penfii.test").await;
    grant(
        world,
        &project,
        user_id_of(world, "cc-viewer@penfii.test").await,
        "VIEWER",
    )
    .await;
    let stranger = viewer_cookie(world, world.workspace_id, "cc-stranger@penfii.test").await;

    let (status, mine) = candidates(world, &editor, &epic, "").await;
    assert_eq!(status, StatusCode::OK, "{mine}");
    let seen = mine.to_string();
    assert_eq!(keys(&mine).len(), 1, "{seen}");
    assert!(!seen.contains(secret["key"].as_str().unwrap()), "{seen}");
    assert!(!seen.contains("Secret"), "{seen}");
    // The owner reads the same Project and is offered all of them.
    let (_, all) = candidates(world, &world.owner_cookie, &epic, "").await;
    assert_eq!(keys(&all).len(), 2, "{all}");

    let (status, _) = candidates(world, &viewer, &epic, "").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = candidates(world, &stranger, &epic, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A Ticket the person cannot open is not found, not forbidden.
    let (status, _) = candidates(world, &editor, &secret, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
