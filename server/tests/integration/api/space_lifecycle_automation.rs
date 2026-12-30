//! A rule never runs in an archived Project or one in the trash, and what was queued before is not made up for after
//! the Project is back (PFI-156). A rule that writes to a channel stops, with a reason of its own, when the channel is
//! archived or put in the trash (PFI-178).

use super::{World, get_as, grant, invite_member, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_contracts::{CreateAutomationRuleRequest, SpaceLifecycleRequest};
use penfii_core::automation::{rules, runner};
use penfii_core::space_lifecycle::{Action, channel_command, project_command};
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

async fn channel_lifecycle(world: &World, channel: Uuid, action: Action) {
    channel_command(
        &world.pool,
        world.owner_id,
        channel,
        action,
        &SpaceLifecycleRequest::default(),
        None,
    )
    .await
    .unwrap();
}

/// An active rule of `project` that posts a fixed text to `channel`, made and approved by `maker`.
async fn posting_rule(
    world: &World,
    maker: Uuid,
    owner: Option<Uuid>,
    project: &str,
    channel: Uuid,
) -> Uuid {
    let rule = rules::create_rule(
        &world.pool,
        maker,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: format!("Announce {}", Uuid::new_v4()),
            description: None,
            owner_user_id: owner,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "send_channel_message", "params": {"channelId": channel, "text": "Released"}}]}],
                "scope": {"projectIds": [project], "channelIds": [channel]},
                "settings": {"failureNotify": "OWNER_AND_APPROVER"}
            })),
        },
    )
    .await
    .unwrap()
    .summary
    .id;
    let validation = rules::validate_rule(&world.pool, maker, rule)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(&world.pool, maker, rule, &validation.scope_hash)
        .await
        .unwrap();
    rule
}

