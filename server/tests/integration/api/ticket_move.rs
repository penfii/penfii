//! Moving a Ticket to another Project (6th round, PFI-057).

use super::{World, call, get_as, make_ticket, new_project, post_as, workspace};
use axum::http::StatusCode;
use penfii_core::platform::ChangeNotice;
use penfii_core::work::{MoveInput, move_to_project};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn made(world: &World, project: &str, body: Value) -> Value {
    let (status, value) = make_ticket(world, project, &Uuid::new_v4().to_string(), body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value
}

async fn mv(world: &World, id: &str, body: Value) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/move-to-project"),
        &Uuid::new_v4().to_string(),
        body,
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_keeps_the_ticket_and_the_old_key_still_finds_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(
        world,
        &a,
        json!({"title": "Walker", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let old_key = source["key"].as_str().unwrap().to_owned();

    let (status, plan) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": source["revisionNo"], "dryRun": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    assert_eq!(plan["dryRun"], true);
    let (_, unchanged) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(unchanged["projectId"], a, "a preview writes nothing");

    let (status, done) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": source["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let moved = &done["ticket"];
    assert_eq!(moved["id"], source["id"]);
    assert_eq!(moved["projectId"], b);
    assert_ne!(moved["key"].as_str().unwrap(), old_key);
    assert_eq!(
        moved["revisionNo"],
        json!(source["revisionNo"].as_i64().unwrap() + 1)
    );

    let (status, found) = get_as(
        world,
        &world.owner_cookie,
        &format!(
            "/v1/workspaces/{ws}/tickets/by-key/{}",
            old_key.to_lowercase()
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["ticket"]["id"], source["id"]);
    assert_eq!(found["matchedBy"], "PREVIOUS");

    let (status, again) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": moved["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{again}");
    assert_eq!(again["code"], "same_project");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_hierarchy_needs_an_explicit_choice_and_detach_leaves_children(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let epic = made(world, &a, json!({"title": "Epic", "hierarchyKind": "EPIC"})).await;
    let task = made(
        world,
        &a,
        json!({"title": "Task", "hierarchyKind": "TASK", "parentId": epic["id"]}),
    )
    .await;
    let epic_id = epic["id"].as_str().unwrap();

    let (status, refused) = mv(
        world,
        epic_id,
        json!({"targetProjectId": b, "expectedRevision": epic["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "hierarchy_split_requires_confirmation");

    let (status, done) = mv(
        world,
        epic_id,
        json!({"targetProjectId": b, "expectedRevision": epic["revisionNo"], "hierarchyMode": "DETACH"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let (_, child) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{}", task["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(child["projectId"], a);
    assert!(child["parentId"].is_null());

    let parent = made(
        world,
        &a,
        json!({"title": "Parent", "hierarchyKind": "EPIC"}),
    )
    .await;
    let kid = made(
        world,
        &a,
        json!({"title": "Kid", "hierarchyKind": "TASK", "parentId": parent["id"]}),
    )
    .await;
    let (status, done) = mv(
        world,
        parent["id"].as_str().unwrap(),
        json!({"targetProjectId": b, "expectedRevision": parent["revisionNo"], "hierarchyMode": "SUBTREE"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["tickets"].as_array().unwrap().len(), 2);
    let (_, kid_now) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{}", kid["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(kid_now["projectId"], b);
    assert_eq!(kid_now["parentId"], parent["id"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_unmatched_type_or_a_stale_revision_changes_nothing(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(world, &a, json!({"title": "T", "hierarchyKind": "TASK"})).await;
    let id = source["id"].as_str().unwrap();
    let (status, stale) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": 99}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");
    let (_, now) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(now["projectId"], a);
    assert_eq!(now["revisionNo"], source["revisionNo"]);
}

async fn sql(world: &World, query: &str, id: &str) {
    sqlx::query(query)
        .bind(Uuid::parse_str(id).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn dropped_sprint_and_milestone_links_need_an_acknowledgement(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(
        world,
        &a,
        json!({"title": "Linked", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let (s, sprint) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{a}/sprints"),
        "mv-sp",
        json!({"name":"S1","startsOn":"2026-11-02","endsOn":"2026-11-13"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{sprint}");
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/assign-sprint"),
        "mv-as",
        json!({"sprintId": sprint["id"]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, milestone) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{a}/milestones"),
        "mv-ms",
        json!({"name":"Beta"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{milestone}");
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/set-milestones"),
        "mv-sm",
        json!({"milestoneIds":[milestone["id"]]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, current) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    let body = json!({"targetProjectId": b, "expectedRevision": current["revisionNo"]});

    let (status, plan) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": current["revisionNo"], "dryRun": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let kinds: Vec<&str> = plan["loss"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["sprint", "milestone"], "{plan}");

    let (status, refused) = mv(world, id, body.clone()).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "confirmation_required");
    let (_, still) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(still["projectId"], a, "a refused move changes nothing");

    let mut acknowledged = body;
    acknowledged["acknowledgeLoss"] = json!(true);
    let (status, done) = mv(world, id, acknowledged).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let reason: String =
        sqlx::query_scalar("SELECT end_reason FROM penfii.sprint_assignments WHERE ticket_id=$1")
            .bind(Uuid::parse_str(id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(reason, "MOVED");
    let links: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_milestones WHERE ticket_id=$1")
            .bind(Uuid::parse_str(id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(links, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn states_and_estimates_are_explicit_choices_that_keep_openness(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_workflow) = new_project(world, ws, "Target").await;
    sql(
        world,
        "UPDATE penfii.projects SET estimate_unit='POINTS' WHERE id=$1",
        &a,
    )
    .await;
    sql(
        world,
        "UPDATE penfii.workflow_statuses SET name = name || ' (b)' WHERE project_id=$1",
        &b,
    )
    .await;
    let source = made(
        world,
        &a,
        json!({"title": "Sized", "hierarchyKind": "TASK", "estimate": {"value": "5", "unit": "POINTS"}}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let rev = source["revisionNo"].clone();

    let (status, plan) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": rev, "dryRun": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let kinds: Vec<&str> = plan["needs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["status", "estimate"], "{plan}");
    let (status, refused) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": rev}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "mapping_required");

    // A closed state for an open ticket is refused: openness is kept.
    let states = b_workflow["states"].as_array().unwrap();
    let closed = states.iter().find(|s| s["category"] == "DONE").unwrap()["id"].clone();
    let open = states.iter().find(|s| s["isInitial"] == true).unwrap()["id"].clone();
    let (status, bad) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": rev, "estimate": "CLEAR", "statusMap": {source["statusId"].as_str().unwrap(): closed}}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");

    let (status, done) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": rev, "estimate": "CLEAR", "statusMap": {source["statusId"].as_str().unwrap(): open}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["ticket"]["statusId"], open);
    assert!(done["ticket"]["estimate"].is_null());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_needs_edit_rights_in_both_projects(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let (user, cookie) = super::invite_member(world, ws, "MEMBER").await;
    let source = made(
        world,
        &a,
        json!({"title": "Guarded", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let body = json!({"targetProjectId": b, "expectedRevision": source["revisionNo"]});
    let go = |body: Value| {
        let cookie = cookie.clone();
        async move {
            post_as(
                world,
                &cookie,
                &format!("/v1/tickets/{id}/commands/move-to-project"),
                &Uuid::new_v4().to_string(),
                body,
            )
            .await
        }
    };
    super::grant(world, &a, user, "EDITOR").await;
    assert_eq!(
        go(body.clone()).await.0,
        StatusCode::NOT_FOUND,
        "no part in the target"
    );
    super::grant(world, &b, user, "VIEWER").await;
    assert_eq!(
        go(body.clone()).await.0,
        StatusCode::FORBIDDEN,
        "viewer in the target"
    );
    super::grant(world, &b, user, "EDITOR").await;
    super::grant(world, &a, user, "VIEWER").await;
    assert_eq!(
        go(body.clone()).await.0,
        StatusCode::FORBIDDEN,
        "viewer in the source"
    );
    super::grant(world, &a, user, "EDITOR").await;
    let (status, done) = go(body).await;
    assert_eq!(status, StatusCode::OK, "{done}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn restore_after_a_move_never_brings_back_the_old_projects_values(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(
        world,
        &a,
        json!({"title": "First title", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let (status, moved) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": source["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let rev = moved["ticket"]["revisionNo"].clone();
    let (status, v, _) = super::call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{id}"),
        Some(&world.owner_cookie),
        Some("rs-patch"),
        Some(json!({"expectedRevision": rev, "title": "Second title"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let restore = |fields: Value, expected: i64, key: &'static str| async move {
        post_as(
            world,
            &world.owner_cookie,
            &format!("/v1/tickets/{id}/commands/restore"),
            key,
            json!({"expectedRevision": expected, "sourceRevision": 1, "fields": fields}),
        )
        .await
    };
    let (status, back) = restore(json!(["title"]), v["revisionNo"].as_i64().unwrap(), "rs-1").await;
    assert_eq!(status, StatusCode::OK, "{back}");
    assert_eq!(back["title"], "First title");
    assert_eq!(back["projectId"], b, "restore never moves the ticket back");
    // A project-bound field of a revision from the old project is refused with its own reason.
    sqlx::query("UPDATE penfii.ticket_revisions SET snapshot = jsonb_set(snapshot,'{assigneeId}',to_jsonb($2::text)) WHERE ticket_id=$1 AND revision_no=1")
        .bind(Uuid::parse_str(id).unwrap())
        .bind(world.owner_id.to_string())
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, refused) = restore(
        json!(["assignee"]),
        back["revisionNo"].as_i64().unwrap(),
        "rs-2",
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(
        refused["fields"][0]["reason"], "field_not_restorable_after_move",
        "{refused}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_source_project_keeps_only_a_moved_out_entry(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let source = made(
        world,
        &a,
        json!({"title": "Leaver", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let old_key = source["key"].clone();
    let (status, _) = mv(
        world,
        id,
        json!({"targetProjectId": b, "expectedRevision": source["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let kinds = |feed: &Value| -> Vec<String> {
        feed.as_array()
            .unwrap()
            .iter()
            .filter(|e| e["ticketId"] == source["id"])
            .map(|e| e["activityKind"].as_str().unwrap().to_owned())
            .collect()
    };
    let (_, from) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{a}/activity"),
    )
    .await;
    let (_, to) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{b}/activity"),
    )
    .await;
    assert_eq!(kinds(&from), ["ticket.moved_out"], "{from}");
    let entry = from
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["activityKind"] == "ticket.moved_out")
        .unwrap();
    assert_eq!(entry["data"]["oldKey"], old_key);
    assert_eq!(kinds(&to), ["ticket.project_moved"], "{to}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_is_one_notice_for_those_who_can_read_it_in_the_target(pool: PgPool) {
    use super::inbox::{attention_now, inbox, kinds, member};
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let (assignee, assignee_cookie) = member(world, ws, "mvn-a").await;
    let (requester, requester_cookie) = member(world, ws, "mvn-r").await;
    for project in [&a, &b] {
        super::grant(world, project, assignee, "VIEWER").await;
    }
    super::grant(world, &a, requester, "VIEWER").await;
    let source = made(
        world,
        &a,
        json!({"title": "Told", "hierarchyKind": "TASK", "assigneeId": assignee, "requesterId": requester}),
    )
    .await;
    let (status, done) = mv(
        world,
        source["id"].as_str().unwrap(),
        json!({"targetProjectId": b, "expectedRevision": source["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    attention_now(ws, world).await;
    let mut told = kinds(&inbox(world, &assignee_cookie, ws, "").await);
    told.sort();
    assert_eq!(
        told,
        ["ticket.assigned", "ticket.field_changed"],
        "once, and not as a status change"
    );
    let hidden = kinds(&inbox(world, &requester_cookie, ws, "").await);
    assert!(
        !hidden.contains(&"ticket.field_changed".to_owned()),
        "{hidden:?}: no access to the target, no notice"
    );
}

/// The command is refused with `status` and `code`, and the Ticket stays where it was, as it was.
async fn refuses(world: &World, id: &str, body: Value, status: StatusCode, code: &str) {
    let path = format!("/v1/tickets/{id}");
    let (_, before) = get_as(world, &world.owner_cookie, &path).await;
    let mut body = body;
    if body.get("expectedRevision").is_none() {
        body["expectedRevision"] = before["revisionNo"].clone();
    }
    let (got, refused) = mv(world, id, body).await;
    assert_eq!(got, status, "{refused}");
    assert_eq!(refused["code"], code, "{refused}");
    let (_, after) = get_as(world, &world.owner_cookie, &path).await;
    for field in ["projectId", "key", "revisionNo"] {
        assert_eq!(after[field], before[field], "{field} {after}");
    }
}

async fn task(world: &World, project: &str, title: &str) -> String {
    let value = made(
        world,
        project,
        json!({"title": title, "hierarchyKind": "TASK"}),
    )
    .await;
    value["id"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_is_refused_for_a_target_that_cannot_take_tickets(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (archived, _) = new_project(world, ws, "Archived").await;
    let (closed, _) = new_project(world, ws, "No open state").await;
    let other = workspace(world, "Elsewhere").await;
    let (foreign, _) = new_project(world, other, "Foreign").await;
    let id = task(world, &a, "Stays").await;

    let (status, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{archived}/commands/archive"),
        Some(&world.owner_cookie),
        Some("mv-archive"),
        Some(json!({})),
    )
    .await;
    assert!(status.is_success());
    refuses(
        world,
        &id,
        json!({"targetProjectId": archived}),
        StatusCode::CONFLICT,
        "target_project_archived",
    )
    .await;
    refuses(
        world,
        &id,
        json!({"targetProjectId": foreign}),
        StatusCode::BAD_REQUEST,
        "validation",
    )
    .await;
    sql(
        world,
        "UPDATE penfii.workflow_statuses SET retired_at = now(), is_initial = false WHERE project_id=$1 AND category IN ('NOT_STARTED','IN_PROGRESS')",
        &closed,
    )
    .await;
    refuses(
        world,
        &id,
        json!({"targetProjectId": closed}),
        StatusCode::UNPROCESSABLE_ENTITY,
        "no_compatible_state",
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_is_refused_for_a_hierarchy_it_cannot_take(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let parent = task(world, &a, "Parent").await;
    let child = made(
        world,
        &a,
        json!({"title": "Child", "hierarchyKind": "SUBTASK", "parentId": parent}),
    )
    .await;
    let child = child["id"].as_str().unwrap();

    refuses(
        world,
        &parent,
        json!({"targetProjectId": b, "hierarchyMode": "ALL"}),
        StatusCode::BAD_REQUEST,
        "validation",
    )
    .await;
    refuses(
        world,
        child,
        json!({"targetProjectId": b, "hierarchyMode": "SUBTREE"}),
        StatusCode::BAD_REQUEST,
        "validation",
    )
    .await;
    let (status, trashed) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{child}/commands/trash"),
        "mv-trash-child",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{trashed}");
    refuses(
        world,
        &parent,
        json!({"targetProjectId": b, "hierarchyMode": "SUBTREE"}),
        StatusCode::UNPROCESSABLE_ENTITY,
        "subtree_has_trashed",
    )
    .await;
    // A Ticket in the trash is not found by the command at all.
    let (status, refused) = mv(
        world,
        child,
        json!({"targetProjectId": b, "expectedRevision": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_subtree_over_the_limit_is_not_moved(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let epic = made(world, &a, json!({"title": "Big", "hierarchyKind": "EPIC"})).await;
    let epic = epic["id"].as_str().unwrap();
    // With the Epic itself, one more than the limit of 200.
    for number in 0..200 {
        made(
            world,
            &a,
            json!({"title": format!("Part {number}"), "hierarchyKind": "TASK", "parentId": epic}),
        )
        .await;
    }
    refuses(
        world,
        epic,
        json!({"targetProjectId": b, "hierarchyMode": "SUBTREE"}),
        StatusCode::UNPROCESSABLE_ENTITY,
        "subtree_too_large",
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mapping_that_names_nothing_of_the_target_is_refused(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    sql(
        world,
        "UPDATE penfii.projects SET estimate_unit='POINTS' WHERE id=$1",
        &a,
    )
    .await;
    sql(
        world,
        "UPDATE penfii.projects SET estimate_unit='NONE' WHERE id=$1",
        &b,
    )
    .await;
    let (_, types) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{a}/ticket-types"),
    )
    .await;
    let kind = types.as_array().unwrap()[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, label, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{a}/labels"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "only-in-source"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{label}");
    let label = label["id"].as_str().unwrap();
    let source = made(
        world,
        &a,
        json!({"title": "Mapped", "hierarchyKind": "TASK", "typeId": kind, "labelIds": [label],
               "estimate": {"value": "3", "unit": "POINTS"}}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    let nothing = Uuid::new_v4().to_string();

    for body in [
        json!({"targetProjectId": b, "typeMap": {kind.clone(): nothing}}),
        json!({"targetProjectId": b, "labelMap": {label: nothing}}),
        json!({"targetProjectId": b, "estimate": "KEEP_VALUE"}),
    ] {
        refuses(world, id, body, StatusCode::BAD_REQUEST, "validation").await;
    }
}

/// What the caller of the command in `core` gets back: the live notices in the order the Tickets were written, and the
/// new numbers in the order of the set.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_numbers_and_announces_its_tickets_in_order(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "From").await;
    let (b, _) = new_project(world, ws, "Into").await;
    let tree = |title: &'static str, parent: Option<Value>| {
        let mut body = json!({"title": title, "hierarchyKind": "EPIC"});
        if let Some(parent) = parent {
            body["hierarchyKind"] = json!("TASK");
            body["parentId"] = parent;
        }
        body
    };
    let parent = made(world, &a, tree("parent", None)).await;
    let first = made(world, &a, tree("first", Some(parent["id"].clone()))).await;
    let second = made(world, &a, tree("second", Some(parent["id"].clone()))).await;
    let leftover = made(world, &a, tree("left behind", None)).await;
    let child = made(world, &a, tree("child", Some(leftover["id"].clone()))).await;
    let id = |ticket: &Value| Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
    let (source, target) = (Uuid::parse_str(&a).unwrap(), Uuid::parse_str(&b).unwrap());
    let input = |ticket: &Value, mode: &str| MoveInput {
        target_project_id: target,
        expected_revision: ticket["revisionNo"].as_i64().unwrap(),
        hierarchy_mode: Some(mode.to_owned()),
        ..MoveInput::default()
    };
    let told = |notices: &[ChangeNotice]| -> Vec<(Uuid, Uuid, String)> {
        notices
            .iter()
            .map(|notice| match notice {
                ChangeNotice::Ticket {
                    project_id,
                    ticket_id,
                    change_kind,
                    ..
                } => (*project_id, *ticket_id, change_kind.clone()),
                other => panic!("not a Ticket notice: {other:?}"),
            })
            .collect()
    };
    let left_and_arrived = |ticket: &Value| {
        [
            (source, id(ticket), "ticket.moved_out".to_owned()),
            (target, id(ticket), "ticket.project_moved".to_owned()),
        ]
    };

    let (done, notices) = move_to_project(
        &world.pool,
        world.owner_id,
        id(&parent),
        input(&parent, "SUBTREE"),
        "subtree",
    )
    .await
    .unwrap();
    let set = [&parent, &first, &second];
    assert_eq!(told(&notices), set.map(left_and_arrived).concat());
    let moved: Vec<Uuid> = done.tickets.iter().map(|t| t.id).collect();
    assert_eq!(moved, set.map(id));
    let numbers: Vec<i64> = done
        .tickets
        .iter()
        .map(|t| t.new_key.rsplit_once('-').unwrap().1.parse().unwrap())
        .collect();
    assert_eq!(numbers, [1, 2, 3]);

    // The same key again answers as before and announces nothing.
    let (again, notices) = move_to_project(
        &world.pool,
        world.owner_id,
        id(&parent),
        input(&parent, "SUBTREE"),
        "subtree",
    )
    .await
    .unwrap();
    assert!(notices.is_empty(), "{notices:?}");
    assert_eq!(again.tickets.len(), 3);

    // A child left behind is told first, in the Project it stays in.
    let (_, notices) = move_to_project(
        &world.pool,
        world.owner_id,
        id(&leftover),
        input(&leftover, "DETACH"),
        "detach",
    )
    .await
    .unwrap();
    let mut expected = vec![(source, id(&child), "ticket.updated".to_owned())];
    expected.extend(left_and_arrived(&leftover));
    assert_eq!(told(&notices), expected);
}
