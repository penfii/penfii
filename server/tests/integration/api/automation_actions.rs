//! Automation actions on the ticket's own text (PFI-069 #1): a field update can set or clear the description.

use super::{World, get_as, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_contracts::CreateAutomationRuleRequest;
use penfii_core::automation::{rules, runner};
use serde_json::{Value, json};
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

async fn rule_on_status(world: &World, project: &str, status: Uuid, params: Value) -> Uuid {
    rule_with_actions(
        world,
        project,
        status,
        json!([{"kind": "update_fields", "params": params}]),
    )
    .await
}

async fn rule_with_actions(world: &World, project: &str, status: Uuid, actions: Value) -> Uuid {
    let made = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: format!("Describe {status}"),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                            "filter": {"field": "status", "operator": "changedTo", "value": status}},
                "branches": [{"name": "", "actions": actions}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, made.summary.id)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(
        &world.pool,
        world.owner_id,
        made.summary.id,
        &validation.scope_hash,
    )
    .await
    .unwrap();
    made.summary.id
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

async fn to_status(world: &World, ticket: &str, status: Uuid) {
    let (_, now) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{ticket}")).await;
    penfii_core::work::change_status(
        &world.pool,
        world.owner_id,
        ticket.parse().unwrap(),
        now["revisionNo"].as_i64().unwrap(),
        status,
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_field_update_sets_and_clears_the_description(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Bodies").await;
    let doing = state(world, &project, "IN_PROGRESS").await;
    let done = state(world, &project, "DONE").await;
    rule_on_status(
        world,
        &project,
        doing,
        json!({"format": "markdown", "description": "**Checklist** for {{ticket.title}}\n\n- [ ] review"}),
    )
    .await;
    rule_on_status(world, &project, done, json!({"description": null})).await;
    let (status, made) = make_ticket(world, &project, "desc-1", json!({"title": "a_b*c"})).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id = made["id"].as_str().unwrap().to_string();

    to_status(world, &id, doing).await;
    settle(world).await;
    let (_, ticket) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    // A value filled into Markdown is escaped, so the title cannot add formatting.
    assert_eq!(
        ticket["descriptionMd"], "**Checklist** for a\\_b\\*c\n\n- [ ] review",
        "{ticket}"
    );
    let steps: Vec<String> =
        sqlx::query_scalar("SELECT state FROM penfii.automation_runs ORDER BY seq")
            .fetch_all(&world.pool)
            .await
            .unwrap();
    assert_eq!(steps, ["SUCCEEDED"]);

    to_status(world, &id, done).await;
    settle(world).await;
    let (_, ticket) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(ticket["descriptionMd"], "", "{ticket}");
}

/// A description in Markdown follows the same rule as every text an automation writes: it never mentions a person.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_markdown_description_update_may_not_mention_a_person(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Mentions").await;
    let made = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: "Mention".into(),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
                "branches": [{"name": "", "actions": [{"kind": "update_fields", "params": {
                    "format": "markdown",
                    "description": format!("Ask [@owner](penfii:user/{})", world.owner_id)}}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, made.summary.id)
        .await
        .unwrap();
    assert!(!validation.valid);
    assert!(
        validation
            .problems
            .iter()
            .any(|p| p.code == "mention_not_allowed"),
        "{:?}",
        validation.problems
    );
}

/// Every change of a ticket's project feed, in order: what an open board, Plan or status summary is told about.
async fn feed_after(world: &World, project: &str, after: i64) -> Vec<(i64, Uuid, i64, String)> {
    sqlx::query_as(
        "SELECT change_seq, ticket_id, ticket_revision_no, change_kind FROM penfii.project_ticket_changes
          WHERE project_id=$1::text::uuid AND change_seq > $2 ORDER BY change_seq",
    )
    .bind(project)
    .bind(after)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

/// PFI-073: an open board, the Plan and the status summary learn of a change from the notice the write broadcasts
/// right after its commit. A write through the API or MCP sends the notice of each project feed entry it made; a
/// rule's step made the same entries and told nobody, so an open page stayed as it was until it was reloaded.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_write_of_a_rule_tells_open_pages_like_the_same_write_by_hand(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Live").await;
    let doing = state(world, &project, "IN_PROGRESS").await;
    let done = state(world, &project, "DONE").await;
    rule_with_actions(
        world,
        &project,
        doing,
        json!([
            {"kind": "change_status", "params": {"statusId": done}},
            {"kind": "assign", "params": {"assigneeId": world.owner_id}},
            {"kind": "update_fields", "params": {"title": "renamed by the rule"}},
            {"kind": "comment", "params": {"text": "noted by the rule"}},
            {"kind": "create_subtask", "params": {"title": "made by the rule"}},
        ]),
    )
    .await;
    let (status, made) = make_ticket(world, &project, "live-1", json!({"title": "live"})).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id: Uuid = made["id"].as_str().unwrap().parse().unwrap();

    // The same kind of write by hand: its notice names its feed entry.
    let before = feed_after(world, &project, 0).await.last().unwrap().0;
    let (_, now) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    let (_, by_hand) = penfii_core::work::transition_ticket(
        &world.pool,
        world.owner_id,
        id,
        now["revisionNo"].as_i64().unwrap(),
        doing,
        &Default::default(),
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    let entry = feed_after(world, &project, before).await;
    assert_eq!(entry.len(), 1);
    assert_eq!(ticket_notices(by_hand), entry);

    // The rule's run, with the broadcast open pages listen to.
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let before = entry[0].0;
    let (changes, mut heard) = tokio::sync::broadcast::channel(64);
    runner::run_pending(&world.pool, Some(world.workspace_id), Some(&changes))
        .await
        .unwrap();
    let mut notices = Vec::new();
    while let Ok(notice) = heard.try_recv() {
        notices.push(notice);
    }
    let written = feed_after(world, &project, before).await;
    let kinds: Vec<&str> = written.iter().map(|w| w.3.as_str()).collect();
    // The status change, the assignee, the title, the comment and the new subtask (and its parent) all reached the feed.
    assert!(written.len() >= 5, "{kinds:?}");
    assert!(written.iter().any(|w| w.1 != id), "the subtask: {kinds:?}");
    assert_eq!(ticket_notices(notices), written, "{kinds:?}");
    let (_, ticket) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(ticket["statusId"], json!(done), "{ticket}");
}

fn ticket_notices(
    notices: impl IntoIterator<Item = penfii_core::ChangeNotice>,
) -> Vec<(i64, Uuid, i64, String)> {
    notices
        .into_iter()
        .filter_map(|notice| match notice {
            penfii_core::ChangeNotice::Ticket {
                change_seq,
                ticket_id,
                ticket_revision_no,
                change_kind,
                ..
            } => Some((change_seq, ticket_id, ticket_revision_no, change_kind)),
            _ => None,
        })
        .collect()
}
