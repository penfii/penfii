//! Automation templates (PFI-072 #1, M28): every template makes a valid draft that is not active, and the cross-project,
//! sprint and recurring templates do what they say once a person activates them.

use super::{World, call, channel, make_ticket, new_project, post_as, workspace};
use axum::http::StatusCode;
use penfii_core::automation::{rules, runner, templates};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// Delivers the pending events to the consumers, then runs what they queued.
async fn settle(world: &World) {
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
}

async fn state(world: &World, project: &str, category: &str) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1::text::uuid AND category=$2 AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(project)
    .bind(category)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

async fn initial(world: &World, project: &str) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1::text::uuid AND is_initial AND retired_at IS NULL",
    )
    .bind(project)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

async fn from_template(
    world: &World,
    id: &str,
    project: &str,
    inputs: Value,
) -> Result<Uuid, penfii_core::CoreError> {
    templates::create_from_template(
        &world.pool,
        world.owner_id,
        id,
        world.workspace_id,
        project.parse().unwrap(),
        None,
        inputs.as_object().unwrap(),
    )
    .await
    .map(|made| made.summary.id)
}

/// Validates and activates a draft, as the person who reviewed it would.
async fn activate(world: &World, rule: Uuid) {
    let validation = rules::validate_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(&world.pool, world.owner_id, rule, &validation.scope_hash)
        .await
        .unwrap();
}

async fn ticket(world: &World, project: &str, title: &str) -> Value {
    let (status, made) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    made
}

