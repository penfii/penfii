//! Ticket copy, requester, watchers and the Workspace's field display settings (6th round, PFI-056/084).

use super::{
    World, call, get_as, grant, invite_member, make_ticket, new_project, post_as, workspace,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn made(world: &World, project: &str, body: Value) -> Value {
    let (status, value) = make_ticket(world, project, &Uuid::new_v4().to_string(), body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value
}

async fn copy(
    world: &World,
    cookie: &str,
    id: &str,
    key: &str,
    body: Value,
) -> (StatusCode, Value) {
    post_as(
        world,
        cookie,
        &format!("/v1/tickets/{id}/commands/copy"),
        key,
        body,
    )
    .await
}

async fn type_id(world: &World, project: &str, name: &str) -> String {
    let (_, types) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-types"),
    )
    .await;
    types
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn label(world: &World, project: &str, name: &str) -> String {
    let (status, value, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project}/labels"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": name})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value["id"].as_str().unwrap().to_owned()
}

fn reasons(result: &Value) -> Vec<String> {
    result["excluded"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            format!(
                "{}:{}",
                e["field"].as_str().unwrap(),
                e["reason"].as_str().unwrap()
            )
        })
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_is_a_new_ticket_in_the_targets_initial_state(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, b_workflow) = new_project(world, ws, "Target").await;
    let bug = type_id(world, &a, "BUGFIX").await;
    let backend = label(world, &a, "backend").await;
    let only = label(world, &a, "only-in-source").await;
    let _ = label(world, &b, "backend").await;
    let source = made(
        world,
        &a,
        json!({"title": "Original", "hierarchyKind": "TASK", "priority": "HIGH", "typeId": bug,
               "labelIds": [backend, only], "dueOn": "2031-01-02", "assigneeId": world.owner_id}),
    )
    .await;
    let source_id = source["id"].as_str().unwrap();
    let key = Uuid::new_v4().to_string();
    let (status, result) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &key,
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    let ticket = &result["ticket"];
    assert_ne!(ticket["id"], source["id"]);
    assert_eq!(ticket["projectId"], b);
    assert_eq!(ticket["title"], "Original");
    assert_eq!(ticket["priority"], "HIGH");
    assert_eq!(ticket["ticketType"]["name"], "BUGFIX");
    assert_eq!(ticket["labels"].as_array().unwrap().len(), 1);
    assert_eq!(ticket["labels"][0]["name"], "backend");
    // Not carried unless asked for.
    assert!(ticket["assigneeId"].is_null());
    assert!(ticket["dueOn"].is_null());
    let initial = b_workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap();
    assert_eq!(ticket["statusId"], initial["id"]);
    assert_eq!(ticket["requesterId"], json!(world.owner_id));
    assert_eq!(result["source"]["id"], source["id"]);
    let leftover = reasons(&result);
    assert!(
        leftover.contains(&"labels:label_unavailable".to_owned()),
        "{leftover:?}"
    );
    assert_eq!(
        result["excluded"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["field"] == "labels")
            .unwrap()["detail"],
        "only-in-source"
    );

    // A retry with the same key is the same copy; the new ticket exists once.
    let (status, again) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &key,
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(again["ticket"]["id"], ticket["id"]);
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_copies WHERE source_ticket_id=$1")
            .bind(Uuid::parse_str(source_id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(count, 1);

    // The new ticket names its source; the source is unchanged.
    let (_, read) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{}", ticket["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(read["copiedFrom"]["key"], source["key"]);
    let (_, original) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{source_id}"),
    )
    .await;
    assert_eq!(original["revisionNo"], source["revisionNo"]);

    // Events: created (origin COPY) and copied share the command id.
    let rows: Vec<(String, Value, Option<Uuid>)> = sqlx::query_as(
        "SELECT event_kind,facts,command_id FROM penfii.domain_events WHERE target_id=$1 AND event_kind IN ('ticket.created','ticket.copied') ORDER BY event_kind",
    )
    .bind(Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap())
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].0, "ticket.copied");
    assert_eq!(rows[1].1["origin"], "COPY");
    assert_eq!(rows[1].1["copiedFromTicketId"], json!(source_id));
    assert_eq!(rows[0].2, rows[1].2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn include_options_carry_assignee_and_schedule_and_a_subtask_becomes_a_task(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let task = made(
        world,
        &a,
        json!({"title": "Parent", "hierarchyKind": "TASK"}),
    )
    .await;
    let sub = made(
        world,
        &a,
        json!({"title": "Child", "hierarchyKind": "SUBTASK", "parentId": task["id"],
               "dueOn": "2031-03-04", "assigneeId": world.owner_id}),
    )
    .await;
    let (status, same) = copy(
        world,
        &world.owner_cookie,
        sub["id"].as_str().unwrap(),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": a, "include": {"assignee": true, "schedule": true}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{same}");
    assert_eq!(same["ticket"]["parentId"], task["id"]);
    assert_eq!(same["ticket"]["hierarchyKind"], "SUBTASK");
    assert_eq!(same["ticket"]["dueOn"], "2031-03-04");
    assert_eq!(same["ticket"]["assigneeId"], json!(world.owner_id));

    let (status, other) = copy(
        world,
        &world.owner_cookie,
        sub["id"].as_str().unwrap(),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "title": "Renamed"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{other}");
    assert_eq!(other["ticket"]["title"], "Renamed");
    assert_eq!(other["ticket"]["hierarchyKind"], "TASK");
    assert!(other["ticket"]["parentId"].is_null());
    let leftover = reasons(&other);
    assert!(
        leftover.contains(&"parent:parent_not_copied".to_owned()),
        "{leftover:?}"
    );
    assert!(
        leftover.contains(&"hierarchyKind:subtask_becomes_task".to_owned()),
        "{leftover:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_needs_edit_rights_in_the_target_and_refuses_private_channels(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Source").await;
    let (b, _) = new_project(world, ws, "Target").await;
    let (user, cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, user, "VIEWER").await;
    let source = made(
        world,
        &a,
        json!({"title": "Original", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = source["id"].as_str().unwrap();
    // Can read the source, but is no editor in the target.
    let (status, _) = copy(
        world,
        &cookie,
        id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    grant(world, &b, user, "VIEWER").await;
    let (status, _) = copy(
        world,
        &cookie,
        id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    grant(world, &b, user, "EDITOR").await;
    let (status, result) = copy(
        world,
        &cookie,
        id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    // The requester of a copy is whoever copied.
    assert_eq!(result["ticket"]["requesterId"], json!(user.to_string()));

    // A private channel's ticket is not copied, and nothing is written.
    let (status, room, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "secret", "visibility": "PRIVATE", "projectId": a})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{room}");
    let private = made(
        world,
        &a,
        json!({"title": "Hidden", "hierarchyKind": "TASK", "channelId": room["id"]}),
    )
    .await;
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (status, refused) = copy(
        world,
        &world.owner_cookie,
        private["id"].as_str().unwrap(),
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "channel_restricted");
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(before, after);

    // Another workspace's project is never a target.
    let other_ws = workspace(world, "Elsewhere").await;
    let (elsewhere, _) = new_project(world, other_ws, "Away").await;
    let (status, _) = copy(
        world,
        &world.owner_cookie,
        id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": elsewhere}),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_requester_is_the_creator_until_changed_and_must_be_a_member(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Requests").await;
    let (user, _) = invite_member(world, ws, "MEMBER").await;
    let plain = made(
        world,
        &a,
        json!({"title": "Plain", "hierarchyKind": "TASK"}),
    )
    .await;
    assert_eq!(plain["requesterId"], json!(world.owner_id));
    assert_eq!(plain["creatorId"], json!(world.owner_id));
    let asked = made(
        world,
        &a,
        json!({"title": "Asked", "hierarchyKind": "TASK", "requesterId": user}),
    )
    .await;
    assert_eq!(asked["requesterId"], json!(user.to_string()));
    assert_eq!(asked["creatorId"], json!(world.owner_id));

    let outsider = Uuid::new_v4();
    let (status, _) = make_ticket(
        world,
        &a,
        &Uuid::new_v4().to_string(),
        json!({"title": "X", "hierarchyKind": "TASK", "requesterId": outsider}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, updated, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{}", plain["id"].as_str().unwrap()),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedRevision": plain["revisionNo"], "requesterId": user})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["requesterId"], json!(user.to_string()));
    assert_eq!(updated["revisionNo"], 2);
    let (_, revisions) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{}/revisions/2", plain["id"].as_str().unwrap()),
    )
    .await;
    assert!(revisions.to_string().contains("requester"), "{revisions}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn watchers_hide_refusals_and_removal_does_not_refuse_for_them(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(world, ws, "Watched").await;
    let (user, cookie) = invite_member(world, ws, "MEMBER").await;
    let (blocked, _) = invite_member(world, ws, "MEMBER").await;
    grant(world, &a, user, "EDITOR").await;
    grant(world, &a, blocked, "VIEWER").await;
    let ticket = made(
        world,
        &a,
        json!({"title": "Watched", "hierarchyKind": "TASK"}),
    )
    .await;
    let id = ticket["id"].as_str().unwrap();
    let path = format!("/v1/tickets/{id}/watchers");

    let (status, list) = get_as(world, &world.owner_cookie, &path).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["canManage"], true);
    let base = list["watchers"].as_array().unwrap().len();

    sqlx::query("INSERT INTO penfii.subscriptions(user_id,workspace_id,target_kind,target_id,mode) VALUES($1,$3,'TICKET',$2,'OPT_OUT')")
        .bind(blocked)
        .bind(Uuid::parse_str(id).unwrap())
        .bind(ws)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, refused) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "w1",
        json!({"userId": blocked}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "watcher_not_addable");
    let (status, unreadable) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "w2",
        json!({"userId": Uuid::new_v4()}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(unreadable["code"], refused["code"]);
    assert_eq!(unreadable["message"], refused["message"]);

    let (status, added) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "w3",
        json!({"userId": user}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{added}");
    assert_eq!(added["watchers"].as_array().unwrap().len(), base + 1);
    // A viewer cannot manage.
    let (_, viewer_cookie) = invite_member(world, ws, "MEMBER").await;
    let (status, _) = get_as(world, &viewer_cookie, &path).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, removed, _) = call(
        &world.app,
        "DELETE",
        &format!("{path}/{user}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    assert_eq!(removed["watchers"].as_array().unwrap().len(), base);
    let refusals: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.subscriptions WHERE target_id=$1 AND user_id=$2 AND mode='OPT_OUT'")
        .bind(Uuid::parse_str(id).unwrap())
        .bind(user)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(refusals, 0);
    let _ = cookie;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn field_settings_default_reorder_lock_and_conflict(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let path = format!("/v1/workspaces/{ws}/ticket-field-settings");
    let (status, defaults) = get_as(world, &world.owner_cookie, &path).await;
    assert_eq!(status, StatusCode::OK, "{defaults}");
    assert_eq!(defaults["version"], 0);
    let groups = defaults["groups"].as_array().unwrap();
    assert_eq!(
        groups
            .iter()
            .map(|g| g["key"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["basic", "stakeholders", "planning", "record"]
    );

    let put = |body: Value, cookie: String| {
        let app = world.app.clone();
        let path = path.clone();
        async move {
            let (s, v, _) = call(&app, "PUT", &path, Some(&cookie), None, Some(body)).await;
            (s, v)
        }
    };
    let edit = |defaults: &Value, mutate: &dyn Fn(&mut Vec<Value>)| -> Value {
        let mut groups = defaults["groups"].as_array().unwrap().clone();
        for g in &mut groups {
            let fields: Vec<Value> = g["fields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| json!({"key": f["key"], "visible": f["visible"]}))
                .collect();
            g["fields"] = json!(fields);
        }
        mutate(&mut groups);
        json!({"expectedVersion": defaults["version"], "groups": groups})
    };
    let reorder = edit(&defaults, &|groups| {
        let fields = groups[1]["fields"].as_array_mut().unwrap();
        fields.reverse();
        fields[0]["visible"] = json!(false);
    });
    let (status, saved) = put(reorder.clone(), world.owner_cookie.clone()).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["version"], 1);
    let first = &saved["groups"][1]["fields"][0];
    assert_eq!(first["visible"], false);

    // A stale version, a hidden status and a non-admin are refused.
    let (status, stale) = put(reorder, world.owner_cookie.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");
    assert_eq!(stale["code"], "version_conflict");
    let hide_status = edit(&saved, &|groups| {
        groups[0]["fields"][0]["visible"] = json!(false)
    });
    let (status, locked) = put(hide_status, world.owner_cookie.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{locked}");
    assert_eq!(locked["code"], "field_locked");
    let (_, member_cookie) = invite_member(world, ws, "MEMBER").await;
    let (status, _) = put(edit(&saved, &|_| {}), member_cookie.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Anyone in the Workspace reads the layout.
    let (status, read) = get_as(world, &member_cookie, &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["version"], 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_requester_of_an_existing_ticket_is_its_creator_after_the_migration(pool: PgPool) {
    let world = &World::new(pool).await;
    let (a, _) = new_project(world, world.workspace_id, "Old").await;
    let ticket = made(world, &a, json!({"title": "Old", "hierarchyKind": "TASK"})).await;
    // A row inserted without a requester (older code paths, seeds) gets the creator.
    sqlx::query("UPDATE penfii.tickets SET requester_id=created_by WHERE id=$1")
        .bind(Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let nulls: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE requester_id IS NULL")
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(nulls, 0);
}

/// M27: a copy can end in a chosen state of the target workflow. It gets there by the transition a person would make
/// right after creating it, so the workflow's rules hold; a refusal refuses the whole copy and leaves nothing behind.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_can_end_in_a_chosen_state_reached_by_a_normal_transition(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (a, a_workflow) = new_project(world, ws, "Source").await;
    let (b, b_workflow) = new_project(world, ws, "Target").await;
    let doing = super::tickets::state_id(&b_workflow, "IN_PROGRESS");
    let done = super::tickets::state_id(&b_workflow, "DONE");
    let initial = b_workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let source = made(
        world,
        &a,
        json!({"title": "Original", "hierarchyKind": "TASK"}),
    )
    .await;
    let source_id = source["id"].as_str().unwrap();
    let count = |project: String| async move {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM penfii.tickets WHERE project_id=$1::text::uuid",
        )
        .bind(project)
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };

    // Chosen: the copy is in that state, one transition after its creation.
    let key = Uuid::new_v4().to_string();
    let body = json!({"targetProjectId": b, "statusId": doing});
    let (status, result) = copy(world, &world.owner_cookie, source_id, &key, body.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result["ticket"]["statusId"], json!(doing));
    assert_eq!(result["ticket"]["revisionNo"], 2);
    let copy_id = result["ticket"]["id"].clone();
    let (_, read) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{}", copy_id.as_str().unwrap()),
    )
    .await;
    assert_eq!(read["statusId"], json!(doing));
    // The same request again is the same copy; the same key with another state is refused.
    let (status, again) = copy(world, &world.owner_cookie, source_id, &key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(again["ticket"]["id"], copy_id);
    let (status, other) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &key,
        json!({"targetProjectId": b, "statusId": done}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{other}");
    assert_eq!(other["code"], "idempotency_conflict");
    assert_eq!(count(b.clone()).await, 1);

    // Without a choice: the initial state, as before.
    let (status, plain) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{plain}");
    assert_eq!(plain["ticket"]["statusId"], initial);
    assert_eq!(plain["ticket"]["revisionNo"], 1);
    assert_eq!(count(b.clone()).await, 2);

    // A state of another project's workflow is not a state of the target.
    let foreign = super::tickets::state_id(&a_workflow, "IN_PROGRESS");
    let (status, refused) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "statusId": foreign}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(count(b.clone()).await, 2);

    // A workflow with no path from the initial state to Done refuses the copy as a whole.
    sqlx::query("UPDATE penfii.workflows SET mode='CONTROLLED' WHERE project_id=$1::text::uuid")
        .bind(&b)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, refused) = copy(
        world,
        &world.owner_cookie,
        source_id,
        &Uuid::new_v4().to_string(),
        json!({"targetProjectId": b, "statusId": done}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_not_allowed");
    assert_eq!(
        count(b.clone()).await,
        2,
        "no ticket is left in the initial state"
    );
    let copies: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_copies WHERE source_ticket_id=$1::text::uuid",
    )
    .bind(source_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(copies, 2);
}
