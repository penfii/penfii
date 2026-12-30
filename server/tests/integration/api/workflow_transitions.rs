//! The workflow-transition contract: the effective path policy (a source State with registered
//! transitions is restricted, one without is free), the typed refusal, the public command's request
//! and the system rules exported for callers that set a State without a transition.

use super::{World, call, grant, make_ticket, new_project, user_id_of, viewer_cookie};
use axum::http::StatusCode;
use penfii_core::work::{TransitionRequest, check_system_rules, transition_ticket};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn state_id(workflow: &Value, category: &str) -> Uuid {
    workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == category)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

async fn change(world: &World, ticket: &Value, status: Uuid, revision: i64) -> (StatusCode, Value) {
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!(
            "/v1/tickets/{}/commands/change-status",
            ticket["id"].as_str().unwrap()
        ),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedRevision":revision,"statusId":status})),
    )
    .await;
    (status, body)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_source_state_with_a_registered_transition_is_restricted_and_the_refusal_is_typed(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf transitions").await;
    let project: Uuid = project_id.parse().unwrap();
    let todo = state_id(&workflow, "NOT_STARTED");
    let doing = state_id(&workflow, "IN_PROGRESS");
    let done = state_id(&workflow, "DONE");

    // Every Project starts FLEXIBLE and has no transition: free moves.
    let mode: String = sqlx::query_scalar("SELECT mode FROM penfii.workflows WHERE project_id=$1")
        .bind(project)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(mode, "FLEXIBLE");

    let (status, ticket) = make_ticket(
        world,
        &project_id,
        "wf-1",
        json!({"title":"restricted","hierarchyKind":"TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");

    // A transition registered the way an existing project has it: from-specific, no filter, no rules.
    sqlx::query("INSERT INTO penfii.workflow_transitions(id,project_id,from_status_id,to_status_id,name) VALUES(gen_random_uuid(),$1,$2,$3,'Start')")
        .bind(project).bind(todo).bind(doing).execute(&world.pool).await.unwrap();

    let (status, refused) = change(world, &ticket, done, 1).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_not_allowed");
    assert_eq!(refused["message"], "workflow transition is not allowed");
    assert_eq!(refused["mode"], "FLEXIBLE");
    assert_eq!(refused["fromStatusId"], todo.to_string());
    assert_eq!(refused["toStatusId"], done.to_string());
    let unchanged: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket["id"].as_str().unwrap().parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(unchanged, 1, "a refused transition changes nothing");

    let (status, moved) = change(world, &ticket, doing, 1).await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    // In Progress has no registered transition: it still moves freely.
    let (status, back) = change(world, &moved, done, 2).await;
    assert_eq!(status, StatusCode::OK, "{back}");
}

async fn add_transition(
    world: &World,
    project: Uuid,
    from: Option<Uuid>,
    to: Uuid,
    name: &str,
    rules: Value,
) -> Uuid {
    sqlx::query_scalar("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) VALUES($1,$2,$3,$4,$5) RETURNING id")
        .bind(project).bind(from).bind(to).bind(name).bind(rules)
        .fetch_one(&world.pool).await.unwrap()
}

async fn change_with(
    world: &World,
    ticket_id: &str,
    status: Uuid,
    revision: i64,
    extra: Value,
) -> (StatusCode, Value) {
    let mut body = json!({"expectedRevision":revision,"statusId":status});
    for (k, v) in extra.as_object().unwrap() {
        body[k] = v.clone();
    }
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{ticket_id}/commands/change-status"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(body),
    )
    .await;
    (status, body)
}

async fn revision(world: &World, ticket_id: &str) -> i64 {
    sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket_id.parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_transition_asks_for_input_and_checks_its_rules_before_anything_is_written(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf rules").await;
    let project: Uuid = project_id.parse().unwrap();
    let (todo, doing, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "DONE"),
    );
    let (status, ticket) = make_ticket(
        world,
        &project_id,
        "wr-1",
        json!({"title":"ruled","hierarchyKind":"TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let tid = ticket["id"].as_str().unwrap().to_owned();
    let start = add_transition(
        world, project, Some(todo), doing, "Start work",
        json!([{"kind":"INPUT","fields":["assignee"],"reason":true},{"kind":"FIELD","field":"priority","op":"NOT_EMPTY"}]),
    ).await;

    // Preflight: one path, asks for an assignee (not set) and a reason.
    let (status, options, _) = call(
        &world.app,
        "GET",
        &format!("/v1/tickets/{tid}/transitions?toStatusId={doing}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{options}");
    assert_eq!(options["mode"], "FLEXIBLE");
    let option = &options["options"][0];
    assert_eq!(option["transitionId"], start.to_string());
    assert_eq!(option["allowed"], true);
    assert_eq!(option["reasonRequired"], true);
    assert_eq!(option["inputs"][0]["field"], "assignee");
    assert_eq!(option["inputs"][0]["hasValue"], false);

    // Nothing given: every missing input at once.
    let (status, refused) = change_with(world, &tid, doing, 1, json!({})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "transition_input_required");
    assert_eq!(refused["missing"][0]["field"], "assignee");
    assert_eq!(refused["reasonRequired"], true);

    // Inputs given but the Validate rule (priority set) fails: nothing is written.
    let me = world.owner_id.to_string();
    let (status, refused) = change_with(
        world,
        &tid,
        doing,
        1,
        json!({"inputs":{"assignee":me},"reason":"start"}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "transition_validation_failed");
    assert_eq!(refused["failures"][0]["field"], "priority");
    assert_eq!(revision(world, &tid).await, 1);
    let assignee: Option<Uuid> =
        sqlx::query_scalar("SELECT assignee_id FROM penfii.tickets WHERE id=$1")
            .bind(tid.parse::<Uuid>().unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert!(assignee.is_none(), "a refused transition writes no input");

    // An input the path does not ask for is refused, not applied.
    let (status, refused) = change_with(
        world,
        &tid,
        doing,
        1,
        json!({"inputs":{"priority":"HIGH"},"reason":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");

    // Satisfy the rule through an ordinary edit, then transition with the inputs.
    let (status, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{tid}"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedRevision":1,"priority":"HIGH"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    let (status, moved) = change_with(
        world,
        &tid,
        doing,
        2,
        json!({"inputs":{"assignee":me},"reason":"picked up"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    assert_eq!(moved["statusId"], doing.to_string());
    assert_eq!(moved["assigneeId"], me);
    assert_eq!(moved["revisionNo"], 3, "status and inputs are one revision");
    let facts: Value = sqlx::query_scalar("SELECT facts FROM penfii.domain_events WHERE target_id=$1 AND event_kind='ticket.status_changed'").bind(tid.parse::<Uuid>().unwrap()).fetch_one(&world.pool).await.unwrap();
    assert_eq!(facts["transitionId"], start.to_string());
    assert_eq!(facts["transitionName"], "Start work");
    assert_eq!(facts["inputs"]["fields"], json!(["assignee"]));
    assert_eq!(facts["inputs"]["reasonProvided"], true);
    assert!(
        !facts.to_string().contains("picked up"),
        "the reason text stays out of the event"
    );
    let reason: String = sqlx::query_scalar("SELECT data->>'reason' FROM penfii.activity_entries WHERE ticket_id=$1 AND activity_kind='ticket.status_changed'").bind(tid.parse::<Uuid>().unwrap()).fetch_one(&world.pool).await.unwrap();
    assert_eq!(reason, "picked up");

    // Several paths to Done: a choice is needed; a stranger's id is refused.
    let plain = add_transition(world, project, Some(doing), done, "Finish", json!([])).await;
    let noted = add_transition(
        world,
        project,
        Some(doing),
        done,
        "Finish with note",
        json!([{"kind":"INPUT","comment":true}]),
    )
    .await;
    let (status, refused) = change_with(world, &tid, done, 3, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "transition_selection_required");
    assert_eq!(refused["candidates"].as_array().unwrap().len(), 2);
    let (status, refused) =
        change_with(world, &tid, done, 3, json!({"transitionId":Uuid::new_v4()})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "transition_selection_invalid");
    // The comment the second path requires is written with the transition.
    let (status, refused) = change_with(world, &tid, done, 3, json!({"transitionId":noted})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["commentRequired"], true);
    let (status, finished) = change_with(
        world,
        &tid,
        done,
        3,
        json!({"transitionId":noted,"comment":"all **checked**, see `make ci`"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{finished}");
    // The comment is written in the shared Markdown editor and stored as Markdown, like any comment (PFI-064).
    let bodies: Vec<String> =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(tid.parse::<Uuid>().unwrap())
            .fetch_all(&world.pool)
            .await
            .unwrap();
    assert_eq!(bodies, vec!["all **checked**, see `make ci`".to_string()]);
    let _ = plain;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn restrict_rules_controlled_mode_and_the_system_rules_hold_on_every_path(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf restrict").await;
    let project: Uuid = project_id.parse().unwrap();
    let (todo, doing, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "DONE"),
    );
    let (_, task) = make_ticket(
        world,
        &project_id,
        "rr-1",
        json!({"title":"parent","hierarchyKind":"TASK"}),
    )
    .await;
    let tid = task["id"].as_str().unwrap().to_owned();
    let (status, sub) = make_ticket(
        world,
        &project_id,
        "rr-2",
        json!({"title":"child","hierarchyKind":"SUBTASK","parentId":task["id"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sub}");

    // Restrict: only somebody else may execute it. The refusal names the transition and nothing more.
    let only_other = add_transition(
        world,
        project,
        None,
        doing,
        "Only others",
        json!([{"kind":"USERS","userIds":[Uuid::new_v4()]}]),
    )
    .await;
    let (status, refused) = change_with(world, &tid, doing, 1, json!({})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_forbidden");
    assert_eq!(refused["name"], "Only others");
    assert!(!refused.to_string().contains("userIds"));
    sqlx::query("UPDATE penfii.workflow_transitions SET rules='[{\"kind\":\"ROLE\",\"atLeast\":\"ADMIN\"}]'::jsonb WHERE id=$1").bind(only_other).execute(&world.pool).await.unwrap();
    let (status, moved) = change_with(world, &tid, doing, 1, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{moved}");

    // An admin path with no rules still cannot finish a Task with an open Subtask.
    add_transition(world, project, Some(doing), done, "Finish", json!([])).await;
    let (status, refused) = change_with(world, &tid, done, 2, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "unfinished_subtasks");
    let (status, options, _) = call(
        &world.app,
        "GET",
        &format!("/v1/tickets/{tid}/transitions?toStatusId={done}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{options}");
    assert_eq!(options["options"][0]["allowed"], false);
    assert_eq!(
        options["options"][0]["blocked"]["code"],
        "unfinished_subtasks"
    );

    // CONTROLLED: Todo has no path to Done (the all-states path leads to In Progress only).
    let (_, other) = make_ticket(
        world,
        &project_id,
        "rr-3",
        json!({"title":"stuck","hierarchyKind":"TASK"}),
    )
    .await;
    let oid = other["id"].as_str().unwrap().to_owned();
    sqlx::query("UPDATE penfii.workflows SET mode='CONTROLLED' WHERE project_id=$1")
        .bind(project)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, refused) = change_with(world, &oid, done, 1, json!({})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_not_allowed");
    assert_eq!(refused["mode"], "CONTROLLED");
    let _ = todo;
    // The same State is not a transition, even there.
    let (status, same) = change_with(world, &oid, todo, 1, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{same}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_public_command_takes_a_request_and_check_system_rules_is_exported(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf contract").await;
    let doing = state_id(&workflow, "IN_PROGRESS");
    let (status, task) = make_ticket(
        world,
        &project_id,
        "wf-task",
        json!({"title":"parent","hierarchyKind":"TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{task}");
    let (status, sub) = make_ticket(
        world,
        &project_id,
        "wf-sub",
        json!({"title":"child","hierarchyKind":"SUBTASK","parentId":task["id"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sub}");
    let task_id: Uuid = task["id"].as_str().unwrap().parse().unwrap();
    // A free move may carry a reason; input nobody asked for is refused.
    let bad = TransitionRequest {
        inputs: json!({"assignee": null}).as_object().unwrap().clone(),
        ..Default::default()
    };
    assert!(matches!(
        transition_ticket(
            &world.pool,
            world.owner_id,
            task_id,
            1,
            doing,
            &bad,
            "wf-c-1"
        )
        .await
        .unwrap_err(),
        penfii_core::CoreError::Validation(_)
    ));
    let request = TransitionRequest {
        reason: Some("because".into()),
        ..Default::default()
    };
    let (moved, _) = transition_ticket(
        &world.pool,
        world.owner_id,
        task_id,
        1,
        doing,
        &request,
        "wf-c-2",
    )
    .await
    .unwrap();
    assert_eq!(moved.status_id, doing);
    let mut conn = world.pool.acquire().await.unwrap();
    match check_system_rules(&mut conn, &moved, "DONE", false)
        .await
        .unwrap_err()
    {
        penfii_core::CoreError::Conflict { code, .. } => assert_eq!(code, "unfinished_subtasks"),
        other => panic!("{other:?}"),
    }
    check_system_rules(&mut conn, &moved, "IN_PROGRESS", false)
        .await
        .unwrap();
}

async fn put_json(
    world: &World,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, value, _) = call(
        &world.app,
        method,
        path,
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        body,
    )
    .await;
    (status, value)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_editor_drafts_validates_and_applies_a_definition_under_the_workflow_version(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf editor").await;
    let project: Uuid = project_id.parse().unwrap();
    let (todo, doing, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "DONE"),
    );
    let base = format!("/v1/projects/{project_id}/workflow");

    // A new Project is Flexible, has no transition and no draft.
    let (status, def) = put_json(world, "GET", &base, None).await;
    assert_eq!(status, StatusCode::OK, "{def}");
    assert_eq!(def["mode"], "FLEXIBLE");
    assert_eq!(def["transitions"], json!([]));
    assert_eq!(def["canManage"], true);
    assert!(def["draft"].is_null());
    let version = def["version"].as_i64().unwrap();

    // Invalid on purpose: same state, a duplicate name, an unknown state, a rule shape error.
    let bad = json!({"mode":"FLEXIBLE","transitions":[
        {"name":"Loop","fromStatusId":todo,"toStatusId":todo},
        {"name":"Start","fromStatusId":todo,"toStatusId":doing},
        {"name":"start","fromStatusId":todo,"toStatusId":Uuid::new_v4()},
        {"name":"Bad rule","toStatusId":done,"rules":[{"kind":"FIELD","field":"priority","op":"GT","value":"HIGH"}]}]});
    let (status, report) = put_json(
        world,
        "POST",
        &format!("{base}/validate"),
        Some(bad.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["valid"], false);
    let codes: Vec<&str> = report["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["code"].as_str().unwrap())
        .collect();
    for code in [
        "same_state",
        "duplicate_name",
        "unknown_state",
        "unsupported_operator",
    ] {
        assert!(codes.contains(&code), "{code} in {codes:?}");
    }
    // Apply refuses it and writes nothing.
    let mut apply = bad.clone();
    apply["expectedWorkflowVersion"] = json!(version);
    let (status, refused) = put_json(world, "POST", &format!("{base}/apply"), Some(apply)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "workflow_invalid");

    // The draft is private to its author and survives a read.
    let good = json!({"mode":"FLEXIBLE","transitions":[
        {"name":"Start","fromStatusId":todo,"toStatusId":doing,"rules":[{"kind":"INPUT","fields":["assignee"]}]},
        {"name":"Finish","fromStatusId":doing,"toStatusId":done}]});
    let mut draft = good.clone();
    draft["baseVersion"] = json!(version);
    let (status, saved) = put_json(world, "PUT", &format!("{base}/draft"), Some(draft)).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let (_, def) = put_json(world, "GET", &base, None).await;
    assert_eq!(def["draft"]["baseVersion"], version);
    assert_eq!(
        def["draft"]["body"]["transitions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let editor = viewer_cookie(world, world.workspace_id, "wf-editor@penfii.test").await;
    let editor_id = user_id_of(world, "wf-editor@penfii.test").await;
    grant(world, &project_id, editor_id, "EDITOR").await;
    let (status, seen, _) = call(&world.app, "GET", &base, Some(&editor), None, None).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    assert_eq!(seen["canManage"], false);
    assert!(seen["draft"].is_null(), "a draft is the admin's own");
    assert_eq!(seen["transitions"], json!([]));
    let (status, denied, _) = call(
        &world.app,
        "POST",
        &format!("{base}/validate"),
        Some(&editor),
        Some("k1"),
        Some(good.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{denied}");

    // Todo and In Progress both become limited to their transitions: an acknowledged warning.
    let (_, report) = put_json(
        world,
        "POST",
        &format!("{base}/validate"),
        Some(good.clone()),
    )
    .await;
    assert_eq!(report["valid"], true, "{report}");
    assert_eq!(report["warnings"][0]["code"], "restriction_added");
    assert_eq!(report["impact"]["added"], 2);
    let mut apply = good.clone();
    apply["expectedWorkflowVersion"] = json!(version);
    let (status, refused) =
        put_json(world, "POST", &format!("{base}/apply"), Some(apply.clone())).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "workflow_warnings_unacknowledged");
    apply["acknowledgedWarnings"] = json!(["restriction_added"]);
    let (status, applied) =
        put_json(world, "POST", &format!("{base}/apply"), Some(apply.clone())).await;
    assert_eq!(status, StatusCode::OK, "{applied}");
    assert_eq!(applied["version"], version + 1);
    assert_eq!(applied["transitions"].as_array().unwrap().len(), 2);
    assert!(applied["draft"].is_null(), "applying consumes the draft");
    let event: Value = sqlx::query_scalar("SELECT facts FROM penfii.domain_events WHERE target_id=$1 AND event_kind='project.workflow_changed'").bind(project).fetch_one(&world.pool).await.unwrap();
    assert_eq!(event["version"], version + 1);
    assert_eq!(event["transitionsAdded"], 2);

    // The stored definition is what the status change enforces: Todo may only start work.
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "ed-1",
        json!({"title":"t","hierarchyKind":"TASK"}),
    )
    .await;
    let tid = ticket["id"].as_str().unwrap().to_owned();
    let (status, refused) = change_with(world, &tid, done, 1, json!({})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_not_allowed");

    // A second admin working from the old version is told so, with the latest definition.
    let (status, stale) = put_json(world, "POST", &format!("{base}/apply"), Some(apply)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");
    assert_eq!(stale["code"], "workflow_version_conflict");
    assert_eq!(stale["currentVersion"], version + 1);
    assert_eq!(stale["current"]["transitions"].as_array().unwrap().len(), 2);

    // Edit by id: ids are kept, names may swap, a removed transition is announced and needs acknowledgement.
    let current = applied["transitions"].as_array().unwrap().clone();
    let (start_id, finish_id) = (current[0]["id"].clone(), current[1]["id"].clone());
    let renamed = json!({"mode":"FLEXIBLE","expectedWorkflowVersion":version + 1,"acknowledgedWarnings":["transitions_removed","restriction_removed"],"transitions":[
        {"id":start_id,"name":"Finish","fromStatusId":todo,"toStatusId":doing}]});
    let (status, second) = put_json(world, "POST", &format!("{base}/apply"), Some(renamed)).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["transitions"][0]["id"], start_id);
    assert_eq!(second["transitions"][0]["name"], "Finish");
    let gone: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.workflow_transitions WHERE id=$1")
            .bind(finish_id.as_str().unwrap().parse::<Uuid>().unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(gone, 0);

    // CONTROLLED with a ticket sitting in a state that has no way out warns about it.
    let controlled = json!({"mode":"CONTROLLED","transitions":[{"id":start_id,"name":"Finish","fromStatusId":doing,"toStatusId":done}]});
    let (_, report) = put_json(world, "POST", &format!("{base}/validate"), Some(controlled)).await;
    let codes: Vec<&str> = report["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["code"].as_str().unwrap())
        .collect();
    assert!(
        codes.contains(&"mode_tightened") && codes.contains(&"states_without_exit"),
        "{codes:?}"
    );
}

/// Two applies from the same version: both wait for the Workflow's row lock held by the test; the
/// test releases it only when the database shows both waiting, so the order is the lock's, not a delay.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_applies_from_one_version_cannot_both_win(pool: PgPool) {
    use penfii_core::work::workflow_definition::{DraftBody, DraftTransition, apply};
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf race").await;
    let project: Uuid = project_id.parse().unwrap();
    let (todo, doing) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let version = workflow["version"].as_i64().unwrap();
    let body = |name: &str| DraftBody {
        mode: "FLEXIBLE".into(),
        transitions: vec![DraftTransition {
            id: None,
            name: name.into(),
            from_status_id: Some(todo),
            to_status_id: doing,
            type_ids: None,
            hierarchy_kinds: None,
            rules: vec![],
            position: None,
        }],
    };
    let mut holder = world.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.workflows WHERE project_id=$1 FOR UPDATE")
        .bind(project)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let owner = world.owner_id;
    let a = tokio::spawn({
        let pool = world.pool.clone();
        let body = body("First");
        async move {
            apply(
                &pool,
                owner,
                project,
                version,
                body,
                &["restriction_added".into()],
            )
            .await
        }
    });
    let b = tokio::spawn({
        let pool = world.pool.clone();
        let body = body("Second");
        async move {
            apply(
                &pool,
                owner,
                project,
                version,
                body,
                &["restriction_added".into()],
            )
            .await
        }
    });
    // Both are blocked on the row lock once two backends wait on a lock.
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR UPDATE%' AND query LIKE '%penfii.workflows%'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting >= 2 {
            break;
        }
        tokio::task::yield_now().await;
    }
    holder.rollback().await.unwrap();
    let results = [a.await.unwrap(), b.await.unwrap()];
    let won = results.iter().filter(|r| r.is_ok()).count();
    assert_eq!(won, 1, "exactly one apply wins: {results:?}");
    let lost = results.iter().find_map(|r| r.as_ref().err()).unwrap();
    match lost {
        penfii_core::CoreError::Conflict { code, .. } => {
            assert_eq!(*code, "workflow_version_conflict")
        }
        other => panic!("expected a version conflict, got {other:?}"),
    }
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.workflow_transitions WHERE project_id=$1")
            .bind(project)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(count, 1, "the loser wrote nothing");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn requester_rule_and_bulk_status_refusals_are_per_ticket_and_structured(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf bulk").await;
    let (todo, doing, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "DONE"),
    );
    let base = format!("/v1/projects/{project_id}/workflow");
    let version = workflow["version"].as_i64().unwrap();
    // Todo -> Doing needs an assignee; Todo -> Done is for the requester only.
    let def = json!({"mode":"FLEXIBLE","expectedWorkflowVersion":version,"acknowledgedWarnings":["restriction_added"],"transitions":[
        {"name":"Start","fromStatusId":todo,"toStatusId":doing,"rules":[{"kind":"INPUT","fields":["assignee"]}]},
        {"name":"Accept","fromStatusId":todo,"toStatusId":done,"rules":[{"kind":"REQUESTER"}]}]});
    let (status, applied) = put_json(world, "POST", &format!("{base}/apply"), Some(def)).await;
    assert_eq!(status, StatusCode::OK, "{applied}");
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "bulk-1",
        json!({"title":"t","hierarchyKind":"TASK"}),
    )
    .await;
    let tid = ticket["id"].as_str().unwrap().to_owned();
    let other = viewer_cookie(world, world.workspace_id, "wf-requester@penfii.test").await;
    let other_id = user_id_of(world, "wf-requester@penfii.test").await;
    grant(world, &project_id, other_id, "EDITOR").await;
    // The requester is the owner: another editor is refused by name, the owner passes.
    let (status, refused, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{tid}/commands/change-status"),
        Some(&other),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedRevision":1,"statusId":done})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(refused["code"], "transition_forbidden");
    // Bulk: a transition that needs input refuses the Ticket with its structured code.
    let (status, bulk) = put_json(
        world,
        "POST",
        &format!("/v1/workspaces/{}/tickets/bulk", world.workspace_id),
        Some(json!({"ticketIds":[tid],"change":{"type":"STATUS","statusId":doing}})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{bulk}");
    assert_eq!(bulk["failed"], 1, "{bulk}");
    assert_eq!(bulk["items"][0]["code"], "transition_input_required");
    let (status, done_by_owner) = change_with(world, &tid, done, 1, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{done_by_owner}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_definition_read_with_get_can_be_sent_back_to_validate_and_apply(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "wf roundtrip").await;
    let (todo, doing, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "DONE"),
    );
    let base = format!("/v1/projects/{project_id}/workflow");
    let first = json!({"mode":"FLEXIBLE","expectedWorkflowVersion":workflow["version"],"acknowledgedWarnings":["restriction_added"],"transitions":[
        {"name":"Start","fromStatusId":todo,"toStatusId":doing},{"name":"Finish","fromStatusId":doing,"toStatusId":done}]});
    let (status, applied) = put_json(world, "POST", &format!("{base}/apply"), Some(first)).await;
    assert_eq!(status, StatusCode::OK, "{applied}");
    // GET returns `position` and more; the same objects, edited, are accepted as they are.
    let (_, read) = put_json(world, "GET", &base, None).await;
    assert!(read["transitions"][0].get("position").is_some(), "{read}");
    let mut transitions = read["transitions"].as_array().unwrap().clone();
    transitions[1]["name"] = json!("Wrap up");
    let body = json!({"mode": read["mode"], "transitions": transitions});
    let (status, report) = put_json(
        world,
        "POST",
        &format!("{base}/validate"),
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["valid"], true, "{report}");
    let mut apply = body;
    apply["expectedWorkflowVersion"] = read["version"].clone();
    let (status, second) = put_json(world, "POST", &format!("{base}/apply"), Some(apply)).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["transitions"][1]["name"], "Wrap up");
    assert_eq!(
        second["transitions"][1]["id"], read["transitions"][1]["id"],
        "ids are kept"
    );
    assert_eq!(second["transitions"][1]["position"], 1);
    // And as a draft.
    let mut draft = json!({"mode": second["mode"], "transitions": second["transitions"]});
    draft["baseVersion"] = second["version"].clone();
    let (status, saved) = put_json(world, "PUT", &format!("{base}/draft"), Some(draft)).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
}