async fn to_status(world: &World, ticket: &Value, status: Uuid) {
    penfii_core::work::change_status(
        &world.pool,
        world.owner_id,
        ticket["id"].as_str().unwrap().parse().unwrap(),
        ticket["revisionNo"].as_i64().unwrap(),
        status,
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
}

async fn definition_of(world: &World, rule: Uuid) -> Value {
    sqlx::query_scalar(
        "SELECT definition FROM penfii.automation_rule_versions WHERE rule_id=$1 AND kind='DRAFT'",
    )
    .bind(rule)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

/// The `{{…}}` places of a definition's texts, and the names of its variables.
fn places(definition: &Value) -> Vec<String> {
    fn walk(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::String(text) => out.extend(
                text.split("{{")
                    .skip(1)
                    .filter_map(|rest| rest.split_once("}}"))
                    .map(|(place, _)| place.to_string()),
            ),
            Value::Array(items) => items.iter().for_each(|item| walk(item, out)),
            Value::Object(map) => map.iter().for_each(|(key, item)| {
                if key == "name"
                    && let Value::String(name) = item
                {
                    out.push(format!("variable {name}"));
                }
                walk(item, out);
            }),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(definition, &mut out);
    out.sort();
    out
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_template_makes_a_valid_draft_that_is_not_active(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Tpl").await;
    let (other, _) = new_project(world, world.workspace_id, "Tpl other").await;
    let status: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 ORDER BY position LIMIT 1",
    )
    .bind(project.parse::<Uuid>().unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let channel = channel(world, world.workspace_id, "tpl-channel", "PUBLIC").await;
    let inputs = json!({"statusId": status, "assigneeId": world.owner_id, "channelId": channel,
                        "title": "Weekly check", "projectId": other});
    let catalog = templates::catalog();
    let ids: Vec<&str> = catalog.iter().map(|t| t.id.as_str()).collect();
    for wanted in [
        "recurring_task",
        "sprint_notice",
        "cross_project_move",
        "qa_mirror",
    ] {
        assert!(ids.contains(&wanted), "{wanted} missing from {ids:?}");
    }
    for template in &catalog {
        let made = templates::create_from_template(
            &world.pool,
            world.owner_id,
            &template.id,
            world.workspace_id,
            project.parse().unwrap(),
            None,
            inputs.as_object().unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(made.summary.state, "DRAFT", "{}", template.id);
        let validation = rules::validate_rule(&world.pool, world.owner_id, made.summary.id)
            .await
            .unwrap();
        assert!(
            validation.valid,
            "{}: {:?}",
            template.id, validation.problems
        );
    }
    // The same templates in Korean (PFI-358): valid, with the same `{{…}}` places and variable names as the English ones,
    // which are what a request without a language makes.
    for template in &catalog {
        let make = |locale: Option<&'static str>| {
            templates::create_from_template_with(
                &world.pool,
                world.owner_id,
                &template.id,
                world.workspace_id,
                project.parse().unwrap(),
                None,
                None,
                None,
                inputs.as_object().unwrap(),
                locale,
            )
        };
        let english = make(None).await.unwrap();
        let named_english = make(Some("en-US")).await.unwrap();
        let korean = make(Some("ko-KR")).await.unwrap();
        assert_eq!(english.summary.name, template.name);
        assert_eq!(english.summary.name, named_english.summary.name);
        assert_ne!(english.summary.name, korean.summary.name);
        let (en, ko) = (
            definition_of(world, english.summary.id).await,
            definition_of(world, korean.summary.id).await,
        );
        assert_eq!(en, definition_of(world, named_english.summary.id).await);
        assert_eq!(places(&en), places(&ko), "{}", template.id);
        let validation = rules::validate_rule(&world.pool, world.owner_id, korean.summary.id)
            .await
            .unwrap();
        assert!(
            validation.valid,
            "{}: {:?}",
            template.id, validation.problems
        );
    }
    assert!(
        templates::create_from_template_with(
            &world.pool,
            world.owner_id,
            "comment_when_done",
            world.workspace_id,
            project.parse().unwrap(),
            None,
            None,
            None,
            inputs.as_object().unwrap(),
            Some("fr-FR"),
        )
        .await
        .is_err()
    );
    // A required input that is missing is refused, and nothing is created.
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.automation_rules")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    for (id, partial) in [
        ("assign_on_status", json!({})),
        ("recurring_task", json!({"title": "  "})),
        ("cross_project_move", json!({"statusId": status})),
        ("qa_mirror", json!({"statusId": status})),
        ("sprint_notice", json!({})),
    ] {
        assert!(
            from_template(world, id, &project, partial).await.is_err(),
            "{id}"
        );
    }
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.automation_rules")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(before, after);
}

/// The cross-project templates never point at the rule's own project or a project of another workspace.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn cross_project_templates_need_another_project_of_the_workspace(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Here").await;
    let elsewhere = workspace(world, "Elsewhere").await;
    let (foreign, _) = new_project(world, elsewhere, "Away").await;
    let status = initial(world, &project).await;
    for id in ["cross_project_move", "qa_mirror"] {
        let own = from_template(
            world,
            id,
            &project,
            json!({"statusId": status, "projectId": project}),
        )
        .await;
        assert!(
            matches!(own, Err(penfii_core::CoreError::Validation(_))),
            "{id}: {own:?}"
        );
        let away = from_template(
            world,
            id,
            &project,
            json!({"statusId": status, "projectId": foreign}),
        )
        .await;
        assert!(
            matches!(away, Err(penfii_core::CoreError::Validation(_))),
            "{id}: {away:?}"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_qa_mirror_and_move_templates_act_at_the_chosen_status(pool: PgPool) {
    let world = &World::new(pool).await;
    let (dev, _) = new_project(world, world.workspace_id, "Dev").await;
    let (qa, _) = new_project(world, world.workspace_id, "QA").await;
    let (ops, _) = new_project(world, world.workspace_id, "Ops").await;
    let doing = state(world, &dev, "IN_PROGRESS").await;
    let done = state(world, &dev, "DONE").await;
    let mirror_rule = from_template(
        world,
        "qa_mirror",
        &dev,
        json!({"statusId": doing, "projectId": qa}),
    )
    .await
    .unwrap();
    // The Mirror goes to the first column of the QA board, looked up when the draft was made.
    let mirror_def = definition_of(world, mirror_rule).await;
    assert_eq!(
        mirror_def["branches"][0]["actions"][0]["params"]["statusId"],
        json!(initial(world, &qa).await)
    );
    activate(world, mirror_rule).await;
    let move_rule = from_template(
        world,
        "cross_project_move",
        &dev,
        json!({"statusId": done, "projectId": ops}),
    )
    .await
    .unwrap();
    activate(world, move_rule).await;

    let tested = ticket(world, &dev, "Needs QA").await;
    to_status(world, &tested, doing).await;
    settle(world).await;
    let placed: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT project_id, status_id FROM penfii.ticket_mirrors WHERE ticket_id=$1::text::uuid",
    )
    .bind(tested["id"].as_str().unwrap())
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(placed, [(qa.parse().unwrap(), initial(world, &qa).await)]);
    let stays: Uuid =
        sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1::text::uuid")
            .bind(tested["id"].as_str().unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(stays.to_string(), dev, "the Mirror moves nothing");

    let shipped = ticket(world, &dev, "Ship it").await;
    to_status(world, &shipped, done).await;
    settle(world).await;
    let moved: Uuid =
        sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1::text::uuid")
            .bind(shipped["id"].as_str().unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(moved.to_string(), ops);
    let states: Vec<String> = sqlx::query_scalar(
        "SELECT state FROM penfii.automation_runs WHERE rule_id = ANY($1) ORDER BY seq",
    )
    .bind(vec![mirror_rule, move_rule])
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(states, ["SUCCEEDED", "SUCCEEDED"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_sprint_notice_posts_when_a_sprint_starts(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Sprinting").await;
    // A channel of the project: inside the scope, so no disclosure approval is needed.
    let (status, room, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "sprint-news", "visibility": "PUBLIC", "projectId": project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{room}");
    let room: Uuid = room["id"].as_str().unwrap().parse().unwrap();
    let rule = from_template(world, "sprint_notice", &project, json!({"channelId": room}))
        .await
        .unwrap();
    assert_eq!(
        definition_of(world, rule).await["trigger"]["eventKind"],
        "sprint.started"
    );
    activate(world, rule).await;
    let (status, sprint) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/sprints"),
        &Uuid::new_v4().to_string(),
        json!({"name": "Sprint 1", "startsOn": "2026-12-14", "endsOn": "2026-12-25"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sprint}");
    let (status, started) = post_as(
        world,
        &world.owner_cookie,
        &format!(
            "/v1/sprints/{}/commands/start",
            sprint["id"].as_str().unwrap()
        ),
        &Uuid::new_v4().to_string(),
        json!({"expectedVersion": sprint["version"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    settle(world).await;
    let posted: Vec<String> = sqlx::query_scalar(
        "SELECT body_md FROM penfii.messages WHERE conversation_id=$1 ORDER BY created_at",
    )
    .bind(room)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(posted.len(), 1, "{posted:?}");
    assert!(posted[0].contains("sprint has started"), "{posted:?}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_recurring_task_creates_the_chosen_task_every_monday(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Routine").await;
    let rule = from_template(
        world,
        "recurring_task",
        &project,
        json!({"title": "Check the backups", "assigneeId": world.owner_id, "timeZone": "Asia/Seoul"}),
    )
    .await
    .unwrap();
    let definition = definition_of(world, rule).await;
    assert_eq!(
        definition["trigger"],
        json!({"kind": "SCHEDULE", "every": {"kind": "WEEKLY", "days": [1]}, "time": "09:00"})
    );
    assert_eq!(definition["settings"]["timeZone"], "Asia/Seoul");
    let action = &definition["branches"][0]["actions"][0];
    assert_eq!(action["kind"], "create_ticket");
    assert_eq!(action["params"]["title"], "Check the backups");
    assert_eq!(action["params"]["assigneeId"], json!(world.owner_id));
    assert_eq!(action["params"]["projectId"], json!(project));
    // Without a person it assigns nobody.
    let unassigned = from_template(
        world,
        "recurring_task",
        &project,
        json!({"title": "Water the plants"}),
    )
    .await
    .unwrap();
    let definition = definition_of(world, unassigned).await;
    assert!(
        definition["branches"][0]["actions"][0]["params"]
            .get("assigneeId")
            .is_none()
    );
    assert_eq!(definition["settings"]["timeZone"], "UTC");
}
