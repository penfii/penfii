//! A rule never runs in an archived Project or one in the trash, and what was queued before is not made up for after
//! the Project is back (PFI-156).

use super::{World, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_contracts::{CreateAutomationRuleRequest, SpaceLifecycleRequest};
use penfii_core::automation::{rules, runner};
use penfii_core::space_lifecycle::{Action, project_command};
use penfii_core::work::{TicketUpdate, update_ticket};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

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

async fn runs(world: &World, rule: Uuid) -> Vec<(String, Option<String>)> {
    sqlx::query_as(
        "SELECT state, state_reason FROM penfii.automation_runs WHERE rule_id=$1 ORDER BY seq",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

async fn lifecycle(world: &World, project: Uuid, action: Action) {
    project_command(
        &world.pool,
        world.owner_id,
        project,
        action,
        &SpaceLifecycleRequest::default(),
        None,
    )
    .await
    .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn queued_runs_of_a_closed_project_are_canceled_and_not_started_when_it_is_back(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Closing").await;
    let project_id: Uuid = project.parse().unwrap();
    let rule = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project_id),
            name: format!("rule-{}", Uuid::new_v4()),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen"}}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap()
    .summary
    .id;
    let validation = rules::validate_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(&world.pool, world.owner_id, rule, &validation.scope_hash)
        .await
        .unwrap();
    let (status, ticket) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "Watched"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket_id: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
    let revision = ticket["revisionNo"].as_i64().unwrap();
    settle(world).await;
    let before = runs(world, rule).await.len();

    // An event is queued while the Project is open; then it is archived before the run starts.
    update_ticket(
        &world.pool,
        world.owner_id,
        ticket_id,
        revision,
        TicketUpdate {
            title: Some("Changed".into()),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    lifecycle(world, project_id, Action::Archive).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let after = runs(world, rule).await;
    assert_eq!(after.len(), before + 1, "{after:?}");
    assert_eq!(
        after.last().unwrap(),
        &("CANCELED".to_string(), Some("project_archived".to_string()))
    );
    // Back again: the canceled run is not started, and nothing else is queued.
    lifecycle(world, project_id, Action::Unarchive).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, after);
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        comments, 0,
        "the canceled run never commented, not even after the unarchive"
    );
}
