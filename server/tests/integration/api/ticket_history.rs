//! Reading one past revision as it was stored, and what a selective restore answers (PFI-349).

use super::estimates::{patch_as, set_unit};
use super::{World, get_as, grant, invite_member, make_ticket, new_project, post_as};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

/// A Task in a Project that estimates in points, edited once after it was made.
async fn edited(world: &World) -> (String, String) {
    let (project, _) = new_project(world, world.workspace_id, "History reads").await;
    let (status, body) = set_unit(world, &project, "POINTS").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, ticket) = make_ticket(
        world,
        &project,
        "p349-make",
        json!({"title": "First", "hierarchyKind": "TASK", "priority": "LOW", "dueOn": "2026-03-01",
               "descriptionMd": "**Kept**  \nto the byte\n", "estimate": {"value": "5"}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let id = ticket["id"].as_str().unwrap().to_owned();
    let (status, body) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}"),
        "p349-edit",
        json!({"expectedRevision": 1, "title": "Second", "priority": "HIGH", "dueOn": "2026-04-01",
               "descriptionMd": "Other text", "estimate": {"value": "8"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    (project, id)
}

async fn restore(world: &World, id: &str, key: &str, body: Value) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/restore"),
        key,
        body,
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_stored_fields_are_read_only_when_asked_for(pool: PgPool) {
    let world = &World::new(pool).await;
    let (_, id) = edited(world).await;
    let path = format!("/v1/tickets/{id}/revisions/1");

    let (status, plain) = get_as(world, &world.owner_cookie, &path).await;
    assert_eq!(status, StatusCode::OK, "{plain}");
    assert!(plain.get("snapshot").is_none(), "{plain}");
    let (status, mut asked) = get_as(
        world,
        &world.owner_cookie,
        &format!("{path}?include=snapshot"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{asked}");
    let snapshot = asked.as_object_mut().unwrap().remove("snapshot").unwrap();
    assert_eq!(asked, plain, "asking for the fields changes nothing else");
    assert_eq!(snapshot["title"], "First");
    assert_eq!(snapshot["descriptionMd"], "**Kept**  \nto the byte\n");
    assert_eq!(snapshot["priority"], "LOW");
    assert_eq!(snapshot["dueOn"], "2026-03-01");
    assert_eq!(
        snapshot["estimate"],
        json!({"value": "5", "unit": "POINTS"})
    );
    assert!(snapshot["status"]["name"].is_string(), "{snapshot}");
    assert!(snapshot["parent"].is_null(), "{snapshot}");
    assert_eq!(snapshot["labels"], json!([]));

    let (status, refused) = get_as(
        world,
        &world.owner_cookie,
        &format!("{path}?include=comments"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_restore_writes_the_chosen_fields_and_says_which_it_left(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, id) = edited(world).await;
    let (status, body) = set_unit(world, &project, "HOURS").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let asked = json!({"expectedRevision": 2, "sourceRevision": 1,
                       "fields": ["title", "description", "estimate"]});
    let (status, restored) = restore(world, &id, "p349-restore", asked.clone()).await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    let outcome = json!({"applied": ["title", "description"],
                         "skipped": [{"field": "estimate", "reason": "estimate_unit_changed"}]});
    assert_eq!(restored["restore"], outcome);
    assert_eq!(restored["title"], "First");
    assert_eq!(restored["descriptionMd"], "**Kept**  \nto the byte\n");
    assert_eq!(restored["priority"], "HIGH", "not chosen");
    assert_eq!(restored["dueOn"], "2026-04-01", "not chosen");
    assert_eq!(
        restored["estimate"],
        json!({"value": "8", "unit": "POINTS"})
    );

    let (status, again) = restore(world, &id, "p349-restore", asked.clone()).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["restore"], outcome, "the replay says the same");
    assert_eq!(again["revisionNo"], 3);

    // A receipt that an earlier release stored holds the Ticket alone.
    let stripped = sqlx::query(
        "UPDATE penfii.commands SET result_refs = result_refs #- '{body,restore}' WHERE idempotency_key = 'p349-restore'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(stripped.rows_affected(), 1);
    let (status, old) = restore(world, &id, "p349-restore", asked).await;
    assert_eq!(status, StatusCode::OK, "{old}");
    assert_eq!(old["revisionNo"], 3);
    assert!(old.get("restore").is_none(), "{old}");

    let (status, same) = restore(
        world,
        &id,
        "p349-same",
        json!({"expectedRevision": 3, "sourceRevision": 1, "fields": ["title"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{same}");
    assert_eq!(same["restore"], json!({"applied": [], "skipped": []}));
    assert_eq!(same["revisionNo"], 3);
}

/// The Ticket came from a Project the reader has no part in: what that Project named is told without its ids.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stored_revision_of_another_project_gives_names_without_ids(pool: PgPool) {
    let world = &World::new(pool).await;
    let (source, _) = new_project(world, world.workspace_id, "Left behind").await;
    let (target, _) = new_project(world, world.workspace_id, "Arrived in").await;
    let (status, label) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{source}/labels"),
        "p349-label",
        json!({"name": "urgent"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{label}");
    let (status, ticket) = make_ticket(
        world,
        &source,
        "p349-source",
        json!({"title": "Moving", "hierarchyKind": "TASK", "labelIds": [label["id"]]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let id = ticket["id"].as_str().unwrap();
    let path = format!("/v1/tickets/{id}/revisions/1?include=snapshot");
    let (_, before) = get_as(world, &world.owner_cookie, &path).await;
    let old_status = before["snapshot"]["status"]["id"].as_str().unwrap();
    let old_label = label["id"].as_str().unwrap();

    let (status, moved) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/move-to-project"),
        "p349-move",
        json!({"targetProjectId": target, "expectedRevision": 1, "assignee": "CLEAR",
               "labelMap": {old_label: null}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let (member, viewer) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &target, member, "VIEWER").await;

    let (status, read) = get_as(world, &viewer, &path).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    let snapshot = &read["snapshot"];
    assert_eq!(
        snapshot["status"]["name"],
        before["snapshot"]["status"]["name"]
    );
    assert_eq!(snapshot["labels"], json!([{"name": "urgent"}]));
    assert!(snapshot["status"].get("id").is_none(), "{snapshot}");
    let text = read.to_string();
    for hidden in [old_status, old_label, &source] {
        assert!(!text.contains(hidden), "{read}");
    }
    let (_, owner) = get_as(world, &world.owner_cookie, &path).await;
    assert_eq!(
        owner["snapshot"]["labels"][0]["id"], old_label,
        "who reads it is told it"
    );
}
