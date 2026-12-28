//! Automation rule management (PFI-066/070): authority, drafts and versions, approval, and what a command
//! run inside an automation run records.

use super::{World, grant, invite_member, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_contracts::{
    AutomationRuleDetail, CreateAutomationRuleRequest, UpdateAutomationRuleRequest,
};
use penfii_core::CoreError;
use penfii_core::automation::rules;
use penfii_core::origin::{AutomationCall, within_automation};
use serde_json::{Value, json};
use uuid::Uuid;

fn definition(project: Option<&str>) -> Value {
    json!({
        "schema": 1,
        "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed"},
        "branches": [{"name": "note", "actions": [{"kind": "comment", "params": {"text": "moved to {{event.after.status}}"}}]}],
        "scope": {"projectIds": project.map(|p| vec![p]).unwrap_or_default(), "channelIds": []}
    })
}

pub(super) async fn make_rule(
    world: &World,
    actor: Uuid,
    project: &str,
    name: &str,
) -> AutomationRuleDetail {
    rules::create_rule(
        &world.pool,
        actor,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: name.into(),
            description: None,
            owner_user_id: None,
            definition: Some(definition(Some(project))),
        },
    )
    .await
    .unwrap()
}

async fn scope_hash(world: &World, actor: Uuid, rule: Uuid) -> String {
    let v = rules::validate_rule(&world.pool, actor, rule)
        .await
        .unwrap();
    assert!(v.valid, "{:?}", v.problems);
    v.scope_hash
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_goes_from_draft_to_an_approved_version(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Rules").await;
    let rule = make_rule(world, world.owner_id, &project, "Notify on status").await;
    assert_eq!(rule.summary.state, "DRAFT");
    assert_eq!(
        rule.summary.owner_user_id, world.owner_id,
        "the owner defaults to the caller"
    );
    assert!(rule.approval.is_none() && rule.active_version.is_none());
    // The server forces the project rule's scope to its own project.
    assert_eq!(rule.draft["scope"]["projectIds"], json!([project]));

    let hash = scope_hash(world, world.owner_id, rule.summary.id).await;
    // Activation needs the scope the approver has seen.
    let err = rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, "stale").await;
    assert!(matches!(
        err,
        Err(CoreError::Conflict {
            code: "scope_changed",
            ..
        })
    ));
    let active = rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    assert_eq!(active.summary.state, "ACTIVE");
    assert_eq!(active.summary.active_version_no, Some(1));
    assert_eq!(
        active.approval.as_ref().unwrap().approver_user_id,
        world.owner_id
    );
    assert_eq!(active.approval_valid, Some(true));
    assert!(!active.summary.has_unpublished_changes);

    // Editing the draft does not touch the active version.
    let edited = rules::update_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        UpdateAutomationRuleRequest {
            name: None,
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
                "branches": [{"actions": [{"kind": "archive"}]}]
            })),
            expected_draft_revision: Some(active.summary.draft_revision),
        },
    )
    .await
    .unwrap();
    assert!(edited.summary.has_unpublished_changes);
    assert_eq!(
        edited.active_version.as_ref().unwrap().definition["trigger"]["eventKind"],
        "ticket.status_changed"
    );
    assert_eq!(edited.summary.state, "ACTIVE");

    // A stale editor is refused and told the current revision.
    let stale = rules::update_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        UpdateAutomationRuleRequest {
            name: None,
            description: None,
            owner_user_id: None,
            definition: Some(definition(Some(&project))),
            expected_draft_revision: Some(active.summary.draft_revision),
        },
    )
    .await;
    assert!(matches!(
        stale,
        Err(CoreError::Conflict {
            code: "version_conflict",
            ..
        })
    ));

    // The second activation is version 2; the first stays readable.
    let hash = scope_hash(world, world.owner_id, rule.summary.id).await;
    let v2 = rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    assert_eq!(v2.summary.active_version_no, Some(2));
    let versions = rules::list_versions(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(
        versions.iter().map(|v| v.version_no).collect::<Vec<_>>(),
        vec![2, 1]
    );
    let approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.automation_approvals WHERE rule_id=$1")
            .bind(rule.summary.id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(approvals, 2);
    // The logical actor exists once, is not a member and cannot be one.
    let actor: Uuid =
        sqlx::query_scalar("SELECT user_id FROM penfii.automation_actors WHERE workspace_id=$1")
            .bind(world.workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let member: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.workspace_members WHERE user_id=$1")
            .bind(actor)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(member, 0);
    let join = sqlx::query("INSERT INTO penfii.workspace_members(workspace_id,user_id,role,state) VALUES($1,$2,'MEMBER','ACTIVE')")
        .bind(world.workspace_id)
        .bind(actor)
        .execute(&world.pool)
        .await;
    assert!(join.is_err(), "an automation actor cannot be a member");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn invalid_drafts_cannot_be_activated_and_say_why(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Rules").await;
    let rule = make_rule(world, world.owner_id, &project, "Broken").await;
    let patch = |definition: Value| UpdateAutomationRuleRequest {
        name: None,
        description: None,
        owner_user_id: None,
        definition: Some(definition),
        expected_draft_revision: None,
    };
    let mut revision = rule.summary.draft_revision;
    let mut bad = definition(Some(&project));
    bad["trigger"] = json!({"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "09:00"});
    bad["settings"] = json!({"timeZone": "Mars/Olympus"});
    let mut request = patch(bad);
    request.expected_draft_revision = Some(revision);
    revision += 1;
    rules::update_rule(&world.pool, world.owner_id, rule.summary.id, request)
        .await
        .unwrap();
    let v = rules::validate_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert!(!v.valid);
    assert!(
        v.problems.iter().any(|p| p.pointer == "/settings/timeZone"),
        "{:?}",
        v.problems
    );
    let err =
        rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &v.scope_hash).await;
    assert!(matches!(
        err,
        Err(CoreError::Conflict {
            code: "automation_invalid",
            ..
        })
    ));
    let detail = rules::get_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(detail.summary.state, "DRAFT", "nothing was activated");
    assert_eq!(detail.summary.draft_revision, revision);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn authority_follows_the_project_role(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project_a, _) = new_project(world, world.workspace_id, "Alpha").await;
    let (project_b, _) = new_project(world, world.workspace_id, "Bravo").await;
    let (admin_a, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (editor_a, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (outsider, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project_a, admin_a, "ADMIN").await;
    grant(world, &project_a, editor_a, "EDITOR").await;

    // An editor cannot manage rules; an outsider of a project cannot even see it (not found for hidden, forbidden for visible).
    let by_editor = rules::create_rule(
        &world.pool,
        editor_a,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project_a.parse().unwrap()),
            name: "x".into(),
            description: None,
            owner_user_id: None,
            definition: None,
        },
    )
    .await;
    assert!(
        matches!(by_editor, Err(CoreError::Forbidden(_))),
        "{by_editor:?}"
    );
    let by_outsider = rules::create_rule(
        &world.pool,
        outsider,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project_a.parse().unwrap()),
            name: "x".into(),
            description: None,
            owner_user_id: None,
            definition: None,
        },
    )
    .await;
    assert!(by_outsider.is_err());
    // A workspace rule needs a workspace admin.
    let ws_rule = rules::create_rule(
        &world.pool,
        admin_a,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "WORKSPACE".into(),
            project_id: None,
            name: "x".into(),
            description: None,
            owner_user_id: None,
            definition: None,
        },
    )
    .await;
    assert!(matches!(ws_rule, Err(CoreError::Forbidden(_))));

    // The project admin manages and activates a rule of their own project.
    let rule = make_rule(world, admin_a, &project_a, "Mine").await;
    let hash = scope_hash(world, admin_a, rule.summary.id).await;
    rules::activate_rule(&world.pool, admin_a, rule.summary.id, &hash)
        .await
        .unwrap();
    // …sees it in the list, while an editor and an outsider do not.
    let seen = rules::list_rules(&world.pool, admin_a, world.workspace_id, None, None, None)
        .await
        .unwrap();
    assert_eq!(seen.len(), 1);
    let seen = rules::list_rules(&world.pool, editor_a, world.workspace_id, None, None, None)
        .await
        .unwrap();
    assert!(seen.is_empty());
    assert!(
        rules::get_rule(&world.pool, editor_a, rule.summary.id)
            .await
            .is_err()
    );

    // A project admin cannot approve another project: a workspace rule over A and B is the owner's business,
    // and a project rule cannot reach B either (its scope is forced to A).
    let mut wide = definition(Some(&project_a));
    wide["scope"]["projectIds"] = json!([project_a, project_b]);
    let created = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "WORKSPACE".into(),
            project_id: None,
            name: "Both".into(),
            description: None,
            owner_user_id: None,
            definition: Some(wide),
        },
    )
    .await
    .unwrap();
    let hash = scope_hash(world, world.owner_id, created.summary.id).await;
    rules::activate_rule(&world.pool, world.owner_id, created.summary.id, &hash)
        .await
        .unwrap();
    let denied = rules::get_rule(&world.pool, admin_a, created.summary.id).await;
    assert!(matches!(denied, Err(CoreError::Forbidden(_))));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn losing_authority_invalidates_the_approval_and_reapproval_restores_it(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Rules").await;
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let rule = make_rule(world, admin, &project, "Approved by a project admin").await;
    let hash = scope_hash(world, admin, rule.summary.id).await;
    let active = rules::activate_rule(&world.pool, admin, rule.summary.id, &hash)
        .await
        .unwrap();
    assert_eq!(active.approval_valid, Some(true));

    // Demoted: the approval no longer holds. (The owner reads it; the rule row is untouched until the engine suspends it.)
    grant(world, &project, admin, "EDITOR").await;
    let read = rules::get_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(read.approval_valid, Some(false));

    // Only someone holding the authority now can approve again, and only the scope shown.
    let suspended_ids = rules::sweep_approvals(&world.pool, world.workspace_id, Some(admin))
        .await
        .unwrap();
    assert_eq!(suspended_ids, vec![rule.summary.id]);
    let suspended = rules::get_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(suspended.summary.state, "SUSPENDED");
    assert_eq!(
        suspended.summary.suspended_reason.as_deref(),
        Some("APPROVAL_LOST")
    );
    let by_demoted = rules::reapprove_rule(&world.pool, admin, rule.summary.id, &hash).await;
    assert!(
        by_demoted.is_err(),
        "the demoted admin cannot manage the rule any more"
    );
    let preview = rules::reapproval_preview(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert!(preview.valid);
    let again = rules::reapprove_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        &preview.scope_hash,
    )
    .await
    .unwrap();
    assert_eq!(again.summary.state, "ACTIVE");
    assert_eq!(
        again.summary.active_version_no,
        Some(1),
        "same version, new approval"
    );
    assert_eq!(again.approval.unwrap().approver_user_id, world.owner_id);
    assert_eq!(again.approval_valid, Some(true));
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT kind FROM penfii.automation_approvals WHERE rule_id=$1 ORDER BY approved_at",
    )
    .bind(rule.summary.id)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(kinds, vec!["ACTIVATION", "REAPPROVAL"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn disable_delete_and_restore_version(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Rules").await;
    let rule = make_rule(world, world.owner_id, &project, "Cycle").await;
    let hash = scope_hash(world, world.owner_id, rule.summary.id).await;
    rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    let off = rules::deactivate_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(off.summary.state, "DISABLED");
    let (event_kind,): (Option<String>,) =
        sqlx::query_as("SELECT event_kind FROM penfii.automation_rules WHERE id=$1")
            .bind(rule.summary.id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert!(
        event_kind.is_none(),
        "a disabled rule is not matched by events"
    );
    let on = rules::enable_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    assert_eq!(on.summary.state, "ACTIVE");
    let restored = rules::restore_version_as_draft(&world.pool, world.owner_id, rule.summary.id, 1)
        .await
        .unwrap();
    assert_eq!(restored.draft, restored.active_version.unwrap().definition);
    let copy = rules::duplicate_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(copy.summary.state, "DRAFT");
    assert_eq!(copy.summary.name, "Cycle (copy)");
    rules::delete_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert!(matches!(
        rules::get_rule(&world.pool, world.owner_id, rule.summary.id).await,
        Err(CoreError::NotFound)
    ));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn commands_in_an_automation_run_record_the_logical_actor(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Provenance").await;
    let (status, ticket) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "Observed"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket_id: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
    let (rule_id, run_id, trigger_by) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let rule = make_rule(world, world.owner_id, &project, "Provenance rule").await;
    let hash = scope_hash(world, world.owner_id, rule.summary.id).await;
    rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    let actor: Uuid =
        sqlx::query_scalar("SELECT user_id FROM penfii.automation_actors WHERE workspace_id=$1")
            .bind(world.workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let call = AutomationCall {
        rule_id,
        run_id,
        version_no: 3,
        approver_id: world.owner_id,
        actor_user_id: actor,
        triggered_by: Some(trigger_by),
        depth: 1,
        lineage: vec![rule_id],
    };
    within_automation(call, async {
        penfii_core::work::update_ticket(
            &world.pool,
            world.owner_id,
            ticket_id,
            1,
            penfii_core::work::TicketUpdate {
                title: Some("Retitled by a rule".into()),
                ..Default::default()
            },
            &Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();
        penfii_core::work::create_comment(
            &world.pool,
            world.owner_id,
            ticket_id,
            "noted".to_string(),
            &[],
            None,
        )
        .await
        .unwrap();
    })
    .await;

    // The event: logical actor, approver as initiator, lineage in the facts, command id = the run.
    type EventRow = (String, Option<Uuid>, Option<Uuid>, Uuid, Value);
    let events: Vec<EventRow> = sqlx::query_as(
        "SELECT actor_kind, actor_user_id, initiated_by_user_id, command_id, facts FROM penfii.domain_events
         WHERE target_id=$1 AND actor_kind='AUTOMATION' ORDER BY seq",
    )
    .bind(ticket_id)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(events.len(), 2, "{events:?}");
    for (_, actor_user, initiated_by, command, facts) in &events {
        assert_eq!(*actor_user, Some(actor));
        assert_eq!(*initiated_by, Some(world.owner_id));
        assert_eq!(*command, run_id);
        assert_eq!(facts["automationRuleId"], json!(rule_id));
        assert_eq!(facts["automationRunId"], json!(run_id));
        assert_eq!(facts["automationVersion"], 3);
        assert_eq!(facts["automationDepth"], 1);
        assert_eq!(facts["triggeredByUserId"], json!(trigger_by));
    }
    // Revision and activity name the logical actor too.
    let (kind, who, initiated): (String, Option<Uuid>, Option<Uuid>) = sqlx::query_as(
        "SELECT actor_kind, actor_user_id, initiated_by_user_id FROM penfii.ticket_revisions WHERE ticket_id=$1 AND revision_no=2",
    )
    .bind(ticket_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        (kind.as_str(), who, initiated),
        ("AUTOMATION", Some(actor), Some(world.owner_id))
    );
    let activity: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT actor_kind, actor_user_id FROM penfii.activity_entries WHERE ticket_id=$1 AND actor_kind='AUTOMATION'",
    )
    .bind(ticket_id)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(activity.len(), 2);
    assert!(activity.iter().all(|(_, a)| *a == Some(actor)));

    // The same commands outside a run are the person's own, unchanged.
    penfii_core::work::update_ticket(
        &world.pool,
        world.owner_id,
        ticket_id,
        2,
        penfii_core::work::TicketUpdate {
            title: Some("Retitled by a person".into()),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    let (kind, who): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT actor_kind, actor_user_id FROM penfii.ticket_revisions WHERE ticket_id=$1 AND revision_no=3",
    )
    .bind(ticket_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!((kind.as_str(), who), ("USER", Some(world.owner_id)));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rules_bound_to_a_transition_are_listed_and_suspended_when_it_is_removed(
    pool: sqlx::PgPool,
) {
    use penfii_core::work::automation_hooks::AutomationHooks;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Bound").await;
    let project_id: Uuid = project.parse().unwrap();
    let transition = Uuid::new_v4();
    let rule = make_rule(world, world.owner_id, &project, "After review").await;
    let mut bound = definition(Some(&project));
    bound["trigger"]["transitionId"] = json!(transition);
    rules::update_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        UpdateAutomationRuleRequest {
            name: None,
            description: None,
            owner_user_id: None,
            definition: Some(bound),
            expected_draft_revision: Some(rule.summary.draft_revision),
        },
    )
    .await
    .unwrap();
    let hooks = penfii_core::automation::hooks::Hooks;
    let mut conn = world.pool.acquire().await.unwrap();
    let listed = hooks
        .rules_for_transitions(&mut conn, project_id, world.owner_id, &[transition])
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (
            listed[0].rule_id,
            listed[0].transition_id,
            listed[0].status.as_str()
        ),
        (rule.summary.id, transition, "DRAFT")
    );
    // A person without rule authority sees none; another transition matches nothing.
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    assert!(
        hooks
            .rules_for_transitions(&mut conn, project_id, member, &[transition])
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        hooks
            .rules_for_transitions(&mut conn, project_id, world.owner_id, &[Uuid::new_v4()])
            .await
            .unwrap()
            .is_empty()
    );
    drop(conn);

    let hash = scope_hash(world, world.owner_id, rule.summary.id).await;
    rules::activate_rule(&world.pool, world.owner_id, rule.summary.id, &hash)
        .await
        .unwrap();
    let mut conn = world.pool.acquire().await.unwrap();
    hooks
        .transitions_removed(&mut conn, project_id, &[transition])
        .await
        .unwrap();
    drop(conn);
    let after = rules::get_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert_eq!(after.summary.state, "SUSPENDED");
    assert_eq!(
        after.summary.suspended_reason.as_deref(),
        Some("TRANSITION_REMOVED")
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_http_routes_manage_a_rule_end_to_end(pool: sqlx::PgPool) {
    use super::{call, get_as, post_as};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Http").await;
    let (_, outsider_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    let cookie = &world.owner_cookie;

    let (status, created) = post_as(
        world,
        cookie,
        "/v1/automation/rules",
        &Uuid::new_v4().to_string(),
        json!({"workspaceId": world.workspace_id, "scopeKind": "PROJECT", "projectId": project, "name": "Via HTTP", "definition": definition(Some(&project))}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["state"], "DRAFT");
    assert_eq!(created["draft"]["scope"]["projectIds"], json!([project]));

    // A member without authority gets not found/forbidden, never the rule.
    let (status, _) = get_as(
        world,
        &outsider_cookie,
        &format!("/v1/automation/rules/{id}"),
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{status}"
    );
    let (status, listed) = get_as(
        world,
        &outsider_cookie,
        &format!("/v1/workspaces/{}/automation/rules", world.workspace_id),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["rules"], json!([]));

    let (status, validation, _) = call(
        &world.app,
        "POST",
        &format!("/v1/automation/rules/{id}/validate"),
        Some(cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{validation}");
    assert_eq!(validation["valid"], true);
    let hash = validation["scopeHash"].as_str().unwrap().to_owned();

    let (status, refused) = post_as(
        world,
        cookie,
        &format!("/v1/automation/rules/{id}/activate"),
        "k1",
        json!({"confirmScopeHash": "stale"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "scope_changed");
    let (status, active) = post_as(
        world,
        cookie,
        &format!("/v1/automation/rules/{id}/activate"),
        "k2",
        json!({"confirmScopeHash": hash}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{active}");
    assert_eq!(
        (active["state"].as_str(), active["activeVersionNo"].as_i64()),
        (Some("ACTIVE"), Some(1))
    );
    assert_eq!(active["approval"]["approverUserId"], json!(world.owner_id));
    assert_eq!(active["approvalValid"], true);

    // Editing the draft leaves the active version alone and shows as unpublished changes.
    let (status, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/automation/rules/{id}"),
        Some(cookie),
        None,
        Some(json!({"definition": {"schema": 1}, "expectedDraftRevision": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    let (status, conflict, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/automation/rules/{id}"),
        Some(cookie),
        None,
        Some(json!({"definition": {"schema": 1}, "expectedDraftRevision": 1})),
    )
    .await;
    assert_eq!(
        (status, conflict["code"].as_str()),
        (StatusCode::CONFLICT, Some("version_conflict")),
        "{conflict}"
    );
    let (status, listed) = get_as(
        world,
        cookie,
        &format!(
            "/v1/workspaces/{}/automation/rules?state=ACTIVE&q=http",
            world.workspace_id
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["rules"].as_array().unwrap().len(), 1);
    assert_eq!(listed["rules"][0]["hasUnpublishedChanges"], true);
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/automation/rules/{id}"),
        Some(cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = get_as(world, cookie, &format!("/v1/automation/rules/{id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// PFI-066 #9: the owner answers for the rule, so only someone who may manage it can be its owner, and the picker
/// offers only those people.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_someone_who_may_manage_a_rule_can_own_it(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Owned").await;
    let (other, _) = new_project(world, world.workspace_id, "Elsewhere").await;
    let (lead, lead_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (editor, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (admin, _) = invite_member(world, world.workspace_id, "ADMIN").await;
    grant(world, &project, lead, "ADMIN").await;
    grant(world, &project, editor, "EDITOR").await;
    let request = |scope: &str, owner: Uuid| CreateAutomationRuleRequest {
        workspace_id: world.workspace_id,
        scope_kind: scope.into(),
        project_id: (scope == "PROJECT").then(|| project.parse().unwrap()),
        name: format!("Owned by {owner}"),
        description: None,
        owner_user_id: Some(owner),
        definition: None,
    };
    // A project admin and a workspace admin may own a project rule; an editor may not.
    for owner in [lead, admin, world.owner_id] {
        rules::create_rule(&world.pool, world.owner_id, request("PROJECT", owner))
            .await
            .unwrap();
    }
    let refused = rules::create_rule(&world.pool, world.owner_id, request("PROJECT", editor)).await;
    assert!(
        matches!(refused, Err(CoreError::Validation(_))),
        "{refused:?}"
    );
    // A rule over several projects is a workspace admin's, so the project admin cannot own one.
    let refused = rules::create_rule(&world.pool, world.owner_id, request("WORKSPACE", lead)).await;
    assert!(
        matches!(refused, Err(CoreError::Validation(_))),
        "{refused:?}"
    );
    rules::create_rule(&world.pool, world.owner_id, request("WORKSPACE", admin))
        .await
        .unwrap();
    // Handing a rule over follows the same rule.
    let rule = make_rule(world, world.owner_id, &project, "Hand over").await;
    let to_editor = rules::update_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        UpdateAutomationRuleRequest {
            name: None,
            description: None,
            owner_user_id: Some(editor),
            definition: None,
            expected_draft_revision: None,
        },
    )
    .await;
    assert!(
        matches!(to_editor, Err(CoreError::Validation(_))),
        "{to_editor:?}"
    );

    // The candidates: everyone who may own a project rule, none who may not.
    let ids = |body: &Value| -> Vec<Uuid> {
        body["people"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap().parse().unwrap())
            .collect()
    };
    let path = |project: Option<&str>| {
        format!(
            "/v1/workspaces/{}/automation/owner-candidates{}",
            world.workspace_id,
            project
                .map(|p| format!("?projectId={p}"))
                .unwrap_or_default()
        )
    };
    let (status, body) = super::get_as(world, &world.owner_cookie, &path(Some(&project))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let found = ids(&body);
    assert!(found.contains(&lead) && found.contains(&admin), "{body}");
    assert!(!found.contains(&editor), "{body}");
    let (_, body) = super::get_as(world, &world.owner_cookie, &path(Some(&other))).await;
    assert!(
        !ids(&body).contains(&lead),
        "an admin of another project is not offered: {body}"
    );
    let (_, body) = super::get_as(world, &world.owner_cookie, &path(None)).await;
    let found = ids(&body);
    assert!(found.contains(&admin) && !found.contains(&lead), "{body}");
    // Only someone who may manage such a rule asks.
    let (status, _) = super::get_as(world, &lead_cookie, &path(Some(&project))).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = super::get_as(world, &lead_cookie, &path(None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