async fn posts_in(world: &World, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.messages WHERE conversation_id=$1")
        .bind(channel)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

async fn queue_an_event(world: &World, project: &str) {
    let (status, ticket) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": "Watched"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    settle(world).await;
    update_ticket(
        &world.pool,
        world.owner_id,
        ticket["id"].as_str().unwrap().parse().unwrap(),
        ticket["revisionNo"].as_i64().unwrap(),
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
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_whose_channel_is_archived_stops_with_its_own_reason_and_restoring_the_channel_changes_nothing(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Releases").await;
    // The rule's owner is a project admin who is not in the private channel: told that the rule stopped, but not the channel's name.
    let (admin, admin_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let channel = super::channel(world, world.workspace_id, "release-notice", "PRIVATE").await;
    let rule = posting_rule(world, world.owner_id, Some(admin), &project, channel).await;

    // An event is queued while the channel is open; the channel is archived before the run starts.
    queue_an_event(world, &project).await;
    channel_lifecycle(world, channel, Action::Archive).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await.last().unwrap(),
        &("CANCELED".to_string(), Some("target_archived".to_string())),
        "the run is cancelled, not blocked on the approver"
    );
    assert_eq!(posts_in(world, channel).await, 0);

    let owner_view = rules::get_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap()
        .summary;
    assert_eq!(owner_view.state, "SUSPENDED");
    assert_eq!(
        owner_view.suspended_reason.as_deref(),
        Some("TARGET_ARCHIVED")
    );
    let target = owner_view.suspended_target.expect("the channel is named");
    assert_eq!((target.kind.as_str(), target.id), ("CHANNEL", channel));
    assert_eq!(target.name.as_deref(), Some("release-notice"));
    let listed = rules::list_rules(&world.pool, admin, world.workspace_id, None, None, None)
        .await
        .unwrap();
    let admin_view = listed.iter().find(|r| r.id == rule).unwrap();
    assert_eq!(
        admin_view.suspended_reason.as_deref(),
        Some("TARGET_ARCHIVED")
    );
    let target = admin_view.suspended_target.as_ref().unwrap();
    assert_eq!(target.id, channel);
    assert_eq!(
        target.name, None,
        "a person who cannot read the channel is not told its name"
    );

    // The Inbox: both people get the item with the reason; only the one who may read the channel gets its name.
    settle(world).await;
    let workspace = world.workspace_id;
    let inbox = |who: String| async move {
        let (status, body) = get_as(
            world,
            &who,
            &format!("/v1/workspaces/{workspace}/inbox?limit=100"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["kind"] == "automation.rule_suspended")
            .map(|item| item["params"].clone())
    };
    let for_owner = inbox(world.owner_cookie.clone())
        .await
        .expect("the owner's item");
    assert_eq!(for_owner["reason"], "TARGET_ARCHIVED");
    assert_eq!(for_owner["ruleId"], rule.to_string());
    assert_eq!(for_owner["targetName"], "release-notice");
    let for_admin = inbox(admin_cookie).await.expect("the rule owner's item");
    assert_eq!(for_admin["reason"], "TARGET_ARCHIVED");
    assert!(
        for_admin.get("targetName").is_none(),
        "no name for someone who cannot read the channel: {for_admin}"
    );
    // PFI-360: the notice says the name the channel has now, not the one it had when the notice was made.
    let rename = async |name: &str| {
        sqlx::query("UPDATE penfii.channels SET name = $2 WHERE id = $1")
            .bind(channel)
            .bind(name)
            .execute(&world.pool)
            .await
            .unwrap();
    };
    rename("handover").await;
    let renamed = inbox(world.owner_cookie.clone())
        .await
        .expect("the owner's item");
    assert_eq!(renamed["targetName"], "handover");
    rename("release-notice").await;

    // Restoring the channel neither starts the rule nor sends anything: the rule waits for a person to approve it again.
    channel_lifecycle(world, channel, Action::Unarchive).await;
    let before = runs(world, rule).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(rules::sweep_all(&world.pool).await.unwrap(), 0);
    queue_an_event(world, &project).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await,
        before,
        "a suspended rule queues nothing"
    );
    assert_eq!(posts_in(world, channel).await, 0);
    let after = rules::get_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert_eq!(after.summary.state, "SUSPENDED");
    let preview = rules::reapproval_preview(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert!(preview.valid, "{:?}", preview.problems);
    let again = rules::reapprove_rule(&world.pool, world.owner_id, rule, &preview.scope_hash)
        .await
        .unwrap();
    assert_eq!(again.summary.state, "ACTIVE");
    assert!(
        again.summary.suspended_target.is_none(),
        "approving again clears the stop"
    );

    // Erasing the channel takes its name out of those notices too; they stay, with their reason.
    let line = format!(
        "{{\"kind\":\"channel\",\"id\":\"{channel}\",\"workspaceId\":\"{workspace}\",\"at\":\"2026-01-01T00:00:00Z\"}}"
    );
    let named = async || -> i64 {
        sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM penfii.domain_events WHERE facts::text LIKE '%release-notice%'
                        AND target_kind = 'AUTOMATION_RULE')
                  + (SELECT count(*) FROM penfii.event_recipients WHERE decision::text LIKE '%release-notice%')",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };
    assert_eq!(named().await, 2);
    penfii_core::erasure::operator::apply(&world.pool, &line, true)
        .await
        .unwrap();
    assert_eq!(named().await, 0);
    let kept = inbox(world.owner_cookie.clone())
        .await
        .expect("the notice stays");
    assert_eq!(kept["reason"], "TARGET_ARCHIVED");

    // As an earlier release left it, for `scrub-erased`.
    sqlx::query(
        "UPDATE penfii.domain_events SET facts = facts || '{\"targetChannelName\": \"release-notice\"}'
         WHERE event_kind = 'automation.rule_suspended'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE penfii.event_recipients SET decision = decision || '{\"targetName\": \"release-notice\"}'
         WHERE notification_kind = 'automation.rule_suspended' AND recipient_id = $1",
    )
    .bind(world.owner_id)
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(named().await, 2);
    penfii_core::erasure::operator::scrub(&world.pool, true)
        .await
        .unwrap();
    assert_eq!(named().await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_sweep_tells_a_closed_channel_from_a_lost_approval(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Sweep").await;
    let (approver, _) = invite_member(world, world.workspace_id, "ADMIN").await;
    let archived = super::channel(world, world.workspace_id, "archived-target", "PUBLIC").await;
    let trashed = super::channel(world, world.workspace_id, "trashed-target", "PUBLIC").await;
    let lost = super::channel(world, world.workspace_id, "lost-approval", "PUBLIC").await;
    let open = super::channel(world, world.workspace_id, "still-open", "PUBLIC").await;
    let r_archived = posting_rule(world, world.owner_id, None, &project, archived).await;
    let r_trashed = posting_rule(world, world.owner_id, None, &project, trashed).await;
    let r_lost = posting_rule(world, approver, None, &project, lost).await;
    let r_open = posting_rule(world, world.owner_id, None, &project, open).await;

    channel_lifecycle(world, archived, Action::Archive).await;
    channel_lifecycle(world, trashed, Action::Trash).await;
    // The approver is disabled and the channel is archived as well: losing the approval is the reason that needs a new approver.
    penfii_core::accounts::set_account_disabled(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        approver,
        true,
    )
    .await
    .unwrap();
    channel_lifecycle(world, lost, Action::Archive).await;
    assert_eq!(rules::sweep_all(&world.pool).await.unwrap(), 3);

    let state = |rule| async move {
        let view = rules::get_rule(&world.pool, world.owner_id, rule)
            .await
            .unwrap()
            .summary;
        (
            view.state,
            view.suspended_reason,
            view.suspended_target.map(|t| (t.id, t.name)),
        )
    };
    assert_eq!(
        state(r_archived).await,
        (
            "SUSPENDED".into(),
            Some("TARGET_ARCHIVED".into()),
            Some((archived, Some("archived-target".into())))
        )
    );
    assert_eq!(
        state(r_trashed).await,
        (
            "SUSPENDED".into(),
            Some("TARGET_ARCHIVED".into()),
            Some((trashed, None))
        ),
        "a channel in the trash is not named to anyone who cannot read it"
    );
    assert_eq!(
        state(r_lost).await,
        ("SUSPENDED".into(), Some("APPROVAL_LOST".into()), None)
    );
    assert_eq!(state(r_open).await, ("ACTIVE".into(), None, None));
}
