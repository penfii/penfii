//! Automation engine (PFI-067/068/069/070): events become runs, runs execute as the approver, and what they
//! write records the logical actor.

use super::{World, get_as, grant, invite_member, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_contracts::CreateAutomationRuleRequest;
use penfii_core::CoreError;
use penfii_core::automation::{rules, runner};
use penfii_core::work::{TicketUpdate, update_ticket};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) async fn active_rule(world: &World, project: &str, definition: Value) -> Uuid {
    let rule = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: format!("rule-{}", Uuid::new_v4()),
            description: None,
            owner_user_id: None,
            definition: Some(definition),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        &validation.scope_hash,
    )
    .await
    .unwrap();
    rule.summary.id
}

/// A workspace rule: its scope may name several projects (an admin approves it).
async fn active_workspace_rule(world: &World, definition: Value) -> Uuid {
    let rule = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "WORKSPACE".into(),
            project_id: None,
            name: format!("rule-{}", Uuid::new_v4()),
            description: None,
            owner_user_id: None,
            definition: Some(definition),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, rule.summary.id)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(
        &world.pool,
        world.owner_id,
        rule.summary.id,
        &validation.scope_hash,
    )
    .await
    .unwrap();
    rule.summary.id
}

pub(super) async fn ticket_in(world: &World, project: &str, title: &str) -> (Uuid, i64) {
    let (status, ticket) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    (
        ticket["id"].as_str().unwrap().parse().unwrap(),
        ticket["revisionNo"].as_i64().unwrap(),
    )
}

pub(super) async fn retitle(world: &World, ticket: Uuid, revision: i64, title: &str) -> i64 {
    let (done, _) = update_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        TicketUpdate {
            title: Some(title.into()),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    done.revision_no
}

async fn prioritise(world: &World, ticket: Uuid, revision: i64, priority: &str) -> i64 {
    let (done, _) = update_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        TicketUpdate {
            priority: Some(Some(priority.into())),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    done.revision_no
}

/// Delivers the pending events to the consumers, then runs what they queued.
pub(super) async fn settle(world: &World) -> usize {
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap()
}

pub(super) async fn runs(world: &World, rule: Uuid) -> Vec<(String, Option<String>)> {
    sqlx::query_as(
        "SELECT state, state_reason FROM penfii.automation_runs WHERE rule_id=$1 ORDER BY seq",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_event_runs_the_matching_branch_as_the_approver_and_records_the_logical_actor(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Engine").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branchMode": "IF_ELSE",
            "branches": [
                {"name": "escalate", "when": {"field": "priority", "operator": "is", "value": "HIGH"},
                 "actions": [
                    {"kind": "comment", "params": {"text": "Escalated {{ticket.key}} by {{actor.name}}"}},
                    {"kind": "assign", "params": {"assigneeId": "{{actor.id}}"}}]},
                {"name": "other", "else": true, "actions": [{"kind": "unassign"}]}
            ],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Watched").await;

    // A change that is not to HIGH does not queue anything (the trigger's filter).
    let revision = retitle(world, ticket, revision, "Watched again").await;
    settle(world).await;
    assert!(runs(world, rule).await.is_empty());

    prioritise(world, ticket, revision, "HIGH").await;
    assert_eq!(settle(world).await, 1);
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);

    let steps: Vec<(i32, String, String)> = sqlx::query_as(
        "SELECT s.step_no, s.action_kind, s.state FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        steps,
        vec![
            (1, "comment".into(), "SUCCEEDED".into()),
            (2, "assign".into(), "SUCCEEDED".into())
        ]
    );
    let actor: Uuid =
        sqlx::query_scalar("SELECT user_id FROM penfii.automation_actors WHERE workspace_id=$1")
            .bind(world.workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let (author, body): (Uuid, String) =
        sqlx::query_as("SELECT author_id, body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        author, actor,
        "the comment is authored by Penfii Automation"
    );
    assert!(
        body.to_string().contains("Escalated ") && !body.to_string().contains("{{"),
        "{body}"
    );
    let assignee: Option<Uuid> =
        sqlx::query_scalar("SELECT assignee_id FROM penfii.tickets WHERE id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        assignee,
        Some(world.owner_id),
        "the person who caused the event, from {{actor.id}}"
    );
    let kinds: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT actor_kind, initiated_by_user_id FROM penfii.domain_events WHERE target_id=$1 AND actor_kind='AUTOMATION' ORDER BY seq",
    )
    .bind(ticket)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert!(!kinds.is_empty() && kinds.iter().all(|(_, by)| *by == Some(world.owner_id)));

    // What the rule wrote does not start the rule again (chaining is off), and delivering twice queues nothing.
    settle(world).await;
    settle(world).await;
    assert_eq!(runs(world, rule).await.len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_transition_comment_written_by_a_rule_is_plain_text_from_penfii_automation(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Engine transitions").await;
    let (todo, done) = (
        status_of(world, &project, "NOT_STARTED").await,
        status_of(world, &project, "DONE").await,
    );
    sqlx::query("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) VALUES($1,$2,$3,'Finish',$4)")
        .bind(project.parse::<Uuid>().unwrap()).bind(todo).bind(done).bind(json!([{"kind":"INPUT","comment":true}]))
        .execute(&world.pool).await.unwrap();
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branches": [{"actions": [{"kind": "change_status",
                "params": {"statusId": done.to_string(), "comment": "closed *by* the rule"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Closed by a rule").await;
    prioritise(world, ticket, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);
    let actor: Uuid =
        sqlx::query_scalar("SELECT user_id FROM penfii.automation_actors WHERE workspace_id=$1")
            .bind(world.workspace_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let (author, body): (Uuid, String) =
        sqlx::query_as("SELECT author_id, body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        author, actor,
        "the transition comment is authored by Penfii Automation"
    );
    assert_eq!(
        body, "closed \\*by\\* the rule",
        "the action's comment is plain text"
    );
    let kind: String = sqlx::query_scalar("SELECT actor_kind FROM penfii.activity_entries WHERE ticket_id=$1 AND activity_kind='ticket.commented'")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(kind, "AUTOMATION");
    assert_eq!(category_of(world, ticket).await, "DONE");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_event_filter_counts_today_in_the_rules_time_zone(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Zoned").await;
    let utc_today: chrono::NaiveDate =
        sqlx::query_scalar("SELECT (now() AT TIME ZONE 'UTC')::date")
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let hour: i32 = sqlx::query_scalar("SELECT extract(hour FROM now() AT TIME ZONE 'UTC')::int")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    // A zone whose date is not UTC's at this hour: 14 hours ahead, or 12 hours behind. A Ticket due on the UTC day
    // is then overdue only in the first, and one due the day before is overdue in UTC but not in the second.
    let (zone, due, overdue_there) = if hour >= 11 {
        ("Pacific/Kiritimati", utc_today, true)
    } else {
        ("Etc/GMT+12", utc_today.pred_opt().unwrap(), false)
    };
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "dueOn", "operator": "overdue"}},
            "settings": {"timeZone": zone},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "late"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Due").await;
    update_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        TicketUpdate {
            due_on: Some(Some(due)),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;
    assert_eq!(
        runs(world, rule).await.len(),
        usize::from(overdue_there),
        "due {due}, {zone}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_timestamp_is_compared_as_the_day_it_falls_on_in_the_rules_zone(pool: PgPool) {
    use penfii_core::automation::{eval, history, schedule};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Instants").await;
    let second = json!({"field": "plannedStart", "operator": "on", "value": "2026-11-02"});
    let comment = json!([{"kind": "comment", "params": {"text": "on the day"}}]);
    let event = |zone: Value| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated", "filter": second},
            "settings": {"timeZone": zone},
            "branches": [{"when": second, "actions": comment}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let seoul = active_rule(world, &project, event(json!("Asia/Seoul"))).await;
    let utc = active_rule(world, &project, event(Value::Null)).await;
    let daily = active_rule(
        world,
        &project,
        json!({"schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00", "targetFilter": second},
            "settings": {"timeZone": "Asia/Seoul"},
            "search": {"limit": 5, "filter": second},
            "branches": [{"when": second, "actions":
                [{"kind": "comment", "params": {"text": "{{search.count}} on the day"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}}),
    )
    .await;
    // The first pass only starts looking: activation does not backfill.
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();

    // 08:30 and 23:30 on 2 November in Seoul: the first is still 1 November in UTC, the second is not.
    let mut planned = Vec::new();
    for (title, at) in [
        ("Morning", "2026-11-01T23:30:00Z"),
        ("Night", "2026-11-02T14:30:00Z"),
    ] {
        let (ticket, revision) = ticket_in(world, &project, title).await;
        update_ticket(
            &world.pool,
            world.owner_id,
            ticket,
            revision,
            TicketUpdate {
                schedule: Some(Some(penfii_core::work::plan_fields::ScheduleInput {
                    planned_start_at: Some(at.parse().unwrap()),
                    duration_minutes: Some(60),
                    is_schedule_milestone: false,
                })),
                ..Default::default()
            },
            &Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();
        planned.push(ticket);
    }
    let preview = history::preview(&world.pool, world.owner_id, seoul, Some(planned[0]), None)
        .await
        .unwrap();
    assert_eq!(preview.outcome, "WOULD_RUN");
    let preview = history::preview(&world.pool, world.owner_id, utc, Some(planned[0]), None)
        .await
        .unwrap();
    assert_eq!(preview.outcome, "NO_MATCH");

    settle(world).await;
    let succeeded = |n: usize| vec![("SUCCEEDED".to_string(), None::<String>); n];
    assert_eq!(runs(world, seoul).await, succeeded(2));
    assert_eq!(runs(world, utc).await, succeeded(1));

    rewind(world, daily, 1).await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let said: Vec<i64> = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id = ANY($1) AND body_md = '2 on the day' GROUP BY ticket_id",
    )
    .bind(&planned)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(said, vec![1, 1], "the scan and the search take both");

    // Both sides of a change of the clocks: New York is 5 hours behind UTC on 13 March 2027 and 4 on 15 March.
    let condition: penfii_core::automation::definition::Condition = serde_json::from_value(
        json!({"field": "createdAt", "operator": "before", "value": "2027-01-01"}),
    )
    .unwrap();
    let view = |at: &str| json!({"createdAt": at}).as_object().unwrap().clone();
    let (winter, summer) = (view("2027-03-14T04:30:00Z"), view("2027-03-15T04:30:00Z"));
    let none = Default::default();
    let days = eval::days_of(
        &world.pool,
        "America/New_York",
        &[&condition],
        &[&winter, &summer],
        &none,
    )
    .await
    .unwrap();
    let day = |at: &str| days[&at.parse::<chrono::DateTime<chrono::Utc>>().unwrap()].to_string();
    assert_eq!(day("2027-03-14T04:30:00Z"), "2027-03-13");
    assert_eq!(day("2027-03-15T04:30:00Z"), "2027-03-15");

    // A condition without such a field asks nothing: even a closed pool answers.
    let plain: penfii_core::automation::definition::Condition = serde_json::from_value(
        json!({"field": "dueOn", "operator": "before", "value": "2027-01-01"}),
    )
    .unwrap();
    world.pool.close().await;
    // Nor does one whose instants are already known (the schedule scan asks for a page at once).
    let mut known = days.clone();
    let views = [&winter, &summer];
    eval::add_days(
        &world.pool,
        "America/New_York",
        &[&condition],
        &views,
        &none,
        &mut known,
    )
    .await
    .unwrap();
    let asked = eval::days_of(&world.pool, "UTC", &[&plain], &[&winter], &none).await;
    assert!(asked.unwrap().is_empty());
    assert!(
        eval::days_of(&world.pool, "UTC", &[&condition], &[&winter], &none)
            .await
            .is_err()
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trigger_filter_judges_the_ticket_when_the_event_records_no_values(pool: PgPool) {
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Quiet events").await;
    let comment = json!([{"kind": "update_fields", "params": {"priority": "LOW"}}]);
    let rule = |kind: &str, filter: Value| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": kind, "filter": filter},
            "branches": [{"actions": comment}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let high = json!({"field": "priority", "operator": "is", "value": "HIGH"});
    let not_high = json!({"field": "priority", "operator": "isNot", "value": "HIGH"});
    let changed = json!({"field": "priority", "operator": "changed"});
    // Events never record when a ticket was created.
    let fresh = json!({"field": "createdAt", "operator": "lastDays", "value": 1});
    let takes = active_rule(world, &project, rule("ticket.commented", high)).await;
    let leaves = active_rule(world, &project, rule("ticket.commented", not_high)).await;
    let still = active_rule(world, &project, rule("ticket.commented", changed)).await;
    let archived = active_rule(
        world,
        &project,
        rule(
            "ticket.archived",
            json!({"field": "priority", "operator": "is", "value": "HIGH"}),
        ),
    )
    .await;
    let young = active_rule(world, &project, rule("ticket.commented", fresh)).await;
    let (ticket, revision) = ticket_in(world, &project, "Quiet").await;
    prioritise(world, ticket, revision, "HIGH").await;
    penfii_core::work::create_comment(
        &world.pool,
        world.owner_id,
        ticket,
        "hello".to_string(),
        &[],
        None,
    )
    .await
    .unwrap();
    settle(world).await;
    let states = |rows: Vec<(String, Option<String>)>| rows.len();
    assert_eq!(states(runs(world, takes).await), 1);
    assert_eq!(states(runs(world, leaves).await), 0);
    assert_eq!(states(runs(world, still).await), 0);
    assert_eq!(states(runs(world, young).await), 1);

    let (other, revision) = ticket_in(world, &project, "Gone").await;
    prioritise(world, other, revision, "HIGH").await;
    penfii_core::work::ticket_lifecycle::archive_ticket(&world.pool, world.owner_id, other)
        .await
        .unwrap();
    settle(world).await;
    assert_eq!(states(runs(world, archived).await), 1);

    // The preview of a schedule says when the scan would not take the ticket at all.
    let daily = active_rule(
        world,
        &project,
        json!({"schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00",
                "targetFilter": {"field": "title", "operator": "equals", "value": "Gone"}},
            "settings": {"timeZone": "UTC"},
            "branches": [{"actions": comment}],
            "scope": {"projectIds": [project], "channelIds": []}}),
    )
    .await;
    let preview = history::preview(&world.pool, world.owner_id, daily, Some(ticket), None)
        .await
        .unwrap();
    assert_eq!(
        (preview.outcome.as_str(), preview.note_code.as_deref()),
        ("NO_MATCH", Some("not_a_target"))
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trigger_filter_tells_nothing_of_a_ticket_the_approver_may_not_read(pool: PgPool) {
    use penfii_core::automation::rules as r;
    use penfii_core::planning::Placement;
    use penfii_core::work::mirror::{MirrorAdd, add_mirror};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Guarded").await;
    let (elsewhere, _) = new_project(world, world.workspace_id, "Elsewhere").await;
    let private = super::channel(world, world.workspace_id, "guard-room", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(private)
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    // The other approver is an admin of the Project who is not in the private channel.
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let definition = |kind: &str, filter: Option<Value>, project: &str| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": kind, "filter": filter},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let secret = || Some(json!({"field": "title", "operator": "contains", "value": "secret"}));
    let not_secret =
        || Some(json!({"field": "title", "operator": "notContains", "value": "secret"}));
    let by_admin = async |definition: Value| {
        let made = r::create_rule(
            &world.pool,
            admin,
            CreateAutomationRuleRequest {
                workspace_id: world.workspace_id,
                scope_kind: "PROJECT".into(),
                project_id: Some(project.parse().unwrap()),
                name: format!("admin-{}", Uuid::new_v4()),
                description: None,
                owner_user_id: None,
                definition: Some(definition),
            },
        )
        .await
        .unwrap();
        let hash = r::validate_rule(&world.pool, admin, made.summary.id)
            .await
            .unwrap()
            .scope_hash;
        r::activate_rule(&world.pool, admin, made.summary.id, &hash)
            .await
            .unwrap();
        made.summary.id
    };
    // The owner's rule comes first, so that what is read for it is there when the admin's rules are matched.
    let owners = active_rule(
        world,
        &project,
        definition("ticket.commented", secret(), &project),
    )
    .await;
    let admins = by_admin(definition("ticket.commented", secret(), &project)).await;
    let negative = by_admin(definition("ticket.commented", not_secret(), &project)).await;
    let recorded = by_admin(definition("ticket.updated", secret(), &project)).await;
    let unfiltered = by_admin(definition("ticket.commented", None, &project)).await;
    let mirrored = active_rule(
        world,
        &elsewhere,
        definition("ticket.mirror_added", secret(), &elsewhere),
    )
    .await;
    let mirrored_unfiltered = active_rule(
        world,
        &elsewhere,
        definition("ticket.mirror_added", None, &elsewhere),
    )
    .await;

    let comment = async |ticket: Uuid| {
        penfii_core::work::create_comment(
            &world.pool,
            world.owner_id,
            ticket,
            "note".to_string(),
            &[],
            None,
        )
        .await
        .unwrap();
        settle(world).await;
    };
    let (ticket, revision) = ticket_in(world, &project, "secret plan").await;
    // While the admin may read it, the admin's rule starts.
    comment(ticket).await;
    assert_eq!(runs(world, admins).await.len(), 1);

    // It moves into the private channel: the admin lost access.
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(ticket)
        .bind(private)
        .execute(&world.pool)
        .await
        .unwrap();
    comment(ticket).await;
    prioritise(world, ticket, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(runs(world, owners).await.len(), 2);
    assert_eq!(runs(world, admins).await.len(), 1);
    assert_eq!(runs(world, negative).await.len(), 0);
    assert_eq!(runs(world, recorded).await.len(), 0);
    // A rule without a filter says only that something happened, as before; it keeps no values.
    assert_eq!(
        runs(world, unfiltered).await.last().unwrap(),
        &("SKIPPED".to_string(), Some("target_hidden".to_string()))
    );
    let kept: Vec<Value> = sqlx::query_scalar(
        "SELECT context->'after' FROM penfii.automation_runs WHERE rule_id=$1 ORDER BY created_at",
    )
    .bind(unfiltered)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert!(kept[0].is_object() && kept[1].is_null(), "{kept:?}");

    // A mirror brings the event into a Project of the rule; the Ticket's home is not one of it.
    let todo = status_of(world, &elsewhere, "NOT_STARTED").await;
    let (ticket, _) = ticket_in(world, &project, "secret mirror").await;
    add_mirror(
        &world.pool,
        world.owner_id,
        ticket,
        MirrorAdd {
            project_id: elsewhere.parse().unwrap(),
            status_id: todo,
            placement: Placement::Last,
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;
    assert_eq!(runs(world, mirrored).await.len(), 0);
    assert_eq!(runs(world, mirrored_unfiltered).await.len(), 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_recorded_field_compares_with_one_an_event_does_not_record(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Beside").await;
    let rule = active_rule(
        world,
        &project,
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "dueOn", "operator": "after", "otherField": "createdAt"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "later"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}}),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Due").await;
    update_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        TicketUpdate {
            due_on: Some(Some("2099-01-01".parse().unwrap())),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;
    assert_eq!(runs(world, rule).await.len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn assigned_field_changed_and_stakeholders_fire_from_what_is_recorded(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Kinds").await;
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, member, "EDITOR").await;
    let rule = |kind: &str, filter: Option<Value>| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": kind, "filter": filter},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let to_owner = json!({"field": "assignee", "operator": "changedTo", "value": world.owner_id});
    let assigned = active_rule(world, &project, rule("ticket.assigned", Some(to_owner))).await;
    let changed = active_rule(world, &project, rule("ticket.field_changed", None)).await;
    let people = active_rule(world, &project, rule("ticket.stakeholders_changed", None)).await;
    let count = async || {
        settle(world).await;
        [
            runs(world, assigned).await.len(),
            runs(world, changed).await.len(),
            runs(world, people).await.len(),
        ]
    };

    let (status, made) = make_ticket(
        world,
        &project,
        "kinds-1",
        json!({"title": "Born assigned", "assigneeId": world.owner_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let ticket: Uuid = made["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(count().await, [1, 0, 0], "created with an assignee");

    let mut revision = made["revisionNo"].as_i64().unwrap();
    let mut update = async |change: TicketUpdate| {
        let (updated, _) = update_ticket(
            &world.pool,
            world.owner_id,
            ticket,
            revision,
            change,
            &Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();
        revision = updated.revision_no;
    };
    // The description is a field, though the event's values do not hold it.
    update(TicketUpdate {
        description: Some("more".into()),
        ..Default::default()
    })
    .await;
    assert_eq!(count().await, [1, 1, 0]);
    update(TicketUpdate {
        assignee_id: Some(None),
        ..Default::default()
    })
    .await;
    assert_eq!(count().await, [1, 2, 0], "unassigned is not assigned");
    update(TicketUpdate {
        assignee_id: Some(Some(world.owner_id)),
        ..Default::default()
    })
    .await;
    assert_eq!(count().await, [2, 3, 0]);
    update(TicketUpdate {
        requester_id: Some(member),
        ..Default::default()
    })
    .await;
    assert_eq!(count().await, [2, 4, 1], "the requester");
    penfii_core::work::ticket_watchers::add(&world.pool, world.owner_id, ticket, member)
        .await
        .unwrap();
    assert_eq!(count().await, [2, 4, 2], "a watcher");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_an_older_revision_did_not_record_has_not_changed(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Old").await;
    let rule = |kind: &str| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": kind},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let (status, made) = make_ticket(
        world,
        &project,
        "old-1",
        json!({"title": "From before", "assigneeId": world.owner_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let ticket: Uuid = made["id"].as_str().unwrap().parse().unwrap();
    settle(world).await;
    let assigned = active_rule(world, &project, rule("ticket.assigned")).await;
    let people = active_rule(world, &project, rule("ticket.stakeholders_changed")).await;
    // The same for conditions: in a trigger filter, and in a branch.
    let to_them = json!({"field": "assignee", "operator": "changedTo", "value": world.owner_id});
    let mut filtered = rule("ticket.updated");
    filtered["trigger"]["filter"] = to_them.clone();
    let filtered = active_rule(world, &project, filtered).await;
    let mut branched = rule("ticket.updated");
    branched["branches"][0]["when"] = json!({"field": "assignee", "operator": "changed"});
    let branched = active_rule(world, &project, branched).await;
    let changed = sqlx::query(
        "UPDATE penfii.ticket_revisions SET snapshot = snapshot - 'requesterId' - 'assigneeId' WHERE ticket_id=$1",
    )
    .bind(ticket)
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(changed.rows_affected(), 1);

    retitle(
        world,
        ticket,
        made["revisionNo"].as_i64().unwrap(),
        "Still them",
    )
    .await;
    settle(world).await;
    assert_eq!(runs(world, assigned).await, []);
    assert_eq!(runs(world, people).await, []);
    assert_eq!(runs(world, filtered).await, []);
    let ran = runs(world, branched).await;
    assert_eq!(ran.len(), 1);
    assert_ne!(ran[0].0, "SUCCEEDED", "{ran:?}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_on_assigned_that_assigns_is_stopped_like_any_loop(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Around").await;
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, member, "EDITOR").await;
    let rule = |chain: bool| {
        json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.assigned"},
            "settings": {"allowChain": chain},
            "branches": [{"actions": [{"kind": "assign", "params": {"assigneeId": member}}]}],
            "scope": {"projectIds": [project], "channelIds": []}})
    };
    let chaining = active_rule(world, &project, rule(true)).await;
    let (status, made) = make_ticket(
        world,
        &project,
        "around-1",
        json!({"title": "Pass it on", "assigneeId": world.owner_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    settle(world).await;
    settle(world).await;
    assert_eq!(
        runs(world, chaining).await,
        [
            ("SUCCEEDED".to_string(), None),
            ("BLOCKED_LOOP".to_string(), Some("rule_reentry".to_string()))
        ]
    );
}

/// One step of `every_trigger_kind_starts_a_run_and_finishes_it`; apart, so that no future is too big for a test
/// thread's stack.
async fn change_every_way(world: &World, project: &str, member: Uuid, ticket: Uuid) {
    let (pool, owner) = (&world.pool, world.owner_id);
    let key = || Uuid::new_v4().to_string();
    let a: Uuid = project.parse().unwrap();
    let revision = async |id: Uuid| -> i64 {
        sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    };
    settle(world).await;

    retitle(
        world,
        ticket,
        revision(ticket).await,
        "Everything, retitled",
    )
    .await;
    settle(world).await;
    move_to(
        world,
        ticket,
        status_of(world, project, "IN_PROGRESS").await,
    )
    .await;
    settle(world).await;
    update_ticket(
        pool,
        owner,
        ticket,
        revision(ticket).await,
        TicketUpdate {
            requester_id: Some(member),
            ..Default::default()
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
    penfii_core::work::create_comment(pool, owner, ticket, "hello".into(), &[], None)
        .await
        .unwrap();
    settle(world).await;
    penfii_core::work::restore_ticket(
        pool,
        owner,
        ticket,
        revision(ticket).await,
        penfii_core::work::RestoreInput {
            source_revision: 1,
            fields: vec!["title".into()],
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
    penfii_core::work::copy_ticket(
        pool,
        None,
        owner,
        ticket,
        penfii_core::work::CopyInput {
            target_project_id: a,
            title: None,
            include: Default::default(),
            status_id: None,
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
}

/// One step of `every_trigger_kind_starts_a_run_and_finishes_it`; apart, so that no future is too big for a test
/// thread's stack.
async fn link_every_way(world: &World, project: &str, ticket: Uuid) {
    use penfii_core::planning::{add_dependency, remove_dependency};
    let (pool, owner) = (&world.pool, world.owner_id);
    let key = || Uuid::new_v4().to_string();
    let (linked, _) = ticket_in(world, project, "Linked").await;
    for relation in ["RELATED", "BLOCKS"] {
        add_dependency(pool, owner, ticket, linked, relation, &key())
            .await
            .unwrap();
        settle(world).await;
        let id: Uuid = sqlx::query_scalar(
            "SELECT id FROM penfii.ticket_dependencies WHERE successor_id=$1 AND predecessor_id=$2",
        )
        .bind(ticket)
        .bind(linked)
        .fetch_one(pool)
        .await
        .unwrap();
        remove_dependency(pool, owner, id).await.unwrap();
        settle(world).await;
    }
}

/// One step of `every_trigger_kind_starts_a_run_and_finishes_it`; apart, so that no future is too big for a test
/// thread's stack.
async fn plan_every_way(world: &World, project: &str, ticket: Uuid) {
    use penfii_core::planning::{
        CloseChoice, SprintCommand, SprintInput, assign_sprint, create_milestone, create_sprint,
        set_milestones, sprint_command,
    };
    let (pool, owner) = (&world.pool, world.owner_id);
    let key = || Uuid::new_v4().to_string();
    let a: Uuid = project.parse().unwrap();
    let milestone = create_milestone(
        pool,
        owner,
        a,
        penfii_core::planning::MilestoneInput {
            name: "M1".into(),
            description: None,
            target_on: None,
        },
        &key(),
    )
    .await
    .unwrap();
    set_milestones(pool, owner, ticket, vec![milestone.id], &key())
        .await
        .unwrap();
    settle(world).await;
    let sprint = create_sprint(
        pool,
        owner,
        a,
        SprintInput {
            name: "S1".into(),
            goal: None,
            starts_on: "2027-01-04".parse().unwrap(),
            ends_on: "2027-01-15".parse().unwrap(),
            time_zone: None,
            estimate_unit: None,
        },
        &key(),
    )
    .await
    .unwrap();
    assign_sprint(pool, owner, ticket, Some(sprint.id), &key())
        .await
        .unwrap();
    settle(world).await;
    let mut version = sprint.version;
    for command in [SprintCommand::Start, SprintCommand::Complete] {
        let (changed, _) = sprint_command(
            pool,
            owner,
            sprint.id,
            version,
            command,
            CloseChoice::default(),
            &key(),
        )
        .await
        .unwrap();
        version = changed.version;
        settle(world).await;
    }
}

/// One step of `every_trigger_kind_starts_a_run_and_finishes_it`; apart, so that no future is too big for a test
/// thread's stack.
async fn place_every_way(world: &World, project: &str, other: &str, ticket: Uuid) {
    use penfii_core::planning::Placement;
    use penfii_core::work::mirror::{
        MirrorAdd, MirrorPlace, add_mirror, place_mirror, remove_mirror,
    };
    let (pool, owner) = (&world.pool, world.owner_id);
    let key = || Uuid::new_v4().to_string();
    let b: Uuid = other.parse().unwrap();
    let (mirror, _) = add_mirror(
        pool,
        owner,
        ticket,
        MirrorAdd {
            project_id: b,
            status_id: status_of(world, other, "NOT_STARTED").await,
            placement: Placement::Last,
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
    place_mirror(
        pool,
        owner,
        ticket,
        mirror.id,
        MirrorPlace {
            status_id: Some(status_of(world, other, "IN_PROGRESS").await),
            placement: Placement::Last,
            expected_version: None,
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
    remove_mirror(pool, owner, ticket, mirror.id, &key())
        .await
        .unwrap();
    settle(world).await;

    penfii_core::work::ticket_lifecycle::archive_ticket(pool, owner, ticket)
        .await
        .unwrap();
    settle(world).await;
    penfii_core::work::ticket_lifecycle::unarchive_ticket(pool, owner, ticket)
        .await
        .unwrap();
    settle(world).await;
    penfii_core::work::ticket_lifecycle::trash_ticket(pool, owner, ticket)
        .await
        .unwrap();
    settle(world).await;
    penfii_core::work::ticket_lifecycle::restore_from_trash(pool, owner, ticket)
        .await
        .unwrap();
    settle(world).await;

    let (moved, moved_revision) = ticket_in(world, project, "Moved").await;
    let from: Uuid = sqlx::query_scalar("SELECT status_id FROM penfii.tickets WHERE id=$1")
        .bind(moved)
        .fetch_one(pool)
        .await
        .unwrap();
    penfii_core::work::move_to_project(
        pool,
        owner,
        moved,
        penfii_core::work::MoveInput {
            target_project_id: b,
            expected_revision: moved_revision,
            hierarchy_mode: None,
            status_map: [(from, status_of(world, other, "NOT_STARTED").await)]
                .into_iter()
                .collect(),
            type_map: Default::default(),
            label_map: Default::default(),
            estimate: None,
            assignee: None,
            acknowledge_loss: true,
            dry_run: false,
        },
        &key(),
    )
    .await
    .unwrap();
    settle(world).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_trigger_kind_starts_a_run_and_finishes_it(pool: PgPool) {
    use penfii_core::automation::definition::EVENT_KINDS;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Every").await;
    let (other, _) = new_project(world, world.workspace_id, "Else").await;
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, member, "EDITOR").await;

    // One rule for every kind the server accepts, so a new kind cannot be added without being seen here.
    let mut rules = Vec::new();
    for kind in EVENT_KINDS {
        // A Sprint event has no ticket, and an archived one takes no change: those rules act elsewhere.
        let action = if kind.starts_with("sprint.") || *kind == "ticket.archived" {
            json!({"kind": "create_ticket", "params": {"title": "made", "projectId": project}})
        } else {
            json!({"kind": "comment", "params": {"text": "seen"}})
        };
        let definition = json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": kind},
            "branches": [{"actions": [action]}],
            "scope": {"projectIds": [project, other], "channelIds": []}});
        // A move is an event of the Project the ticket arrives in.
        let home = if *kind == "ticket.project_moved" {
            &other
        } else {
            &project
        };
        rules.push((*kind, active_rule(world, home, definition).await));
    }

    let (status, made) = make_ticket(
        world,
        &project,
        "every-1",
        json!({"title": "Everything", "assigneeId": world.owner_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let ticket: Uuid = made["id"].as_str().unwrap().parse().unwrap();
    settle(world).await;

    Box::pin(change_every_way(world, &project, member, ticket)).await;
    Box::pin(link_every_way(world, &project, ticket)).await;
    Box::pin(plan_every_way(world, &project, ticket)).await;
    Box::pin(place_every_way(world, &project, &other, ticket)).await;

    let mut wrong = Vec::new();
    for (kind, rule) in rules {
        let seen = runs(world, rule).await;
        // A rule cannot act on a trashed ticket: the builder does not offer that trigger.
        let ok = if kind == "ticket.trashed" {
            seen.iter().all(|(state, _)| state == "SKIPPED") && !seen.is_empty()
        } else {
            seen.iter().any(|(state, _)| state == "SUCCEEDED")
        };
        if !ok {
            wrong.push((kind, seen));
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
}

/// PFI-341: the trigger kinds and their sub-kinds. Every list is walked through exhaustive matches, so a new kind does
/// not compile until it says here how one of its runs is made. Event kinds are the test above.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_timed_and_manual_trigger_kind_starts_a_run_and_finishes_it(pool: PgPool) {
    use penfii_contracts::RunAutomationRuleRequest;
    use penfii_core::automation::definition::{DueWhen, ManualTarget, Recurrence, Trigger};
    use penfii_core::automation::{manual, schedule};
    let world = &World::new(pool).await;
    let today: chrono::NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE 'UTC')::date")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let weekday = chrono::Datelike::weekday(&today).number_from_monday();
    let day_of_month = chrono::Datelike::day(&today).min(28);

    let mut triggers = Vec::new();
    let mut kind = Some(Trigger::Schedule {
        every: Recurrence::Daily,
        time: String::new(),
        missed: Default::default(),
        target_filter: None,
    });
    while let Some(trigger) = kind {
        kind = match trigger {
            // Event triggers: every_trigger_kind_starts_a_run_and_finishes_it.
            Trigger::Event { .. } => None,
            Trigger::Schedule { .. } => {
                let mut every = Some(Recurrence::Hourly { n: 1 });
                while let Some(recurrence) = every {
                    let (definition, next) = match recurrence {
                        Recurrence::Hourly { .. } => {
                            (json!({"kind": "HOURLY", "n": 1}), Some(Recurrence::Daily))
                        }
                        Recurrence::Daily => (
                            json!({"kind": "DAILY"}),
                            Some(Recurrence::Weekly { days: Vec::new() }),
                        ),
                        Recurrence::Weekly { .. } => (
                            json!({"kind": "WEEKLY", "days": [weekday]}),
                            Some(Recurrence::Monthly { day: 1 }),
                        ),
                        Recurrence::Monthly { .. } => {
                            (json!({"kind": "MONTHLY", "day": day_of_month}), None)
                        }
                    };
                    triggers
                        .push(json!({"kind": "SCHEDULE", "every": definition, "time": "00:00"}));
                    every = next;
                }
                Some(Trigger::DueDate {
                    when: DueWhen::Today,
                    time: String::new(),
                    missed: Default::default(),
                    target_filter: None,
                })
            }
            Trigger::DueDate { .. } => {
                let mut when = Some(DueWhen::Before { days: 1 });
                while let Some(due) = when {
                    let (definition, next) = match due {
                        DueWhen::Before { .. } => {
                            (json!({"kind": "BEFORE", "days": 1}), Some(DueWhen::Today))
                        }
                        DueWhen::Today => {
                            (json!({"kind": "TODAY"}), Some(DueWhen::Overdue { days: 1 }))
                        }
                        DueWhen::Overdue { .. } => (json!({"kind": "OVERDUE", "days": 7}), None),
                    };
                    triggers.push(json!({"kind": "DUE_DATE", "when": definition, "time": "00:00"}));
                    when = next;
                }
                Some(Trigger::Manual {
                    button_label: None,
                    target_kind: ManualTarget::Ticket,
                    runnable_by: Default::default(),
                    variables: Vec::new(),
                    max_targets: 1,
                })
            }
            Trigger::Manual { .. } => {
                let mut target = Some(ManualTarget::Ticket);
                while let Some(at) = target {
                    let (name, next) = match at {
                        ManualTarget::Ticket => ("TICKET", Some(ManualTarget::Project)),
                        ManualTarget::Project => ("PROJECT", None),
                    };
                    triggers.push(json!({"kind": "MANUAL", "buttonLabel": "Run", "targetKind": name, "maxTargets": 1}));
                    target = next;
                }
                None
            }
        };
    }

    for (number, trigger) in triggers.iter().enumerate() {
        let (project, _) = new_project(world, world.workspace_id, &format!("Kind {number}")).await;
        let (ticket, revision) = ticket_in(world, &project, "Target").await;
        let due = trigger["when"]["kind"].as_str().map(|when| match when {
            "BEFORE" => today + chrono::Days::new(1),
            "OVERDUE" => today - chrono::Days::new(1),
            _ => today,
        });
        if let Some(due_on) = due {
            update_ticket(
                &world.pool,
                world.owner_id,
                ticket,
                revision,
                TicketUpdate {
                    due_on: Some(Some(due_on)),
                    ..Default::default()
                },
                &Uuid::new_v4().to_string(),
            )
            .await
            .unwrap();
        }
        // A schedule or a Project button has no ticket of its own.
        let ticketless = trigger["kind"] == "SCHEDULE" || trigger["targetKind"] == "PROJECT";
        let action = if ticketless {
            json!({"kind": "create_ticket", "params": {"title": "made", "projectId": project}})
        } else {
            json!({"kind": "comment", "params": {"text": "seen"}})
        };
        let rule = active_rule(
            world,
            &project,
            json!({"schema": 1, "trigger": trigger, "branches": [{"actions": [action]}],
                "scope": {"projectIds": [project], "channelIds": []}, "settings": {"timeZone": "UTC"}}),
        )
        .await;
        if trigger["kind"] == "MANUAL" {
            manual::run_manual(
                &world.pool,
                world.owner_id,
                rule,
                RunAutomationRuleRequest {
                    request_id: Uuid::new_v4(),
                    ticket_ids: if ticketless { vec![] } else { vec![ticket] },
                    project_id: ticketless.then(|| project.parse().unwrap()),
                    inputs: Default::default(),
                },
            )
            .await
            .unwrap();
        } else {
            schedule::run_due(&world.pool, Some(world.workspace_id))
                .await
                .unwrap();
            // A month and a day back for the monthly rule: on the 29th to 31st its latest day is past the catch-up
            // window, so only the record of the occurrence is certain.
            let monthly = trigger["every"]["kind"] == "MONTHLY";
            rewind(world, rule, if monthly { 40 } else { 1 }).await;
            schedule::run_due(&world.pool, Some(world.workspace_id))
                .await
                .unwrap();
        }
        settle(world).await;
        let seen = runs(world, rule).await;
        let succeeded = seen.iter().any(|(state, _)| state == "SUCCEEDED");
        let missed_month = trigger["every"]["kind"] == "MONTHLY"
            && seen
                .iter()
                .any(|(_, reason)| reason.as_deref() == Some("missed"));
        assert!(succeeded || missed_month, "{trigger}: {seen:?}");
    }
}

/// PFI-341: every context a condition can look at is loaded by the engine and decides a run.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_condition_context_is_loaded_and_holds(pool: PgPool) {
    use penfii_core::automation::definition::Context;
    use penfii_core::planning::add_dependency;
    let world = &World::new(pool).await;
    let mut context = Some(Context::Current);
    let mut number = 0;
    while let Some(here) = context {
        number += 1;
        let (project, _) =
            new_project(world, world.workspace_id, &format!("Context {number}")).await;
        let (ticket, _) = ticket_in(world, &project, "Subject").await;
        // Another Ticket with a high priority, which the context is made to reach.
        let (other, other_revision) = ticket_in(world, &project, "Find me").await;
        prioritise(world, other, other_revision, "HIGH").await;
        let high = |name: &str| json!({"context": name, "quantifier": "ANY", "field": "priority", "operator": "is", "value": "HIGH"});
        let mut extra = json!({});
        let (condition, next) = match here {
            Context::Current => (
                json!({"field": "title", "operator": "startsWith", "value": "Subject"}),
                Some(Context::Parent),
            ),
            Context::Parent | Context::Children => {
                let (child, parent) = if here == Context::Parent {
                    (ticket, other)
                } else {
                    (other, ticket)
                };
                sqlx::query(
                    "UPDATE penfii.tickets SET parent_id=$2, hierarchy_kind='SUBTASK' WHERE id=$1",
                )
                .bind(child)
                .bind(parent)
                .execute(&world.pool)
                .await
                .unwrap();
                if here == Context::Parent {
                    (high("PARENT"), Some(Context::Children))
                } else {
                    (high("CHILDREN"), Some(Context::Related))
                }
            }
            Context::Related | Context::Blocking => {
                let (relation, name, next) = if here == Context::Related {
                    ("RELATED", "RELATED", Some(Context::Blocking))
                } else {
                    ("BLOCKS", "BLOCKING", Some(Context::MirrorPlacements))
                };
                // The first Ticket named is the successor: the other one is related to it, or blocks it.
                add_dependency(
                    &world.pool,
                    world.owner_id,
                    ticket,
                    other,
                    relation,
                    &Uuid::new_v4().to_string(),
                )
                .await
                .unwrap();
                (high(name), next)
            }
            Context::MirrorPlacements => {
                let (board, _) = new_project(world, world.workspace_id, "Context board").await;
                let done = status_of(world, &board, "DONE").await;
                sqlx::query("INSERT INTO penfii.ticket_mirrors(id,workspace_id,ticket_id,project_id,status_id,sort_key,created_by) VALUES($1,$2,$3,$4,$5,1,$6)")
                    .bind(Uuid::new_v4())
                    .bind(world.workspace_id)
                    .bind(ticket)
                    .bind(board.parse::<Uuid>().unwrap())
                    .bind(done)
                    .bind(world.owner_id)
                    .execute(&world.pool)
                    .await
                    .unwrap();
                extra = json!({"board": board});
                (
                    json!({"context": "MIRROR_PLACEMENTS", "quantifier": "ANY", "field": "statusCategory", "operator": "is", "value": "DONE"}),
                    Some(Context::Created),
                )
            }
            // Conditions are judged before any action makes a Ticket: the set is loaded and is empty.
            Context::Created => (
                json!({"context": "CREATED", "quantifier": "NONE", "field": "priority", "operator": "is", "value": "HIGH"}),
                Some(Context::Matching),
            ),
            Context::Matching => (high("MATCHING"), None),
        };
        settle(world).await;
        let mut projects = vec![project.clone()];
        projects.extend(extra["board"].as_str().map(str::to_string));
        let mut definition = json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.commented"},
            "branches": [{"when": condition, "actions": [{"kind": "comment", "params": {"text": "holds"}}]}],
            "scope": {"projectIds": projects, "channelIds": []}});
        if here == Context::Matching {
            definition["search"] = json!({"limit": 5, "filter": {"field": "title", "operator": "startsWith", "value": "Find"}});
        }
        let rule = if projects.len() > 1 {
            active_workspace_rule(world, definition).await
        } else {
            active_rule(world, &project, definition).await
        };
        penfii_core::work::create_comment(
            &world.pool,
            world.owner_id,
            ticket,
            "look".into(),
            &[],
            None,
        )
        .await
        .unwrap();
        settle(world).await;
        let seen = runs(world, rule).await;
        assert_eq!(
            seen.first().map(|(state, _)| state.as_str()),
            Some("SUCCEEDED"),
            "{here:?}: {seen:?}"
        );
        context = next;
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_condition_on_the_description_reads_its_text(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Engine description").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branchMode": "IF_ELSE",
            "branches": [
                {"name": "deploy", "when": {"field": "description", "operator": "contains", "value": "deploy now"},
                 "actions": [{"kind": "comment", "params": {"text": "deploy"}}]},
                {"name": "other", "else": true, "actions": [{"kind": "comment", "params": {"text": "other"}}]}
            ],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let mut bodies = Vec::new();
    for description in ["**Deploy** now, then `make ci`", "nothing to see"] {
        let (status, ticket) = make_ticket(
            world,
            &project,
            &Uuid::new_v4().to_string(),
            json!({"title": "described", "descriptionMd": description}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{ticket}");
        let id: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
        prioritise(world, id, ticket["revisionNo"].as_i64().unwrap(), "HIGH").await;
        settle(world).await;
        let body: String =
            sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
                .bind(id)
                .fetch_one(&world.pool)
                .await
                .unwrap();
        bodies.push(body);
    }
    assert_eq!(bodies, vec!["deploy".to_string(), "other".to_string()]);
    assert_eq!(runs(world, rule).await.len(), 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_that_triggers_itself_is_stopped_and_shown_as_blocked(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Loop").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "update_fields", "params": {"title": "{{ticket.title}}!"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"allowChain": true, "maxDepth": 5}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Echo").await;
    retitle(world, ticket, revision, "Echo 2").await;
    for _ in 0..4 {
        settle(world).await;
    }
    let all = runs(world, rule).await;
    assert_eq!(
        all,
        vec![
            ("SUCCEEDED".into(), None),
            ("BLOCKED_LOOP".into(), Some("rule_reentry".into()))
        ],
        "one run for the person's change, then its own change is refused"
    );
    let title: String = sqlx::query_scalar("SELECT title FROM penfii.tickets WHERE id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(title, "Echo 2!");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn five_failed_runs_in_a_row_suspend_the_rule(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Failing").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "{{ticket.nothing}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, mut revision) = ticket_in(world, &project, "Broken").await;
    for n in 0..5 {
        revision = retitle(world, ticket, revision, &format!("Broken {n}")).await;
        settle(world).await;
    }
    let all = runs(world, rule).await;
    assert_eq!(all.len(), 5, "{all:?}");
    assert!(
        all.iter()
            .all(|(s, r)| s == "FAILED" && r.as_deref() == Some("missing_variable:ticket.nothing")),
        "{all:?}"
    );
    let (state, reason): (String, Option<String>) =
        sqlx::query_as("SELECT state, suspended_reason FROM penfii.automation_rules WHERE id=$1")
            .bind(rule)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        (state.as_str(), reason.as_deref()),
        ("SUSPENDED", Some("REPEATED_FAILURES"))
    );
    // A suspended rule queues nothing more.
    retitle(world, ticket, revision, "Broken again").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await.len(), 5);
}

async fn rewind(world: &World, rule: Uuid, days: i32) {
    // The worker "was down": it last looked `days` ago. Time itself is never waited for.
    sqlx::query("UPDATE penfii.automation_schedules SET evaluated_until = now() - make_interval(days => $2) WHERE rule_id=$1")
        .bind(rule)
        .bind(days)
        .execute(&world.pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_schedule_runs_once_for_the_latest_occurrence_and_records_the_missed_ones(pool: PgPool) {
    use penfii_core::automation::schedule;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Sched").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00",
                "targetFilter": {"field": "priority", "operator": "is", "value": "HIGH"}},
            // The branch condition is judged on the ticket as it is: a scheduled run has no event values.
            "branches": [{"when": {"field": "priority", "operator": "is", "value": "HIGH"},
                "actions": [{"kind": "comment", "params": {"text": "Daily check of {{ticket.key}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Daily").await;
    let (other, _) = ticket_in(world, &project, "Not high").await;
    prioritise(world, ticket, revision, "HIGH").await;

    // The first pass only starts looking: activation does not backfill.
    assert_eq!(
        schedule::run_due(&world.pool, Some(world.workspace_id))
            .await
            .unwrap(),
        0
    );
    rewind(world, rule, 3).await;
    let queued = schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    assert!(queued >= 2, "{queued}");
    let all = runs(world, rule).await;
    let live = all.iter().filter(|(s, _)| s == "QUEUED").count();
    let missed = all
        .iter()
        .filter(|(s, r)| s == "SKIPPED" && r.as_deref() == Some("missed"))
        .count();
    assert_eq!(
        (live, missed + live),
        (1, all.len()),
        "{all:?}: one catch-up run, the older occurrences recorded as missed"
    );
    // Nothing is queued twice by another pass.
    assert_eq!(
        schedule::run_due(&world.pool, Some(world.workspace_id))
            .await
            .unwrap(),
        0
    );

    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let on_other: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(other)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!((comments, on_other), (1, 0));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_due_date_trigger_fires_once_per_ticket_and_due_date(pool: PgPool) {
    use penfii_core::automation::schedule;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Due").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "DUE_DATE", "when": {"kind": "TODAY"}, "time": "00:00"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "{{ticket.key}} is due"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Due today").await;
    let today: chrono::NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE 'UTC')::date")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    update_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        TicketUpdate {
            due_on: Some(Some(today)),
            ..Default::default()
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    // Looked 1 day back: today's 00:00 occurrence has passed.
    rewind(world, rule, 1).await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);
    // Looking at the same day again (a second worker, a restart) fires nothing new.
    rewind(world, rule, 1).await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await.len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_manual_rule_runs_for_people_allowed_to_start_it_with_their_inputs(pool: PgPool) {
    use penfii_contracts::RunAutomationRuleRequest;
    use penfii_core::automation::manual;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Manual").await;
    let (editor, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (stranger, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, editor, "EDITOR").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "MANUAL", "buttonLabel": "Note it", "targetKind": "TICKET", "runnableBy": "EDITOR",
                "variables": [{"name": "note", "label": "Note", "valueType": "TEXT", "required": true}], "maxTargets": 2},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "{{input.note}} ({{ticket.key}})"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    let (ticket, _) = ticket_in(world, &project, "Manual target").await;
    let project_id: Uuid = project.parse().unwrap();

    let offered = manual::list_manual(&world.pool, editor, project_id)
        .await
        .unwrap();
    assert_eq!(offered.rules.len(), 1);
    assert_eq!(offered.rules[0].button_label, "Note it");
    // Someone who may only read the project is offered nothing (and could not run it anyway).
    assert!(
        manual::list_manual(&world.pool, stranger, project_id)
            .await
            .map_or(true, |m| m.rules.is_empty())
    );

    let request = |note: Option<&str>, id: Uuid| RunAutomationRuleRequest {
        request_id: id,
        ticket_ids: vec![ticket],
        project_id: None,
        inputs: note
            .map(|n| serde_json::Map::from_iter([("note".to_string(), json!(n))]))
            .unwrap_or_default(),
    };
    let missing =
        manual::run_manual(&world.pool, editor, rule, request(None, Uuid::new_v4())).await;
    assert!(
        matches!(
            missing,
            Err(CoreError::Rule {
                code: "input_required",
                ..
            })
        ),
        "{missing:?}"
    );
    assert!(
        manual::run_manual(
            &world.pool,
            stranger,
            rule,
            request(Some("x"), Uuid::new_v4())
        )
        .await
        .is_err()
    );

    let click = Uuid::new_v4();
    let first = manual::run_manual(&world.pool, editor, rule, request(Some("checked"), click))
        .await
        .unwrap();
    let again = manual::run_manual(&world.pool, editor, rule, request(Some("checked"), click))
        .await
        .unwrap();
    assert_eq!(
        first.run_ids, again.run_ids,
        "the same click queues one run"
    );
    settle(world).await;
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);
    let body: String =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert!(body.to_string().contains("checked ("), "{body}");
    // The run is attributed to the person who clicked.
    let by: Option<Uuid> = sqlx::query_scalar(
        "SELECT trigger_actor_user_id FROM penfii.automation_runs WHERE rule_id=$1",
    )
    .bind(rule)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(by, Some(editor));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn disabling_cancels_queued_runs_and_losing_authority_stops_the_rule_and_tells_its_owner(
    pool: PgPool,
) {
    use penfii_core::automation::rules as r;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Stops").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "unassign"}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Queued").await;
    retitle(world, ticket, revision, "Queued 2").await;
    // Deliver the event so a run is queued, but do not run it.
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, vec![("QUEUED".into(), None)]);
    r::deactivate_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await,
        vec![("CANCELED".into(), Some("rule_disabled".into()))]
    );
    assert_eq!(
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap(),
        0
    );

    // A project admin approves a rule, then is demoted: the sweep suspends it and the owner gets an Inbox item.
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let made = r::create_rule(
        &world.pool,
        admin,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: "Admin's rule".into(),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "unassign"}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let hash = r::validate_rule(&world.pool, admin, made.summary.id)
        .await
        .unwrap()
        .scope_hash;
    r::activate_rule(&world.pool, admin, made.summary.id, &hash)
        .await
        .unwrap();
    grant(world, &project, admin, "EDITOR").await;
    assert_eq!(r::sweep_all(&world.pool).await.unwrap(), 1);
    assert_eq!(
        r::sweep_all(&world.pool).await.unwrap(),
        0,
        "a stopped rule is not swept again"
    );
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let items: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT recipient_id, notification_kind FROM penfii.inbox_items WHERE notification_kind='automation.rule_suspended'",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        items,
        vec![(admin, "automation.rule_suspended".to_string())]
    );
}

/// A rule whose approver's account was disabled is stopped like one whose approver lost the role (review of PFI-119).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn disabling_the_approvers_account_suspends_the_rule(pool: PgPool) {
    use penfii_core::automation::rules as r;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Disabled").await;
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let made = r::create_rule(
        &world.pool,
        admin,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: "Admin's rule".into(),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "unassign"}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let hash = r::validate_rule(&world.pool, admin, made.summary.id)
        .await
        .unwrap()
        .scope_hash;
    r::activate_rule(&world.pool, admin, made.summary.id, &hash)
        .await
        .unwrap();
    assert_eq!(
        r::sweep_all(&world.pool).await.unwrap(),
        0,
        "an active approver keeps the rule"
    );
    penfii_core::accounts::set_account_disabled(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        admin,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        r::sweep_all(&world.pool).await.unwrap(),
        1,
        "a disabled approver stops it"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn history_preview_and_retry_continue_from_the_failed_step(pool: PgPool) {
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "History").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"text": "first for {{ticket.key}}"}},
                {"kind": "create_ticket", "params": {}},
                {"kind": "comment", "params": {"text": "third"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Hist").await;

    // Preview is read-only and says what would be done, with variables filled in.
    let preview = history::preview(&world.pool, world.owner_id, rule, Some(ticket), None)
        .await
        .unwrap();
    assert_eq!(preview.outcome, "WOULD_RUN");
    assert_eq!(preview.actions.len(), 3);
    assert!(
        preview.actions[0]
            .params
            .as_ref()
            .unwrap()
            .to_string()
            .contains(&preview.ticket_key.clone().unwrap())
    );
    let comments = |w: &World| {
        let pool = w.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1",
            )
            .bind(ticket)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(comments(world).await, 0, "a preview writes nothing");

    retitle(world, ticket, revision, "Hist 2").await;
    settle(world).await;
    let runs = history::list_runs(
        &world.pool,
        world.owner_id,
        rule,
        &history::RunFilter::default(),
        10,
    )
    .await
    .unwrap()
    .runs;
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0].state, "PARTIAL",
        "step 1 worked, step 2 is not available"
    );
    let detail = history::get_run(&world.pool, world.owner_id, runs[0].id)
        .await
        .unwrap();
    let states: Vec<&str> = detail.steps.iter().map(|s| s.state.as_str()).collect();
    assert_eq!(states, ["SUCCEEDED", "FAILED", "SKIPPED"]);
    assert!(detail.can_retry);
    assert_eq!(comments(world).await, 1);

    // Someone without authority sees nothing of it.
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    assert!(
        history::get_run(&world.pool, member, runs[0].id)
            .await
            .is_err()
    );

    // A retry continues from the failed step: the comment that was made is not made again.
    history::retry_run(&world.pool, world.owner_id, runs[0].id)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(
        comments(world).await,
        1,
        "the succeeded step is not repeated"
    );
    let again = history::get_run(&world.pool, world.owner_id, runs[0].id)
        .await
        .unwrap();
    assert_eq!(again.steps[0].state, "SUCCEEDED");
    assert_eq!(again.steps[1].state, "FAILED");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_actions_run_as_the_logical_actor_and_stay_inside_the_approved_scope(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Acts").await;
    let (other, _) = new_project(world, world.workspace_id, "Outside").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "create_subtask", "params": {"title": "Follow up on {{ticket.key}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Parent").await;
    retitle(world, ticket, revision, "Parent 2").await;
    settle(world).await;
    let run: (String,) =
        sqlx::query_as("SELECT state FROM penfii.automation_runs WHERE rule_id=$1")
            .bind(rule)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let why: Vec<(i32, String, Option<String>)> = sqlx::query_as("SELECT s.step_no, s.state, s.error_code || coalesce(s.error_detail::text,'') FROM penfii.automation_run_steps s JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY step_no").bind(rule).fetch_all(&world.pool).await.unwrap();
    assert_eq!(run.0, "SUCCEEDED", "{why:?}");
    let child: (String, String, bool) = sqlx::query_as(
        "SELECT t.hierarchy_kind, u.kind, t.title LIKE 'Follow up on %' FROM penfii.tickets t JOIN penfii.users u ON u.id=t.created_by WHERE t.parent_id=$1",
    )
    .bind(ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        child,
        ("SUBTASK".into(), "AUTOMATION".into(), true),
        "the logical actor made it"
    );

    // A project outside the approved scope blocks the step, even though the approver could create there.
    let blocked = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "create_ticket", "params": {"title": "x", "projectId": other}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (t2, r2) = ticket_in(world, &project, "Second").await;
    retitle(world, t2, r2, "Second 2").await;
    settle(world).await;
    let state: (String, Option<String>) =
        sqlx::query_as("SELECT state, state_reason FROM penfii.automation_runs WHERE rule_id=$1")
            .bind(blocked)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(state.0, "BLOCKED_PERMISSION");
    let made: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE project_id=$1")
        .bind(other.parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(made, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archive_action_archives_the_ticket(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Arch").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "archive", "params": {}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Done soon").await;
    retitle(world, ticket, revision, "Done soon 2").await;
    settle(world).await;
    let archived: bool =
        sqlx::query_scalar("SELECT archived_at IS NOT NULL FROM penfii.tickets WHERE id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert!(archived);
    let state: String =
        sqlx::query_scalar("SELECT state FROM penfii.automation_runs WHERE rule_id=$1")
            .bind(rule)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(state, "SUCCEEDED");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn move_mirror_parent_and_notice_actions_resolve_their_needs_without_asking(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Src").await;
    let (target, _) = new_project(world, world.workspace_id, "Dst").await;
    let target_id: Uuid = target.parse().unwrap();
    let status: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 ORDER BY position LIMIT 1",
    )
    .bind(target_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let rule = active_workspace_rule(
        world,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "notify_user", "params": {"recipientId": world.owner_id, "text": "Check {{ticket.key}}"}},
                {"kind": "mirror_ticket", "params": {"projectId": target, "statusId": status}},
                {"kind": "remove_mirror", "params": {"projectId": target}},
                {"kind": "move_ticket", "params": {"projectId": target}}]}],
            "scope": {"projectIds": [project, target], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Mover").await;
    retitle(world, ticket, revision, "Mover 2").await;
    settle(world).await;
    settle(world).await;
    let steps: Vec<(i32, String, Option<String>)> = sqlx::query_as(
        "SELECT s.step_no, s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let states: Vec<&str> = steps.iter().map(|s| s.1.as_str()).collect();
    assert_eq!(states, ["SUCCEEDED"; 4], "{steps:?}");
    let now_in: Uuid = sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(now_in, target_id, "the move named only the target project");
    let notices: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.inbox_items WHERE notification_kind='automation.notice'",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(notices, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_later_step_can_refer_to_the_ticket_an_earlier_step_made(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Created").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "create_subtask", "params": {"title": "Child"}},
                {"kind": "comment", "params": {"text": "Made {{created.key}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Refers").await;
    retitle(world, ticket, revision, "Refers 2").await;
    settle(world).await;
    let child_key: String =
        sqlx::query_scalar("SELECT public_key FROM penfii.tickets WHERE parent_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let text: String = sqlx::query_scalar(
        "SELECT params_resolved->>'text' FROM penfii.automation_run_steps s JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 AND s.step_no=2",
    )
    .bind(rule)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(text, format!("Made {child_key}"));
}

pub(super) async fn status_of(world: &World, project: &str, category: &str) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category=$2 AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(project.parse::<Uuid>().unwrap())
    .bind(category)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

pub(super) async fn move_to(world: &World, ticket: Uuid, status: Uuid) {
    let revision: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    penfii_core::work::transition_ticket(
        &world.pool,
        world.owner_id,
        ticket,
        revision,
        status,
        &Default::default(),
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
}

async fn category_of(world: &World, ticket: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT s.category FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id WHERE t.id=$1",
    )
    .bind(ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

async fn template_rule(world: &World, project: &str, template: &str, inputs: Value) -> Uuid {
    let made = penfii_core::automation::templates::create_from_template(
        &world.pool,
        world.owner_id,
        template,
        world.workspace_id,
        project.parse().unwrap(),
        None,
        inputs.as_object().unwrap(),
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, made.summary.id)
        .await
        .unwrap();
    assert!(validation.valid, "{template}: {:?}", validation.problems);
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

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_parent_follows_its_subtasks_through_the_parent_target_templates(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Par").await;
    let started = status_of(world, &project, "IN_PROGRESS").await;
    let done = status_of(world, &project, "DONE").await;
    template_rule(
        world,
        &project,
        "parent_start",
        json!({"statusId": started}),
    )
    .await;
    template_rule(
        world,
        &project,
        "parent_complete",
        json!({"statusId": done}),
    )
    .await;
    let (status, made) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "Parent", "hierarchyKind": "EPIC"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let parent: Uuid = made["id"].as_str().unwrap().parse().unwrap();
    let mut children = Vec::new();
    for title in ["A", "B"] {
        let (status, child) = make_ticket(
            world,
            &project,
            &Uuid::new_v4().to_string(),
            json!({"title": title, "parentId": parent}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{child}");
        children.push(child["id"].as_str().unwrap().parse::<Uuid>().unwrap());
    }
    settle(world).await;
    assert_eq!(category_of(world, parent).await, "NOT_STARTED");

    move_to(world, children[0], started).await;
    settle(world).await;
    settle(world).await;
    assert_eq!(
        category_of(world, parent).await,
        "IN_PROGRESS",
        "the first subtask started the parent"
    );

    move_to(world, children[0], done).await;
    settle(world).await;
    settle(world).await;
    assert_eq!(
        category_of(world, parent).await,
        "IN_PROGRESS",
        "one subtask is still open"
    );

    move_to(world, children[1], done).await;
    settle(world).await;
    settle(world).await;
    assert_eq!(
        category_of(world, parent).await,
        "DONE",
        "the last subtask completed the parent"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_scheduled_status_counts_only_what_the_approver_may_read_and_the_scope_holds(
    pool: PgPool,
) {
    use penfii_core::automation::schedule;
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Weekly").await;
    let (elsewhere, _) = new_project(world, world.workspace_id, "Elsewhere").await;
    let done = status_of(world, &project, "DONE").await;
    let channel = super::channel(world, world.workspace_id, "weekly-status", "PUBLIC").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00"},
            "search": {"limit": 2, "filter": {"op": "all", "children": [
                {"field": "statusCategory", "operator": "is", "value": "DONE"},
                {"field": "updatedAt", "operator": "lastDays", "value": 7}]}},
            "branches": [{"actions": [{"kind": "send_channel_message", "params": {
                "channelId": channel,
                "text": "Done: {{search.count}} listed: {{search.list}} more: {{search.more}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": [channel], "disclosureChannelIds": [channel]},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    for title in ["One", "Two", "Three"] {
        let (t, _) = ticket_in(world, &project, title).await;
        move_to(world, t, done).await;
    }
    // A completed ticket of another project is outside the approved scope: it is neither counted nor listed.
    let (outside, _) = ticket_in(world, &elsewhere, "Outside").await;
    let other_done = status_of(world, &elsewhere, "DONE").await;
    move_to(world, outside, other_done).await;
    ticket_in(world, &project, "Still open").await;

    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    rewind(world, rule, 1).await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let state = runs(world, rule).await;
    assert!(state.iter().any(|(s, _)| s == "SUCCEEDED"), "{state:?}");
    let body: String = sqlx::query_scalar(
        "SELECT body_md FROM penfii.messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(channel)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(body.contains("Done: 3 listed:"), "{body}");
    assert!(
        body.contains("more: 1"),
        "three matched, two are listed: {body}"
    );
    assert!(
        !body.contains("Outside") && !body.contains("Still open"),
        "{body}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mirror_placement_and_matching_contexts_are_judged_inside_the_scope(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Mir").await;
    let (target, _) = new_project(world, world.workspace_id, "MirTarget").await;
    let target_done = status_of(world, &target, "DONE").await;
    let (ticket, revision) = ticket_in(world, &project, "Mirrored").await;
    let (hidden_target, _) = new_project(world, world.workspace_id, "Unapproved").await;
    let hidden_status = status_of(world, &hidden_target, "DONE").await;
    for (p, s) in [(&target, target_done), (&hidden_target, hidden_status)] {
        let tid: Uuid = p.parse().unwrap();
        sqlx::query("INSERT INTO penfii.ticket_mirrors(id,workspace_id,ticket_id,project_id,status_id,sort_key,created_by) VALUES($1,$2,$3,$4,$5,1,$6)")
            .bind(Uuid::new_v4())
            .bind(world.workspace_id)
            .bind(ticket)
            .bind(tid)
            .bind(s)
            .bind(world.owner_id)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    let in_mirror = active_workspace_rule(
        world,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "search": {"limit": 5, "filter": {"field": "title", "operator": "startsWith", "value": "Mirr"}},
            "branches": [
                {"name": "done elsewhere", "when": {"op": "all", "children": [
                    {"context": "MIRROR_PLACEMENTS", "quantifier": "ANY", "field": "statusCategory", "operator": "is", "value": "DONE"},
                    {"context": "MATCHING", "quantifier": "ANY", "field": "title", "operator": "startsWith", "value": "Mirr"}]},
                 "actions": [{"kind": "comment", "params": {"text": "Placed as done; {{search.count}} match"}}]}],
            "scope": {"projectIds": [project, target], "channelIds": []}
        }),
    )
    .await;
    retitle(world, ticket, revision, "Mirrored 2").await;
    settle(world).await;
    let state = runs(world, in_mirror).await;
    assert_eq!(
        state.first().map(|s| s.0.as_str()),
        Some("SUCCEEDED"),
        "{state:?}"
    );
    let text: Option<String> = sqlx::query_scalar(
        "SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ticket)
    .fetch_optional(&world.pool)
    .await
    .unwrap();
    assert!(text.unwrap_or_default().contains("Placed as done; 1 match"));
    // The unapproved project's placement is hidden, so "None of the placements" cannot see it either.
    // (The count above is also what proves the search read only the approved scope.)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn create_and_update_actions_set_the_initial_state_labels_and_a_planned_start(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Typed").await;
    let doing = status_of(world, &project, "IN_PROGRESS").await;
    let label: Uuid = sqlx::query_scalar(
        "INSERT INTO penfii.labels(id,project_id,name) VALUES($1,$2,'Bug') RETURNING id",
    )
    .bind(Uuid::new_v4())
    .bind(project.parse::<Uuid>().unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "create_subtask", "params": {"title": "Child", "statusId": doing, "labelIds": [label]}},
                {"kind": "update_fields", "params": {"dueOn": null, "plannedStartAt": "2026-12-14T09:00:00Z", "durationMinutes": 120}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Typed source").await;
    retitle(world, ticket, revision, "Typed source 2").await;
    settle(world).await;
    let states: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert!(states.iter().all(|s| s.0 == "SUCCEEDED"), "{states:?}");
    assert_eq!(category_of_child(world, ticket).await, "IN_PROGRESS");
    let labelled: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_labels l JOIN penfii.tickets t ON t.id=l.ticket_id WHERE t.parent_id=$1 AND l.label_id=$2")
        .bind(ticket)
        .bind(label)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(labelled, 1);
}

async fn category_of_child(world: &World, parent: Uuid) -> String {
    sqlx::query_scalar("SELECT s.category FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id WHERE t.parent_id=$1")
        .bind(parent)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn runs_are_listed_across_rules_filtered_by_result_and_period_and_only_for_managers(
    pool: PgPool,
) {
    use penfii_core::automation::history::{self, RunFilter};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Log").await;
    let working = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "ok"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let broken = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "create_ticket", "params": {}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Log").await;
    retitle(world, ticket, revision, "Log 2").await;
    settle(world).await;

    let all = |filter: RunFilter| {
        let pool = world.pool.clone();
        let (owner, workspace) = (world.owner_id, world.workspace_id);
        async move {
            history::list_workspace_runs(&pool, owner, workspace, None, &filter, 50)
                .await
                .unwrap()
                .runs
        }
    };
    let every = all(RunFilter::default()).await;
    assert_eq!(every.len(), 2, "one run of each rule");
    let names: std::collections::BTreeSet<&str> =
        every.iter().map(|r| r.rule_name.as_str()).collect();
    assert_eq!(names.len(), 2, "each run carries its rule's name");

    // By result.
    let failed = all(RunFilter {
        state: Some("FAILED".into()),
        ..Default::default()
    })
    .await;
    let partial_or_failed: Vec<&str> = every
        .iter()
        .filter(|r| r.rule_id == broken)
        .map(|r| r.state.as_str())
        .collect();
    assert_eq!(partial_or_failed.len(), 1);
    assert_eq!(
        failed.len(),
        usize::from(partial_or_failed[0] == "FAILED"),
        "only the failing rule's run can be FAILED"
    );
    let succeeded = all(RunFilter {
        state: Some("SUCCEEDED".into()),
        ..Default::default()
    })
    .await;
    assert_eq!(succeeded.len(), 1);
    assert_eq!(succeeded[0].rule_id, working);

    // By period: a window that ended before the runs began, then one that contains them.
    let queued: chrono::DateTime<chrono::Utc> = every.iter().map(|r| r.created_at).min().unwrap();
    let before = RunFilter {
        to: Some(queued),
        ..Default::default()
    };
    assert!(all(before).await.is_empty(), "`to` is exclusive");
    let from = RunFilter {
        from: Some(queued),
        to: Some(queued + chrono::Duration::hours(1)),
        ..Default::default()
    };
    assert_eq!(all(from).await.len(), 2, "`from` is inclusive");

    // One rule only.
    let one = history::list_workspace_runs(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        Some(broken),
        &RunFilter::default(),
        50,
    )
    .await
    .unwrap();
    assert!(one.runs.iter().all(|r| r.rule_id == broken));
    assert_eq!(one.runs.len(), 1);

    // A plain member sees no run; a project admin sees the runs of the project they administer.
    let (member, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let seen = history::list_workspace_runs(
        &world.pool,
        member,
        world.workspace_id,
        None,
        &RunFilter::default(),
        50,
    )
    .await
    .unwrap();
    assert!(seen.runs.is_empty());
    grant(world, &project, member, "ADMIN").await;
    let seen = history::list_workspace_runs(
        &world.pool,
        member,
        world.workspace_id,
        None,
        &RunFilter::default(),
        50,
    )
    .await
    .unwrap();
    assert_eq!(seen.runs.len(), 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_preview_with_an_example_change_judges_the_trigger_filter_and_the_before_and_after_values(
    pool: PgPool,
) {
    use penfii_contracts::AutomationExampleEvent;
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Example").await;
    let done = status_of(world, &project, "DONE").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                "filter": {"source": "AFTER", "field": "statusCategory", "operator": "is", "value": "DONE"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "was {{event.before.statusCategory}} now {{event.after.statusCategory}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, _) = ticket_in(world, &project, "Example").await;
    let todo = status_of(world, &project, "IN_PROGRESS").await;
    let preview = |after: Uuid| {
        let pool = world.pool.clone();
        let owner = world.owner_id;
        async move {
            history::preview(
                &pool,
                owner,
                rule,
                Some(ticket),
                Some(&AutomationExampleEvent {
                    field: "status".into(),
                    before: Some(json!(todo)),
                    after: Some(json!(after)),
                }),
            )
            .await
        }
    };
    let finished = preview(done).await.unwrap();
    assert_eq!(finished.outcome, "WOULD_RUN");
    assert!(
        finished.actions[0]
            .params
            .as_ref()
            .unwrap()
            .to_string()
            .contains("was IN_PROGRESS now DONE"),
        "{:?}",
        finished.actions[0].params
    );
    let not_finished = preview(todo).await.unwrap();
    assert_eq!(
        not_finished.outcome, "NO_MATCH",
        "the trigger's own filter does not hold for this change"
    );
    // A field that is not part of an event is refused instead of being ignored.
    let bad = history::preview(
        &world.pool,
        world.owner_id,
        rule,
        Some(ticket),
        Some(&AutomationExampleEvent {
            field: "nonsense".into(),
            before: None,
            after: None,
        }),
    )
    .await;
    assert!(bad.is_err());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_finished_runs_older_than_the_retention_are_removed_with_their_steps(pool: PgPool) {
    use penfii_core::automation::retention;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Keep").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "x"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Keep").await;
    let revision = retitle(world, ticket, revision, "Keep 2").await;
    settle(world).await;
    retitle(world, ticket, revision, "Keep 3").await;
    settle(world).await;
    let count = |what: &'static str| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(what)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    assert_eq!(
        count("SELECT count(*) FROM penfii.automation_runs").await,
        2
    );
    assert_eq!(
        retention::purge(&world.pool, 365).await.unwrap(),
        0,
        "nothing is old yet"
    );

    // One run is a year and a day old, the other still queued for just as long: only the finished one goes.
    sqlx::query("UPDATE penfii.automation_runs SET created_at = now() - interval '400 days', finished_at = now() - interval '399 days' WHERE seq = (SELECT min(seq) FROM penfii.automation_runs)")
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.automation_runs SET state='QUEUED', created_at = now() - interval '400 days', finished_at = NULL WHERE seq = (SELECT max(seq) FROM penfii.automation_runs)")
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(retention::purge(&world.pool, 365).await.unwrap(), 1);
    assert_eq!(
        count("SELECT count(*) FROM penfii.automation_runs").await,
        1
    );
    assert_eq!(
        count("SELECT count(*) FROM penfii.automation_runs WHERE state='QUEUED'").await,
        1,
        "a run that has not finished is kept however old"
    );
    assert_eq!(
        count("SELECT count(*) FROM penfii.automation_run_steps s WHERE NOT EXISTS (SELECT 1 FROM penfii.automation_runs r WHERE r.id=s.run_id)").await,
        0
    );
    assert_eq!(retention::days_from(&|_| None).unwrap(), 365, "the default");
    assert_eq!(
        retention::days_from(&|name| (name == retention::SETTING).then(|| "30".to_string()))
            .unwrap(),
        30
    );
    assert!(
        retention::days_from(&|name| (name == retention::SETTING).then(|| "x".to_string()))
            .is_err()
    );
    let _ = rule;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_from_a_template_takes_the_chosen_owner_and_description(pool: PgPool) {
    use penfii_core::automation::templates;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Own").await;
    let done = status_of(world, &project, "DONE").await;
    let (admin, _) = invite_member(world, world.workspace_id, "ADMIN").await;
    let made = templates::create_from_template_with(
        &world.pool,
        world.owner_id,
        "parent_complete",
        world.workspace_id,
        project.parse().unwrap(),
        Some("Close the parent".into()),
        Some("Our own words".into()),
        Some(admin),
        json!({"statusId": done}).as_object().unwrap(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(made.summary.owner_user_id, admin);
    assert_eq!(made.summary.description.as_deref(), Some("Our own words"));
    assert_ne!(made.summary.owner_user_id, world.owner_id);
    // Without a choice the caller owns it and the template's description stands.
    let plain = templates::create_from_template(
        &world.pool,
        world.owner_id,
        "parent_complete",
        world.workspace_id,
        project.parse().unwrap(),
        None,
        json!({"statusId": done}).as_object().unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(plain.summary.owner_user_id, world.owner_id);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_markdown_action_escapes_what_variables_bring_and_a_plain_one_stays_literal(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Fmt").await;
    let md = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "comment", "params": {"format": "markdown", "text": "**Now:** {{ticket.title}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let plain = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "*lit* {{ticket.title}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Fmt").await;
    let owner = world.owner_id;
    let title = format!("*x* [Me](penfii:user/{owner}) <b>t</b>");
    retitle(world, ticket, revision, &title).await;
    settle(world).await;
    assert_eq!(runs(world, md).await, [("SUCCEEDED".to_string(), None)]);
    assert_eq!(runs(world, plain).await, [("SUCCEEDED".to_string(), None)]);

    let bodies: Vec<String> = sqlx::query_scalar(
        "SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1 ORDER BY created_at, id",
    )
    .bind(ticket)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(bodies.len(), 2);
    for text in &bodies {
        assert!(
            penfii_core::mdderive::derive(text).mentions.is_empty(),
            "a rule never mentions: {text}"
        );
        assert!(
            text.contains(r"penfii\:user/"),
            "the value is shown as the text it is: {text}"
        );
        assert!(text.contains(r"\<b>t\</b>"), "HTML stays text: {text}");
    }
    let find = |needle: &str| bodies.iter().find(|b| b.contains(needle)).unwrap().clone();
    assert!(
        find("Now:").starts_with("**Now:** "),
        "the author's own Markdown is kept"
    );
    assert!(
        find("Now:").contains(r"\*x\* \[Me\]"),
        "the value is escaped in Markdown"
    );
    assert_eq!(
        find("lit").split(' ').next().unwrap(),
        r"\*lit\*",
        "plain escapes the author's text too"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_markdown_channel_message_keeps_the_list_and_a_markdown_notice_is_plain_text(
    pool: PgPool,
) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Md text").await;
    let channel = super::channel(world, world.workspace_id, "md-text", "PUBLIC").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "search": {"limit": 5, "filter": {"field": "statusCategory", "operator": "is", "value": "NOT_STARTED"}},
            "branches": [{"actions": [
                {"kind": "send_channel_message", "params": {"format": "markdown", "channelId": channel,
                    "text": "**Open** ({{search.count}}):\n{{search.list}}"}},
                {"kind": "notify_user", "params": {"format": "markdown", "recipientId": world.owner_id,
                    "text": "**Look** at `{{ticket.key}}`"}}]}],
            "scope": {"projectIds": [project], "channelIds": [channel], "disclosureChannelIds": [channel]}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Fix *star* [x]").await;
    prioritise(world, ticket, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);

    // The channel message: the author's Markdown and the engine's list markers stay; each title is escaped.
    let body: String = sqlx::query_scalar(
        "SELECT body_md FROM penfii.messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(channel)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(body.starts_with("**Open** (1):\n- "), "{body}");
    assert!(body.contains(r"Fix \*star\* \[x\]"), "{body}");
    let derived = penfii_core::mdderive::derive(&body);
    assert!(
        derived.mentions.is_empty() && derived.refs.is_empty(),
        "{body}"
    );

    // The notice is shown as plain text in the Inbox: the excerpt, without Markdown syntax. The notice event the run
    // wrote reaches the Inbox on the next delivery.
    settle(world).await;
    let text: String = sqlx::query_scalar(
        "SELECT e.facts->>'text' FROM penfii.inbox_items i JOIN penfii.domain_events e ON e.event_id=i.event_id
         WHERE i.notification_kind='automation.notice' AND i.recipient_id=$1",
    )
    .bind(world.owner_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(
        text.starts_with("Look at ") && !text.contains('*') && !text.contains('`'),
        "{text}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_that_names_a_person_in_markdown_or_a_format_that_does_not_exist_cannot_be_activated(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Bad").await;
    for (params, code) in [
        (
            json!({"format": "markdown", "text": format!("hi [Me](penfii:user/{})", world.owner_id)}),
            "mention_not_allowed",
        ),
        (json!({"format": "html", "text": "x"}), "invalid_value"),
    ] {
        let rule = rules::create_rule(
            &world.pool,
            world.owner_id,
            CreateAutomationRuleRequest {
                workspace_id: world.workspace_id,
                scope_kind: "PROJECT".into(),
                project_id: Some(project.parse().unwrap()),
                name: format!("bad-{}", Uuid::new_v4()),
                description: None,
                owner_user_id: None,
                definition: Some(json!({
                    "schema": 1,
                    "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                    "branches": [{"actions": [{"kind": "comment", "params": params}]}],
                    "scope": {"projectIds": [project], "channelIds": []}
                })),
            },
        )
        .await;
        // A draft that cannot pass validation may be refused at save or reported by validation: either way not active.
        let Ok(rule) = rule else { continue };
        let validation = rules::validate_rule(&world.pool, world.owner_id, rule.summary.id)
            .await
            .unwrap();
        assert!(!validation.valid);
        assert!(
            validation.problems.iter().any(|p| p.code == code),
            "{:?}",
            validation.problems
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn stamping_writes_plain_into_every_stored_text_action_once(pool: PgPool) {
    use penfii_core::automation::text;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Stamp").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"text": "a"}},
                {"kind": "comment", "params": {"format": "markdown", "text": "**b**"}},
                {"kind": "update_fields", "params": {"priority": "HIGH"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Stamp").await;
    retitle(world, ticket, revision, "Stamp 2").await;
    settle(world).await;

    let formats = |world: &World| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT s.params->>'format' FROM penfii.automation_run_steps s WHERE s.action_kind='comment' ORDER BY s.step_no",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(formats(world).await, [None, Some("markdown".to_string())]);

    let mut tx = world.pool.begin().await.unwrap();
    let first = text::stamp_text_format(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    // The draft and the published version each had one unstamped comment, and so had the one step.
    assert_eq!(first, 3);
    assert_eq!(
        formats(world).await,
        [Some("plain".to_string()), Some("markdown".to_string())]
    );
    let detail = rules::get_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert!(
        !detail.summary.has_unpublished_changes,
        "draft and active version were stamped alike, so they still match"
    );
    assert_eq!(
        detail.draft["branches"][0]["actions"][0]["params"]["format"],
        "plain"
    );
    assert_eq!(
        detail.draft["branches"][0]["actions"][2]["params"].get("format"),
        None
    );

    let mut tx = world.pool.begin().await.unwrap();
    assert_eq!(
        text::stamp_text_format(&mut tx).await.unwrap(),
        0,
        "a second run changes nothing"
    );
    tx.commit().await.unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_a_rule_writes_reads_back_through_the_api_as_the_markdown_it_stored(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Read").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"format": "markdown", "text": "**Seen:** {{ticket.title}}\n\n- one"}},
                {"kind": "create_subtask", "params": {"title": "Follow up", "format": "markdown", "description": "## Next\n\nCheck `{{ticket.key}}` and *{{ticket.title}}*"}},
                {"kind": "comment", "params": {"text": "# not a heading\n*literal*"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Read").await;
    retitle(world, ticket, revision, "A_b [c]").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, [("SUCCEEDED".to_string(), None)]);

    let (status, comments) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{ticket}/comments"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{comments}");
    let items = comments
        .as_array()
        .or(comments["comments"].as_array())
        .unwrap_or_else(|| panic!("{comments}"));
    assert_eq!(items.len(), 2, "{comments}");
    assert_eq!(items[0]["bodyMd"], "**Seen:** A\\_b \\[c\\]\n\n- one");
    assert_eq!(items[1]["bodyMd"], "\\# not a heading\n\\*literal\\*");
    assert!(
        items[0].get("body").is_none(),
        "the old JSON field is gone: {}",
        items[0]
    );

    let child: Uuid = sqlx::query_scalar("SELECT id FROM penfii.tickets WHERE parent_id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (status, read) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{child}")).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    let description = read["descriptionMd"].as_str().unwrap();
    assert!(
        description.starts_with("## Next\n\nCheck `"),
        "{description}"
    );
    assert!(
        description.ends_with("` and *A\\_b \\[c\\]*"),
        "{description}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_url_is_the_key_address_the_web_app_opens(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Url").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"format": "markdown", "text": "[open]({{ticket.url}})"}},
                {"kind": "comment", "params": {"format": "plain", "text": "at {{ticket.url}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Linked").await;
    retitle(world, ticket, revision, "Linked again").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, [("SUCCEEDED".to_string(), None)]);
    let key = penfii_core::work::get_ticket(&world.pool, world.owner_id, ticket)
        .await
        .unwrap()
        .key;
    let bodies: Vec<String> = sqlx::query_scalar(
        "SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1 ORDER BY created_at, id",
    )
    .bind(ticket)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    // The web app opens `/t/<KEY>` (TicketLinkRoute): the Markdown link keeps the address as its destination, and plain
    // text shows it as written.
    assert_eq!(
        bodies,
        [format!("[open](/t/{key})"), format!("at /t/{key}")]
    );
}

/// The steps of the rule's only run: `(step, kind, state, error code)`.
async fn steps_of(world: &World, rule: Uuid) -> Vec<(i32, String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT s.step_no, s.action_kind, s.state, s.error_code FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

/// Everything a refused status change must leave as it was: revision, state, assignee, comments and events.
async fn ticket_state(world: &World, ticket: Uuid) -> (i64, Uuid, Option<Uuid>, i64, i64) {
    let (revision, status, assignee): (i64, Uuid, Option<Uuid>) = sqlx::query_as(
        "SELECT revision_no, status_id, assignee_id FROM penfii.tickets WHERE id=$1",
    )
    .bind(ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let moves: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE target_id=$1 AND event_kind='ticket.status_changed'",
    )
    .bind(ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    (revision, status, assignee, comments, moves)
}

async fn add_transition(
    world: &World,
    project: &str,
    from: Option<Uuid>,
    to: Uuid,
    name: &str,
    rules: Value,
) -> Uuid {
    sqlx::query_scalar("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) VALUES($1,$2,$3,$4,$5) RETURNING id")
        .bind(project.parse::<Uuid>().unwrap())
        .bind(from)
        .bind(to)
        .bind(name)
        .bind(rules)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// A rule that, when the priority becomes HIGH, runs `change` and then writes a comment.
fn status_rule(project: &str, change: Value) -> Value {
    json!({
        "schema": 1,
        "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
            "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
        "branches": [{"actions": [
            {"kind": "change_status", "params": change},
            {"kind": "comment", "params": {"text": "moved by the rule"}}]}],
        "scope": {"projectIds": [project], "channelIds": []}
    })
}

/// PFI-060 #6, PFI-064 #6: an Automation transition that lacks a required input is refused by the same server policy
/// as a person's: the run is BLOCKED_WORKFLOW, the step names `transition_input_required` (also in the run detail), the
/// steps after it do not run and nothing on the ticket changes. The same transition with its inputs given succeeds.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_automation_transition_missing_a_required_input_fails_its_step_and_changes_nothing(
    pool: PgPool,
) {
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Engine inputs").await;
    let (todo, done) = (
        status_of(world, &project, "NOT_STARTED").await,
        status_of(world, &project, "DONE").await,
    );
    add_transition(
        world,
        &project,
        Some(todo),
        done,
        "Finish",
        json!([{"kind":"INPUT","fields":["assignee"],"reason":true}]),
    )
    .await;
    let rule = active_rule(
        world,
        &project,
        status_rule(&project, json!({"statusId": done.to_string()})),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Needs an assignee").await;
    prioritise(world, ticket, revision, "HIGH").await;
    let before = ticket_state(world, ticket).await;
    settle(world).await;

    assert_eq!(
        runs(world, rule).await,
        vec![(
            "BLOCKED_WORKFLOW".into(),
            Some("transition_input_required".into())
        )]
    );
    assert_eq!(
        steps_of(world, rule).await,
        vec![
            (
                1,
                "change_status".into(),
                "BLOCKED".into(),
                Some("transition_input_required".into())
            ),
            (2, "comment".into(), "SKIPPED".into(), None)
        ]
    );
    assert_eq!(
        ticket_state(world, ticket).await,
        before,
        "no state, input, comment or event"
    );
    assert_eq!(category_of(world, ticket).await, "NOT_STARTED");
    let run_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.automation_runs WHERE rule_id=$1")
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let detail = history::get_run(&world.pool, world.owner_id, run_id)
        .await
        .unwrap();
    assert_eq!(detail.run.state, "BLOCKED_WORKFLOW");
    assert_eq!(
        detail.steps[0].error_code.as_deref(),
        Some("transition_input_required")
    );

    // With the inputs the transition asks for, the same path runs and writes them with the state.
    let (other, _) = new_project(world, world.workspace_id, "Engine inputs given").await;
    let (other_todo, other_done) = (
        status_of(world, &other, "NOT_STARTED").await,
        status_of(world, &other, "DONE").await,
    );
    add_transition(
        world,
        &other,
        Some(other_todo),
        other_done,
        "Finish",
        json!([{"kind":"INPUT","fields":["assignee"],"reason":true}]),
    )
    .await;
    let given = active_rule(
        world,
        &other,
        status_rule(
            &other,
            json!({"statusId": other_done.to_string(), "inputs": {"assignee": "{{actor.id}}"}, "reason": "closed by rule"}),
        ),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &other, "Gets an assignee").await;
    prioritise(world, ticket, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(runs(world, given).await, vec![("SUCCEEDED".into(), None)]);
    assert_eq!(category_of(world, ticket).await, "DONE");
    assert_eq!(ticket_state(world, ticket).await.2, Some(world.owner_id));
}

/// PFI-065 #4: an Automation status change obeys the transition rules as the approver would meet them: a Restrict
/// rule, a Validate rule, a choice between paths and Controlled mode each block the step with their own code, and the
/// ticket is unchanged.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_automation_status_change_obeys_restrict_validate_choice_and_controlled_mode(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    for (case, expected) in [
        ("restrict", "transition_forbidden"),
        ("validate", "transition_validation_failed"),
        ("choice", "transition_selection_required"),
        ("controlled", "transition_not_allowed"),
    ] {
        let (project, _) = new_project(world, world.workspace_id, &format!("Rules {case}")).await;
        let (todo, doing, done) = (
            status_of(world, &project, "NOT_STARTED").await,
            status_of(world, &project, "IN_PROGRESS").await,
            status_of(world, &project, "DONE").await,
        );
        let target = match case {
            "restrict" => {
                add_transition(
                    world,
                    &project,
                    None,
                    done,
                    "Others only",
                    json!([{"kind":"USERS","userIds":[Uuid::new_v4()]}]),
                )
                .await;
                done
            }
            "validate" => {
                add_transition(
                    world,
                    &project,
                    Some(todo),
                    done,
                    "Dated",
                    json!([{"kind":"FIELD","field":"dueOn","op":"NOT_EMPTY"}]),
                )
                .await;
                done
            }
            "choice" => {
                add_transition(world, &project, Some(todo), done, "Quick", json!([])).await;
                add_transition(world, &project, Some(todo), done, "Careful", json!([])).await;
                done
            }
            _ => {
                add_transition(world, &project, Some(todo), doing, "Start", json!([])).await;
                sqlx::query("UPDATE penfii.workflows SET mode='CONTROLLED' WHERE project_id=$1")
                    .bind(project.parse::<Uuid>().unwrap())
                    .execute(&world.pool)
                    .await
                    .unwrap();
                done
            }
        };
        let rule = active_rule(
            world,
            &project,
            status_rule(&project, json!({"statusId": target.to_string()})),
        )
        .await;
        let (ticket, revision) = ticket_in(world, &project, case).await;
        prioritise(world, ticket, revision, "HIGH").await;
        let before = ticket_state(world, ticket).await;
        settle(world).await;
        assert_eq!(
            runs(world, rule).await,
            vec![("BLOCKED_WORKFLOW".into(), Some(expected.into()))],
            "{case}"
        );
        assert_eq!(
            steps_of(world, rule).await[0].3.as_deref(),
            Some(expected),
            "{case}"
        );
        assert_eq!(
            ticket_state(world, ticket).await,
            before,
            "{case}: nothing changed"
        );
    }
}

/// PFI-065 #5: Automation cannot weaken the system rules. A rule approved by the workspace owner, with params that ask
/// to skip checks, still cannot finish a Task with an open Subtask or a ticket with an open blocker; and no setting
/// raises the chain depth above the hard limit.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn automation_cannot_weaken_the_system_rules(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "System rules").await;
    let done = status_of(world, &project, "DONE").await;
    let rule = active_rule(
        world,
        &project,
        status_rule(
            &project,
            json!({"statusId": done.to_string(), "force": true, "skipSystemRules": true, "bypass": ["unfinished_subtasks", "dependency_blocked"]}),
        ),
    )
    .await;
    // A Task with an open Subtask.
    let (status, task) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "parent", "hierarchyKind": "TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{task}");
    let (status, sub) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "child", "hierarchyKind": "SUBTASK", "parentId": task["id"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sub}");
    let task_id: Uuid = task["id"].as_str().unwrap().parse().unwrap();
    // A ticket blocked by an open one.
    let (blocker, _) = ticket_in(world, &project, "blocker").await;
    let (blocked, _) = ticket_in(world, &project, "blocked").await;
    penfii_core::planning::add_dependency(
        &world.pool,
        world.owner_id,
        blocked,
        blocker,
        "BLOCKS",
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();

    let mut expected = Vec::new();
    for (ticket, code) in [
        (task_id, "unfinished_subtasks"),
        (blocked, "dependency_blocked"),
    ] {
        let revision: i64 =
            sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
                .bind(ticket)
                .fetch_one(&world.pool)
                .await
                .unwrap();
        prioritise(world, ticket, revision, "HIGH").await;
        let before = ticket_state(world, ticket).await;
        settle(world).await;
        assert_eq!(
            ticket_state(world, ticket).await,
            before,
            "{code}: nothing changed"
        );
        assert_ne!(category_of(world, ticket).await, "DONE", "{code}");
        expected.push(("BLOCKED_WORKFLOW".to_string(), Some(code.to_string())));
    }
    assert_eq!(runs(world, rule).await, expected);

    // No setting raises the depth limit: a definition asking for more is not valid.
    let deep = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: "deep".into(),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "comment", "params": {"text": "x"}}]}],
                "scope": {"projectIds": [project], "channelIds": []},
                "settings": {"allowChain": true, "maxDepth": 50}
            })),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&world.pool, world.owner_id, deep.summary.id)
        .await
        .unwrap();
    assert!(!validation.valid);
    assert!(
        validation
            .problems
            .iter()
            .any(|p| p.pointer == "/settings/maxDepth"),
        "{:?}",
        validation.problems
    );
}

/// PFI-071 #6: run history and preview show a manager only what they may read. A project admin outside a private
/// channel manages the rule but sees, for a run on a ticket of that channel, no ticket id, key or text, and for a step
/// that posts into the channel, no params or results; the owner, who may read both, sees everything. A preview against
/// the hidden ticket says only that the ticket is not readable.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn run_history_and_preview_mask_what_the_viewer_may_not_read(pool: PgPool) {
    use penfii_core::automation::history;
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Masked").await;
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let private = super::channel(world, world.workspace_id, "masked-room", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(private)
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"text": "seen: {{ticket.title}}"}},
                {"kind": "send_channel_message", "params": {"channelId": private,
                    "text": "escalated {{ticket.key}}: {{ticket.title}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": [private]}
        }),
    )
    .await;
    // One ticket from the private channel (its origin), one ordinary ticket.
    let (hidden, revision) = ticket_in(world, &project, "secret-launch-codename").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(hidden)
        .bind(private)
        .execute(&world.pool)
        .await
        .unwrap();
    prioritise(world, hidden, revision, "HIGH").await;
    let (open, revision) = ticket_in(world, &project, "open-ticket").await;
    prioritise(world, open, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(
        runs(world, rule).await,
        vec![("SUCCEEDED".into(), None), ("SUCCEEDED".into(), None)]
    );
    let run_of = |ticket: Uuid| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM penfii.automation_runs WHERE target_ticket_id=$1",
            )
            .bind(ticket)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let (hidden_run, open_run) = (run_of(hidden).await, run_of(open).await);

    // The owner reads both tickets and the channel: nothing is masked.
    let full = history::get_run(&world.pool, world.owner_id, hidden_run)
        .await
        .unwrap();
    assert!(!full.run.target_hidden && full.run.target_ticket_id == Some(hidden));
    assert!(
        full.steps
            .iter()
            .all(|s| !s.masked && s.params_resolved.is_some())
    );
    assert!(
        serde_json::to_string(&full)
            .unwrap()
            .contains("secret-launch-codename")
    );

    // The project admin manages the rule but is not in the private channel.
    let filter = history::RunFilter::default();
    let listed = history::list_runs(&world.pool, admin, rule, &filter, 50)
        .await
        .unwrap();
    let by_id = |id: Uuid| listed.runs.iter().find(|r| r.id == id).unwrap().clone();
    let (masked_summary, open_summary) = (by_id(hidden_run), by_id(open_run));
    assert!(masked_summary.target_hidden);
    assert_eq!(
        (
            masked_summary.target_ticket_id,
            masked_summary.target_ticket_key
        ),
        (None, None)
    );
    assert!(!open_summary.target_hidden && open_summary.target_ticket_id == Some(open));
    let across =
        history::list_workspace_runs(&world.pool, admin, world.workspace_id, None, &filter, 50)
            .await
            .unwrap();
    assert!(
        across
            .runs
            .iter()
            .any(|r| r.id == hidden_run && r.target_hidden && r.target_ticket_key.is_none())
    );

    let detail = history::get_run(&world.pool, admin, hidden_run)
        .await
        .unwrap();
    assert!(detail.run.target_hidden && detail.run.target_ticket_id.is_none());
    assert_eq!(detail.steps.len(), 2);
    for step in &detail.steps {
        assert!(step.masked, "{step:?}");
        assert!(step.params_resolved.is_none());
        assert_eq!(step.result_refs, json!({}));
        assert_eq!(step.state, "SUCCEEDED", "kind and state stay");
    }
    let text = serde_json::to_string(&detail).unwrap();
    assert!(
        !text.contains("secret-launch-codename") && !text.contains(&hidden.to_string()),
        "{text}"
    );
    // On the readable ticket only the step that posted into the private channel is masked.
    let detail = history::get_run(&world.pool, admin, open_run)
        .await
        .unwrap();
    assert_eq!(
        detail
            .steps
            .iter()
            .map(|s| (s.action_kind.as_str(), s.masked))
            .collect::<Vec<_>>(),
        vec![("comment", false), ("send_channel_message", true)]
    );
    assert!(
        detail.steps[0]
            .params_resolved
            .as_ref()
            .unwrap()
            .to_string()
            .contains("open-ticket")
    );
    let text = serde_json::to_string(&detail).unwrap();
    assert!(!text.contains(&private.to_string()), "{text}");

    // Preview is judged as the viewer: the hidden ticket is not there for the admin.
    let preview = history::preview(&world.pool, admin, rule, Some(hidden), None)
        .await
        .unwrap();
    assert_eq!(preview.outcome, "NO_TARGET");
    assert!(preview.ticket_key.is_none() && preview.actions.is_empty());
    assert!(
        !serde_json::to_string(&preview)
            .unwrap()
            .contains("secret-launch-codename")
    );
    // The owner may read it: the preview judges it (the trigger's filter does not hold without an example change).
    let preview = history::preview(&world.pool, world.owner_id, rule, Some(hidden), None)
        .await
        .unwrap();
    assert_eq!(preview.outcome, "NO_MATCH");
    assert!(preview.ticket_key.is_some());
}

/// A project, a project admin who is not in its private channel, and that channel (the masking tests).
async fn private_corner(world: &World, name: &str) -> (String, Uuid, Uuid) {
    let (project, _) = new_project(world, world.workspace_id, name).await;
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let private = super::channel(
        world,
        world.workspace_id,
        &format!("{name}-room"),
        "PRIVATE",
    )
    .await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(private)
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    (project, admin, private)
}

async fn in_channel(world: &World, ticket: Uuid, channel: Uuid) {
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(ticket)
        .bind(channel)
        .execute(&world.pool)
        .await
        .unwrap();
}

/// PFI-071 #6 (review finding 1): a step's text built from the rule's search names tickets by key and title without
/// their ids. A notice listing the search hits is shown in the history only to a viewer who may read every hit: a
/// project admin outside the private channel gets it masked, while a step of the same run that does not use the search
/// stays readable; the owner sees the list.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn run_history_masks_text_built_from_search_hits_the_viewer_may_not_read(pool: PgPool) {
    use penfii_core::automation::history;
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, admin, private) = private_corner(world, "Searched").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "search": {"limit": 5, "filter": {"field": "statusCategory", "operator": "is", "value": "NOT_STARTED"}},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"text": "seen {{ticket.key}}"}},
                {"kind": "notify_user", "params": {"recipientId": world.owner_id,
                    "text": "Open ({{search.count}}): {{search.list}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": [private]}
        }),
    )
    .await;
    // A ticket of the private channel that the search finds, and the readable ticket that starts the run.
    let (secret, _) = ticket_in(world, &project, "secret-search-hit").await;
    in_channel(world, secret, private).await;
    let (open, revision) = ticket_in(world, &project, "open-trigger").await;
    prioritise(world, open, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);
    let run: Uuid = sqlx::query_scalar("SELECT id FROM penfii.automation_runs WHERE rule_id=$1")
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();

    // The owner, who reads every hit, sees the list.
    let full = history::get_run(&world.pool, world.owner_id, run)
        .await
        .unwrap();
    assert!(full.steps.iter().all(|s| !s.masked));
    let notice = full.steps[1].params_resolved.as_ref().unwrap().to_string();
    assert!(
        notice.contains("secret-search-hit") && notice.contains("open-trigger"),
        "{notice}"
    );

    // The admin reads the target and the recipient, but not every hit: the notice is masked, the comment is not.
    let detail = history::get_run(&world.pool, admin, run).await.unwrap();
    assert!(!detail.run.target_hidden && detail.run.target_ticket_id == Some(open));
    assert_eq!(
        detail
            .steps
            .iter()
            .map(|s| (
                s.action_kind.as_str(),
                s.masked,
                s.params_resolved.is_some()
            ))
            .collect::<Vec<_>>(),
        vec![("comment", false, true), ("notify_user", true, false)]
    );
    let text = serde_json::to_string(&detail).unwrap();
    assert!(
        !text.contains("secret-search-hit") && !text.contains(&secret.to_string()),
        "{text}"
    );

    // Once the admin may read the hit (they join the channel), the notice is shown to them too.
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
    )
    .bind(private)
    .bind(admin)
    .execute(&world.pool)
    .await
    .unwrap();
    let detail = history::get_run(&world.pool, admin, run).await.unwrap();
    assert!(detail.steps.iter().all(|s| !s.masked), "{:?}", detail.steps);
}

/// PFI-071 #6 (review finding 2): a run's target that goes to the trash, or is purged, is not a private target. A viewer
/// who could read it where it was still sees its key and every step, with `targetTrashed`; one who could not still
/// gets it hidden (and not marked trashed). The list and the detail say the same.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_or_purged_run_target_stays_readable_to_its_readers_in_list_and_detail(
    pool: PgPool,
) {
    use penfii_core::automation::history;
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, admin, private) = private_corner(world, "Binned").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen {{ticket.title}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": [private]}
        }),
    )
    .await;
    let (open, revision) = ticket_in(world, &project, "binned-open").await;
    prioritise(world, open, revision, "HIGH").await;
    let (secret, revision) = ticket_in(world, &project, "binned-secret").await;
    in_channel(world, secret, private).await;
    prioritise(world, secret, revision, "HIGH").await;
    settle(world).await;
    let run_of = |ticket: Uuid| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM penfii.automation_runs WHERE target_ticket_id=$1",
            )
            .bind(ticket)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let (open_run, secret_run) = (run_of(open).await, run_of(secret).await);
    let key_of = |ticket: Uuid| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, String>("SELECT public_key FROM penfii.tickets WHERE id=$1")
                .bind(ticket)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let (open_key, secret_key) = (key_of(open).await, key_of(secret).await);
    for ticket in [open, secret] {
        penfii_core::work::ticket_lifecycle::trash_ticket(&world.pool, world.owner_id, ticket)
            .await
            .unwrap();
    }

    // (viewer, run) -> what the list and the detail must both say: (hidden, trashed, key, steps masked).
    let check = |viewer: Uuid, run: Uuid, expected: (bool, bool, Option<String>, bool)| {
        let pool = world.pool.clone();
        async move {
            let listed =
                history::list_runs(&pool, viewer, rule, &history::RunFilter::default(), 50)
                    .await
                    .unwrap();
            let summary = listed.runs.iter().find(|r| r.id == run).unwrap().clone();
            let detail = history::get_run(&pool, viewer, run).await.unwrap();
            for (what, r) in [("list", &summary), ("detail", &detail.run)] {
                assert_eq!(
                    (
                        r.target_hidden,
                        r.target_trashed,
                        r.target_ticket_key.clone()
                    ),
                    (expected.0, expected.1, expected.2.clone()),
                    "{what} for {viewer}"
                );
            }
            assert!(
                detail.steps.iter().all(|s| s.masked == expected.3),
                "{:?}",
                detail.steps
            );
            detail
        }
    };
    // The owner reads both where they were: both are trashed, not private, and their steps are shown.
    let detail = check(
        world.owner_id,
        open_run,
        (false, true, Some(open_key.clone()), false),
    )
    .await;
    assert!(
        detail.steps[0]
            .params_resolved
            .as_ref()
            .unwrap()
            .to_string()
            .contains("binned-open")
    );
    check(
        world.owner_id,
        secret_run,
        (false, true, Some(secret_key), false),
    )
    .await;
    // The admin reads the ordinary ticket (trashed) but never the private channel's one (hidden, not "trashed").
    check(
        admin,
        open_run,
        (false, true, Some(open_key.clone()), false),
    )
    .await;
    check(admin, secret_run, (true, false, None, true)).await;

    // Purged: the same answers in the list and the detail.
    penfii_core::work::ticket_lifecycle::purge_ticket(&world.pool, world.owner_id, open)
        .await
        .unwrap();
    check(
        world.owner_id,
        open_run,
        (false, true, Some(open_key.clone()), false),
    )
    .await;
    check(admin, open_run, (false, true, Some(open_key), false)).await;
}

async fn comments_on(world: &World, ticket: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// Delivers the pending events to the consumers only: runs are queued, none is executed.
async fn deliver(world: &World) {
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(world.workspace_id);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
}

fn comment_rule(project: &str, settings: Value) -> Value {
    json!({
        "schema": 1,
        "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
        "branches": [{"actions": [{"kind": "comment", "params": {"text": "seen"}}]}],
        "scope": {"projectIds": [project], "channelIds": []},
        "settings": settings
    })
}

/// PFI-070 #4: a rule runs at most RUNS_PER_HOUR times an hour (the next one is recorded as skipped and does
/// nothing), the count is of the last hour only, and a chain stops at the rule's depth limit.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_hourly_rate_and_the_chain_depth_limits_stop_runs_and_say_why(pool: PgPool) {
    use penfii_core::automation::consumer::RUNS_PER_HOUR;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Rate").await;
    let rule = active_rule(world, &project, comment_rule(&project, json!({}))).await;
    let (ticket, mut revision) = ticket_in(world, &project, "Busy").await;
    revision = retitle(world, ticket, revision, "Busy 1").await;
    settle(world).await;
    // The rule already ran RUNS_PER_HOUR - 1 times this hour: one more is allowed, the next is not.
    assert_eq!(RUNS_PER_HOUR, 120);
    sqlx::query(
        "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,approval_id,trigger_kind,dedupe_key,state,finished_at)
         SELECT gen_random_uuid(), workspace_id, rule_id, version_id, approval_id, trigger_kind, 'earlier-' || g, 'SUCCEEDED', now()
         FROM penfii.automation_runs, generate_series(1, $2) g WHERE rule_id=$1",
    )
    .bind(rule)
    .bind((RUNS_PER_HOUR - 2) as i32)
    .execute(&world.pool)
    .await
    .unwrap();
    revision = retitle(world, ticket, revision, "Busy 2").await;
    settle(world).await;
    revision = retitle(world, ticket, revision, "Busy 3").await;
    settle(world).await;
    let last: Vec<(String, Option<String>)> =
        runs(world, rule).await.into_iter().rev().take(2).collect();
    assert_eq!(
        last,
        vec![
            ("SKIPPED".into(), Some("rate_limited".into())),
            ("SUCCEEDED".into(), None)
        ]
    );
    assert_eq!(
        comments_on(world, ticket).await,
        2,
        "the skipped run did nothing"
    );
    // An hour later the earlier runs no longer count.
    sqlx::query("UPDATE penfii.automation_runs SET created_at = now() - interval '61 minutes' WHERE rule_id=$1")
        .bind(rule)
        .execute(&world.pool)
        .await
        .unwrap();
    retitle(world, ticket, revision, "Busy 4").await;
    settle(world).await;
    assert_eq!(runs(world, rule).await.last().unwrap().0, "SUCCEEDED");
    assert_eq!(comments_on(world, ticket).await, 3);

    // Depth: three chained rules with maxDepth 1. The person's change runs the first (depth 0), its change runs the
    // second (depth 1), and the second's change would be depth 2: refused as BLOCKED_LOOP depth_limit.
    let (chain, _) = new_project(world, world.workspace_id, "Depth").await;
    let step = |from: &str, to: &str| {
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": from}},
            "branches": [{"actions": [{"kind": "update_fields", "params": {"priority": to}}]}],
            "scope": {"projectIds": [chain], "channelIds": []},
            "settings": {"allowChain": true, "maxDepth": 1}
        })
    };
    let first = active_rule(world, &chain, step("HIGH", "MEDIUM")).await;
    let second = active_rule(world, &chain, step("MEDIUM", "LOW")).await;
    let third = active_rule(world, &chain, step("LOW", "URGENT")).await;
    let (ticket, revision) = ticket_in(world, &chain, "Chained").await;
    prioritise(world, ticket, revision, "HIGH").await;
    for _ in 0..4 {
        settle(world).await;
    }
    assert_eq!(runs(world, first).await, vec![("SUCCEEDED".into(), None)]);
    assert_eq!(runs(world, second).await, vec![("SUCCEEDED".into(), None)]);
    assert_eq!(
        runs(world, third).await,
        vec![("BLOCKED_LOOP".into(), Some("depth_limit".into()))]
    );
    let depths: Vec<i32> = sqlx::query_scalar(
        "SELECT depth FROM penfii.automation_runs WHERE rule_id = ANY($1) ORDER BY seq",
    )
    .bind(vec![first, second, third])
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(depths, vec![0, 1, 2]);
    let priority: Option<String> =
        sqlx::query_scalar("SELECT priority FROM penfii.tickets WHERE id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        priority.as_deref(),
        Some("LOW"),
        "the blocked third rule changed nothing"
    );
}

/// PFI-070 #7: a redelivered event queues no second run; two runners at once execute each run exactly once; runs of
/// one ticket wait for the one before them; a run whose worker died (lease expired) is continued from the first step
/// that did not finish, and a step that had applied is replayed by its key instead of repeated.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn duplicate_events_concurrent_runners_ordering_and_lease_restart_each_run_once(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Once").await;
    let rule = active_rule(world, &project, comment_rule(&project, json!({}))).await;

    // A redelivered event.
    let (ticket, revision) = ticket_in(world, &project, "Redelivered").await;
    retitle(world, ticket, revision, "Redelivered 1").await;
    settle(world).await;
    let event: Uuid = sqlx::query_scalar(
        "SELECT event_id FROM penfii.domain_events WHERE target_id=$1 AND event_kind='ticket.updated'",
    )
    .bind(ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    for _ in 0..2 {
        let again = sqlx::query(
            "UPDATE penfii.consumer_receipts SET state='PENDING', available_at=now(), lease_token=NULL, lease_until=NULL
             WHERE consumer='automation' AND event_id=$1",
        )
        .bind(event)
        .execute(&world.pool)
        .await
        .unwrap();
        assert_eq!(again.rows_affected(), 1);
        settle(world).await;
    }
    assert_eq!(runs(world, rule).await.len(), 1, "one run per event");
    assert_eq!(comments_on(world, ticket).await, 1);

    // Two runners at once over eight queued runs: each run is taken by one of them, once.
    let mut tickets = Vec::new();
    for n in 0..8 {
        let (t, r) = ticket_in(world, &project, &format!("Parallel {n}")).await;
        retitle(world, t, r, &format!("Parallel {n}!")).await;
        tickets.push(t);
    }
    deliver(world).await;
    // Each runner is its own task, as in the server: polled inside this test's future, a runner that opens a new
    // connection (SCRAM) overflowed the 2 MiB stack of a test thread in a debug build.
    let start = || {
        let pool = world.pool.clone();
        let workspace = world.workspace_id;
        tokio::spawn(async move { runner::run_pending(&pool, Some(workspace), None).await })
    };
    let (a, b) = (start(), start());
    let (a, b) = (a.await.unwrap(), b.await.unwrap());
    assert_eq!(a.unwrap() + b.unwrap(), 8);
    for t in &tickets {
        assert_eq!(comments_on(world, *t).await, 1);
    }
    let attempts: Vec<i32> = sqlx::query_scalar(
        "SELECT attempts FROM penfii.automation_runs WHERE rule_id=$1 AND target_ticket_id = ANY($2)",
    )
    .bind(rule)
    .bind(&tickets)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(attempts, vec![1; 8]);

    // Ordering: two runs of one ticket. While another worker holds the first (live lease), the second waits.
    let (ordered, revision) = ticket_in(world, &project, "Ordered").await;
    let revision = retitle(world, ordered, revision, "Ordered 1").await;
    retitle(world, ordered, revision, "Ordered 2").await;
    deliver(world).await;
    let pair: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.automation_runs WHERE rule_id=$1 AND target_ticket_id=$2 ORDER BY seq",
    )
    .bind(rule)
    .bind(ordered)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(pair.len(), 2);
    sqlx::query("UPDATE penfii.automation_runs SET state='RUNNING', attempts=1, lease_token=gen_random_uuid(), lease_until=now() + interval '1 hour' WHERE id=$1")
        .bind(pair[0])
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap(),
        0,
        "neither the held run nor the one after it is taken"
    );
    // The worker died: its lease runs out, and the next runner continues the first run and then the second.
    sqlx::query(
        "UPDATE penfii.automation_runs SET lease_until=now() - interval '1 second' WHERE id=$1",
    )
    .bind(pair[0])
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap(),
        2
    );
    let finished: Vec<(Uuid, String, i32)> = sqlx::query_as(
        "SELECT id, state, attempts FROM penfii.automation_runs WHERE id = ANY($1) ORDER BY finished_at, seq",
    )
    .bind(&pair)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        finished,
        vec![
            (pair[0], "SUCCEEDED".into(), 2),
            (pair[1], "SUCCEEDED".into(), 1)
        ],
        "the first run finished first, on its second attempt"
    );

    // A worker died after a step applied and before it was recorded: the step is replayed, not repeated.
    let (two, _) = new_project(world, world.workspace_id, "Two steps").await;
    let twice = active_rule(
        world,
        &two,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [
                {"kind": "comment", "params": {"text": "one"}},
                {"kind": "comment", "params": {"text": "two"}}]}],
            "scope": {"projectIds": [two], "channelIds": []}
        }),
    )
    .await;
    let (crashed, revision) = ticket_in(world, &two, "Crashed").await;
    retitle(world, crashed, revision, "Crashed 1").await;
    settle(world).await;
    assert_eq!(comments_on(world, crashed).await, 2);
    let run: Uuid = sqlx::query_scalar("SELECT id FROM penfii.automation_runs WHERE rule_id=$1")
        .bind(twice)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.automation_runs SET state='RUNNING', finished_at=NULL, lease_token=gen_random_uuid(), lease_until=now() - interval '1 second' WHERE id=$1")
        .bind(run)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.automation_run_steps SET state='RUNNING', finished_at=NULL WHERE run_id=$1 AND step_no=2")
        .bind(run)
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap(),
        1
    );
    let (state, attempts): (String, i32) =
        sqlx::query_as("SELECT state, attempts FROM penfii.automation_runs WHERE id=$1")
            .bind(run)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!((state.as_str(), attempts), ("SUCCEEDED", 2));
    let step_attempts: Vec<i32> = sqlx::query_scalar(
        "SELECT attempts FROM penfii.automation_run_steps WHERE run_id=$1 ORDER BY step_no",
    )
    .bind(run)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        step_attempts,
        vec![1, 2],
        "step 1 is not run again; step 2 is tried again"
    );
    assert_eq!(
        comments_on(world, crashed).await,
        2,
        "the second comment was replayed by its key, not written twice"
    );
}

fn event_rule(projects: &[&str], kind: &str) -> Value {
    json!({
        "schema": 1,
        "trigger": {"kind": "EVENT", "eventKind": kind},
        "branches": [{"actions": [{"kind": "comment", "params": {"text": format!("on {kind}")}}]}],
        "scope": {"projectIds": projects, "channelIds": []}
    })
}

async fn run_targets(world: &World, rule: Uuid) -> Vec<(String, Option<Uuid>)> {
    sqlx::query_as(
        "SELECT state, target_ticket_id FROM penfii.automation_runs WHERE rule_id=$1 ORDER BY seq",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

/// PFI-067 #2: Copy, Move and Mirror events start rules. Each kind starts only its own rules, once, on the ticket
/// the event is about; a Mirror placement is not a status change of the source ticket, so a status rule does not
/// start for it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn copy_move_and_mirror_events_start_their_rules_and_placement_is_not_a_status_change(
    pool: PgPool,
) {
    use penfii_core::planning::Placement;
    use penfii_core::work::mirror::{
        MirrorAdd, MirrorPlace, add_mirror, place_mirror, remove_mirror,
    };
    let world = &World::new(pool).await;
    let (a, _) = new_project(world, world.workspace_id, "Source").await;
    let (b, _) = new_project(world, world.workspace_id, "Target").await;
    let both = [a.as_str(), b.as_str()];
    let mut rules = Vec::new();
    for kind in [
        "ticket.copied",
        "ticket.project_moved",
        "ticket.mirror_added",
        "ticket.mirror_placed",
        "ticket.mirror_removed",
        "ticket.status_changed",
    ] {
        rules.push((
            kind,
            active_workspace_rule(world, event_rule(&both, kind)).await,
        ));
    }
    let rule = |kind: &str| rules.iter().find(|(k, _)| *k == kind).unwrap().1;
    let (b_todo, b_doing) = (
        status_of(world, &b, "NOT_STARTED").await,
        status_of(world, &b, "IN_PROGRESS").await,
    );
    let b_id: Uuid = b.parse().unwrap();

    // Copy into the other project: the rule runs on the new ticket.
    let (source, _) = ticket_in(world, &a, "Copied").await;
    let (copied, _) = penfii_core::work::copy_ticket(
        &world.pool,
        None,
        world.owner_id,
        source,
        penfii_core::work::CopyInput {
            target_project_id: b_id,
            title: None,
            include: Default::default(),
            status_id: None,
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;

    // Mirror into the other project, move the placement, remove it.
    let (mirrored, _) = ticket_in(world, &a, "Mirrored").await;
    let (mirror, _) = add_mirror(
        &world.pool,
        world.owner_id,
        mirrored,
        MirrorAdd {
            project_id: b_id,
            status_id: b_todo,
            placement: Placement::Last,
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;
    place_mirror(
        &world.pool,
        world.owner_id,
        mirrored,
        mirror.id,
        MirrorPlace {
            status_id: Some(b_doing),
            placement: Placement::Last,
            expected_version: None,
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;
    remove_mirror(
        &world.pool,
        world.owner_id,
        mirrored,
        mirror.id,
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;

    // Move to the other project.
    let (moved, revision) = ticket_in(world, &a, "Moved").await;
    let from: Uuid = sqlx::query_scalar("SELECT status_id FROM penfii.tickets WHERE id=$1")
        .bind(moved)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    penfii_core::work::move_to_project(
        &world.pool,
        world.owner_id,
        moved,
        penfii_core::work::MoveInput {
            target_project_id: b_id,
            expected_revision: revision,
            hierarchy_mode: None,
            status_map: [(from, b_todo)].into_iter().collect(),
            type_map: Default::default(),
            label_map: Default::default(),
            estimate: None,
            assignee: None,
            acknowledge_loss: true,
            dry_run: false,
        },
        &Uuid::new_v4().to_string(),
    )
    .await
    .unwrap();
    settle(world).await;

    let ok = |t: Uuid| vec![("SUCCEEDED".to_string(), Some(t))];
    assert_eq!(
        run_targets(world, rule("ticket.copied")).await,
        ok(copied.ticket.id)
    );
    assert_eq!(
        run_targets(world, rule("ticket.mirror_added")).await,
        ok(mirrored)
    );
    assert_eq!(
        run_targets(world, rule("ticket.mirror_placed")).await,
        ok(mirrored)
    );
    assert_eq!(
        run_targets(world, rule("ticket.mirror_removed")).await,
        ok(mirrored)
    );
    assert_eq!(
        run_targets(world, rule("ticket.project_moved")).await,
        ok(moved)
    );
    assert_eq!(
        run_targets(world, rule("ticket.status_changed")).await,
        Vec::new(),
        "copy, placement and move are not status changes of the source"
    );
    // Each rule commented once on its ticket.
    assert_eq!(comments_on(world, copied.ticket.id).await, 1);
    assert_eq!(comments_on(world, mirrored).await, 3);
    assert_eq!(comments_on(world, moved).await, 1);
    assert_eq!(comments_on(world, source).await, 0);
}

/// PR-19: a fixed person a step assigns must be able to take the project's tickets. Validation flags one who cannot
/// (with a stable code at the step's place), and a run that meets one who lost access fails that step with the reason's
/// code instead of the bare "validation".
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_fixed_assignee_without_access_is_flagged_and_a_failed_step_names_why(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Assignee").await;
    let (dohyun, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, dohyun, "EDITOR").await;
    let definition = json!({
        "schema": 1,
        "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
        "branches": [{"actions": [{"kind": "assign", "params": {"assigneeId": dohyun}}]}],
        "scope": {"projectIds": [project], "channelIds": []}
    });
    let rule = active_rule(world, &project, definition.clone()).await;

    // Access ends: the run fails at the step, with the reason's code.
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1 AND user_id=$2")
        .bind(Uuid::parse_str(&project).unwrap())
        .bind(dohyun)
        .execute(&world.pool)
        .await
        .unwrap();
    let (ticket, revision) = ticket_in(world, &project, "Urgent").await;
    retitle(world, ticket, revision, "Urgent 2").await;
    settle(world).await;
    let steps: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT s.action_kind, s.state, s.error_code FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id = s.run_id WHERE r.rule_id=$1 ORDER BY r.seq, s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        steps,
        vec![(
            "assign".into(),
            "FAILED".into(),
            Some("assignee_not_in_project".into())
        )]
    );

    // Checking the rule now says so, at the step, instead of "no problems".
    let validation = rules::validate_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert!(!validation.valid);
    let problems = serde_json::to_value(&validation.problems).unwrap();
    assert!(
        problems
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["code"] == "assignee_not_in_project"
                && p["pointer"] == "/branches/0/actions/0/params/assigneeId"),
        "{problems}"
    );
    // A variable is decided per run and is not flagged.
    let variable = rules::create_rule(
        &world.pool,
        world.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: world.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: format!("rule-{}", Uuid::new_v4()),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                "branches": [{"actions": [{"kind": "assign", "params": {"assigneeId": "{{actor.id}}"}}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let checked = rules::validate_rule(&world.pool, world.owner_id, variable.summary.id)
        .await
        .unwrap();
    assert!(checked.valid, "{:?}", checked.problems);
}

/// fix2 step 1 (leak): a rule's text goes only where everyone who will read it may read every ticket it names. Before,
/// a ticket of a private channel reached a Project admin outside that channel through a notice that lists the search, a
/// comment on a ticket they can read, and a message in a channel of the same Project, none of which asked for a
/// disclosure acceptance. Now each such step fails with `audience_cannot_read` and nothing is sent; the same steps go
/// out when every named ticket is readable by the audience.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rule_text_never_carries_a_ticket_to_an_audience_that_may_not_read_it(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Leaky").await;
    let project_id: Uuid = project.parse().unwrap();
    let (admin, admin_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let mut rooms = Vec::new();
    for (name, visibility) in [("Leaky-room", "PRIVATE"), ("Leaky-open", "PUBLIC")] {
        let room = super::channel(world, world.workspace_id, name, visibility).await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(project_id)
            .execute(&world.pool)
            .await
            .unwrap();
        rooms.push(room);
    }
    let (private, open_room) = (rooms[0], rooms[1]);
    sqlx::query("INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER') ON CONFLICT DO NOTHING")
        .bind(open_room)
        .bind(admin)
        .execute(&world.pool)
        .await
        .unwrap();
    let steps = [
        json!({"kind": "notify_user", "params": {"recipientId": admin, "text": "Open: {{search.list}}"}}),
        json!({"kind": "comment", "params": {"text": "Open: {{search.list}}"}}),
        json!({"kind": "send_channel_message", "params": {"channelId": open_room, "text": "Open: {{search.list}}"}}),
    ];
    let mut rules_made = Vec::new();
    for step in steps {
        rules_made.push(
            active_rule(
                world,
                &project,
                json!({
                    "schema": 1,
                    "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
                    "search": {"limit": 5, "filter": {"field": "statusCategory", "operator": "is", "value": "NOT_STARTED"}},
                    "branches": [{"actions": [step]}],
                    "scope": {"projectIds": [project], "channelIds": [private, open_room]}
                }),
            )
            .await,
        );
    }
    let (secret, _) = ticket_in(world, &project, "secret-search-hit").await;
    in_channel(world, secret, private).await;
    let (open, revision) = ticket_in(world, &project, "open-trigger").await;
    let revision = prioritise(world, open, revision, "HIGH").await;
    settle(world).await;

    let codes = |world: &World| {
        let pool = world.pool.clone();
        let rules_made = rules_made.clone();
        async move {
            let mut out = Vec::new();
            for rule in rules_made {
                let row: (String, Option<String>) = sqlx::query_as(
                    "SELECT s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r
                     ON r.id = s.run_id WHERE r.rule_id=$1 ORDER BY r.seq DESC LIMIT 1",
                )
                .bind(rule)
                .fetch_one(&pool)
                .await
                .unwrap();
                out.push(row);
            }
            out
        }
    };
    let workspace = world.workspace_id;
    let seen = [
        format!("/v1/workspaces/{workspace}/inbox?limit=100"),
        format!("/v1/tickets/{open}/comments"),
        format!("/v1/conversations/{open_room}/messages"),
    ];
    let mut shown = String::new();
    for path in &seen {
        let (status, body) = get_as(world, &admin_cookie, path).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        shown.push_str(&body.to_string());
    }
    let first = codes(world).await;
    assert!(!shown.contains("secret-search-hit"), "{first:?} {shown}");
    assert_eq!(
        first,
        vec![
            (
                "BLOCKED".to_string(),
                Some("audience_cannot_read".to_string())
            );
            3
        ]
    );

    // When the hit is not private, the same steps go out.
    sqlx::query("UPDATE penfii.tickets SET channel_id=NULL WHERE id=$1")
        .bind(secret)
        .execute(&world.pool)
        .await
        .unwrap();
    let revision = prioritise(world, open, revision, "LOW").await;
    prioritise(world, open, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(codes(world).await, vec![("SUCCEEDED".to_string(), None); 3]);
}

/// The cause of the one failure of `the_set_rule_for_reading_a_ticket_is_visibility_tickets` seen on a loaded machine:
/// the test held a connection of its pool while `check` asked the same pool for a second one. The pools of
/// `sqlx::test` share 20 connections of a parent pool, so with enough tests at once the second never came, and `check`
/// answered `db_unavailable` (a retryable failure) which the test read as "may not read". The input is controlled here
/// by a pool of one connection that is held: no connection is a failure to answer, never the answer "no".
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_check_without_a_connection_fails_to_answer_and_never_says_no(pool: PgPool) {
    use penfii_core::automation::audience::{Audience, check};
    use penfii_core::automation::definition::Scope;
    use sqlx::postgres::PgPoolOptions;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "NoConn").await;
    let (ticket, _) = ticket_in(world, &project, "no-connection").await;
    let (person, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let one = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_millis(300))
        .connect_with((*world.pool.connect_options()).clone())
        .await
        .unwrap();
    let held = one.acquire().await.unwrap();
    let starved = check(
        &one,
        &Scope::default(),
        &Audience::Person(person),
        &[ticket],
    )
    .await;
    drop(held);
    let failure = starved.expect_err("no connection, so no answer");
    assert_eq!(failure.code, "db_unavailable", "{failure:?}");
    assert!(
        failure.retry,
        "a missing connection is retried: {failure:?}"
    );
    // With the connection free the same call answers: this person has no right to the Project's ticket.
    let answered = check(
        &one,
        &Scope::default(),
        &Audience::Person(person),
        &[ticket],
    )
    .await;
    assert_eq!(answered.expect_err("no grant").code, "audience_cannot_read");
}

/// Review of PFI-119 (the `parent.*` / `created.*` note): `{{created.key}}` names a ticket the run's own earlier step
/// made, so the text that carries it goes only to people who may read that ticket. `parent.*` is not a text variable
/// (a step's target `parent` is a ticket the step acts on, not text), so nothing else is left to cover. A person who
/// cannot read the Project is refused (`audience_cannot_read`, nothing is sent); one who can is notified.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn text_naming_a_ticket_an_earlier_step_created_goes_only_to_those_who_may_read_it(
    pool: PgPool,
) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Made").await;
    let (outsider, outsider_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    let (insider, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, insider, "VIEWER").await;
    let mut rules_made = Vec::new();
    for recipient in [outsider, insider] {
        rules_made.push(
            active_rule(
                world,
                &project,
                json!({
                    "schema": 1,
                    "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
                    "branches": [{"actions": [
                        {"kind": "create_ticket", "params": {"title": "made-by-the-rule"}},
                        {"kind": "notify_user", "params": {"recipientId": recipient, "text": "Made {{created.key}}"}},
                    ]}],
                    "scope": {"projectIds": [project], "channelIds": []}
                }),
            )
            .await,
        );
    }
    let (trigger, revision) = ticket_in(world, &project, "made-trigger").await;
    prioritise(world, trigger, revision, "HIGH").await;
    settle(world).await;
    let mut states = Vec::new();
    for rule in &rules_made {
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r
             ON r.id = s.run_id WHERE r.rule_id=$1 ORDER BY r.seq DESC, s.step_no",
        )
        .bind(rule)
        .fetch_all(&world.pool)
        .await
        .unwrap();
        states.push(rows);
    }
    assert_eq!(
        states,
        vec![
            vec![
                ("SUCCEEDED".to_string(), None),
                (
                    "BLOCKED".to_string(),
                    Some("audience_cannot_read".to_string())
                )
            ],
            vec![
                ("SUCCEEDED".to_string(), None),
                ("SUCCEEDED".to_string(), None)
            ],
        ],
        "the person who cannot read the Project is refused, the one who can is told"
    );
    let key: String = sqlx::query_scalar(
        "SELECT result_refs->>'key' FROM penfii.automation_run_steps WHERE step_no=1 AND result_refs ? 'key' LIMIT 1",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let (status, inbox) = get_as(
        world,
        &outsider_cookie,
        &format!("/v1/workspaces/{}/inbox?limit=100", world.workspace_id),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{inbox}");
    assert!(
        !inbox.to_string().contains(&key),
        "the key of a ticket the person cannot read reached their Inbox: {inbox}"
    );
}

/// PFI-119 review (SHOULD-FIX 1): a copy carries the title and description of the Ticket it copies, so the copied
/// Ticket is a text source of the step even when no `{{...}}` variable is in its params. Through the runner:
/// - a copy into a Project whose people cannot read the source: refused (`audience_cannot_read`), nothing is written;
/// - the same copy when those people can read the source, and a copy inside the source's own Project: made;
/// - a mirror in that Project and a move into it are not text carried into a new place (see docs/automation.md):
///   the mirror's card is shown only to those who read the source, and a move is the product's own move.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_carries_the_text_of_the_ticket_it_copies_to_the_readers_of_the_destination(
    pool: PgPool,
) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    struct Case {
        name: &'static str,
        /// The action, given the destination Project and its first status.
        step: fn(&str, Uuid) -> Value,
        /// The person who reads the destination also reads the source Project.
        reads_source: bool,
        /// Whether the action runs in the destination Project or in the source's own.
        expect: (&'static str, Option<&'static str>),
        tickets_in_destination: i64,
    }
    let cases = [
        Case {
            name: "copy into a Project whose people cannot read the source",
            step: |to, _| json!({"kind": "copy_ticket", "params": {"projectId": to}}),
            reads_source: false,
            expect: ("BLOCKED", Some("audience_cannot_read")),
            tickets_in_destination: 0,
        },
        Case {
            name: "copy into a Project whose people can read the source",
            step: |to, _| json!({"kind": "copy_ticket", "params": {"projectId": to}}),
            reads_source: true,
            expect: ("SUCCEEDED", None),
            tickets_in_destination: 1,
        },
        Case {
            name: "mirror into a Project whose people cannot read the source",
            step: |to, status| json!({"kind": "mirror_ticket", "params": {"projectId": to, "statusId": status}}),
            reads_source: false,
            expect: ("SUCCEEDED", None),
            tickets_in_destination: 0,
        },
        Case {
            name: "move into a Project whose people cannot read the source",
            step: |to, _| json!({"kind": "move_ticket", "params": {"projectId": to}}),
            reads_source: false,
            expect: ("SUCCEEDED", None),
            tickets_in_destination: 1,
        },
    ];
    for (n, case) in cases.iter().enumerate() {
        let (source_project, _) =
            new_project(world, world.workspace_id, &format!("CopyS{n}")).await;
        let (destination, _) = new_project(world, world.workspace_id, &format!("CopyD{n}")).await;
        let (reader, _) = invite_member(world, world.workspace_id, "MEMBER").await;
        grant(world, &destination, reader, "VIEWER").await;
        if case.reads_source {
            grant(world, &source_project, reader, "VIEWER").await;
        }
        let status = status_of(world, &destination, "NOT_STARTED").await;
        let rule = active_workspace_rule(
            world,
            json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                    "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
                "branches": [{"actions": [(case.step)(&destination, status)]}],
                "scope": {"projectIds": [source_project, destination], "channelIds": []}
            }),
        )
        .await;
        let (source, revision) = ticket_in(world, &source_project, "the-secret-title").await;
        prioritise(world, source, revision, "HIGH").await;
        settle(world).await;
        let steps: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r
             ON r.id = s.run_id WHERE r.rule_id=$1 ORDER BY r.seq, s.step_no",
        )
        .bind(rule)
        .fetch_all(&world.pool)
        .await
        .unwrap();
        assert_eq!(
            steps,
            vec![(case.expect.0.to_string(), case.expect.1.map(str::to_string))],
            "{}",
            case.name
        );
        let in_destination: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.tickets WHERE project_id=$1 AND purged_at IS NULL",
        )
        .bind(destination.parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
        assert_eq!(in_destination, case.tickets_in_destination, "{}", case.name);
        if !case.reads_source && case.name.starts_with("mirror") {
            let mut conn = world.pool.acquire().await.unwrap();
            let readable = penfii_core::visibility::tickets(&mut conn, reader, &[source])
                .await
                .unwrap();
            assert!(
                readable.is_empty(),
                "a mirror must not let the destination's people read the source"
            );
        }
    }
    // A copy inside the source's own Project is read by the people who read the source.
    let (project, _) = new_project(world, world.workspace_id, "CopyHome").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
            "branches": [{"actions": [{"kind": "copy_ticket", "params": {}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (source, revision) = ticket_in(world, &project, "home-copy").await;
    prioritise(world, source, revision, "HIGH").await;
    settle(world).await;
    assert_eq!(
        runs(world, rule).await,
        vec![("SUCCEEDED".to_string(), None)],
        "a copy inside the Project of its source is made"
    );
}

/// fix2 step 1, the lead's review of cc862bf: only a PRIVATE origin channel hides a ticket from its Project. Text goes
/// where everyone who reads it may read every ticket it names, judged by the product's own read rules:
/// - a ticket made in a PUBLIC channel of the Project, announced in another channel of the Project: sent;
/// - such a ticket listed in a comment on a ticket without a channel: sent;
/// - a ticket of a PRIVATE channel announced in that same private channel: sent;
/// - `{{ticket.id}}` alone names no source: sent even from a private ticket;
/// - a workspace-wide channel (no Project; people outside the Project read it): blocked, unless it is an accepted
///   disclosure destination.
/// The Project here is limited (only its own people), so its PUBLIC channel is read by the Project's people only.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rule_text_goes_where_everyone_who_reads_it_may_read_its_tickets(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    // Someone outside the Project reads the workspace-wide channel.
    let (_outsider, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let wide = super::channel(world, world.workspace_id, "everyone-wide", "PUBLIC").await;

    struct Case {
        name: &'static str,
        origin: &'static str,
        step: fn(Uuid, Uuid, Uuid, Uuid) -> Value,
        disclosure: bool,
        expect: (&'static str, Option<&'static str>),
    }
    let cases = [
        Case {
            name: "public-origin to another channel of the Project",
            origin: "PUBLIC",
            step: |_, _, other, _| json!({"kind": "send_channel_message", "params": {"channelId": other, "text": "{{ticket.key}} {{ticket.title}}"}}),
            disclosure: false,
            expect: ("SUCCEEDED", None),
        },
        Case {
            name: "public-origin hit listed on a ticket without a channel",
            origin: "PUBLIC",
            step: |_, _, _, _| json!({"kind": "comment", "params": {"text": "{{search.list}}"}}),
            disclosure: false,
            expect: ("SUCCEEDED", None),
        },
        Case {
            name: "private-origin to its own private channel",
            origin: "PRIVATE",
            step: |_, origin, _, _| json!({"kind": "send_channel_message", "params": {"channelId": origin, "text": "{{ticket.key}} {{ticket.title}}"}}),
            disclosure: false,
            expect: ("SUCCEEDED", None),
        },
        Case {
            name: "private-origin id only to another channel of the Project",
            origin: "PRIVATE",
            step: |_, _, other, _| json!({"kind": "send_channel_message", "params": {"channelId": other, "text": "changed: {{ticket.id}}"}}),
            disclosure: false,
            expect: ("SUCCEEDED", None),
        },
        Case {
            name: "private-origin to another channel of the Project",
            origin: "PRIVATE",
            step: |_, _, other, _| json!({"kind": "send_channel_message", "params": {"channelId": other, "text": "{{ticket.title}}"}}),
            disclosure: false,
            expect: ("BLOCKED", Some("audience_cannot_read")),
        },
        Case {
            name: "no channel to a workspace-wide channel",
            origin: "NONE",
            step: |_, _, _, wide| json!({"kind": "send_channel_message", "params": {"channelId": wide, "text": "{{ticket.title}}"}}),
            disclosure: false,
            expect: ("BLOCKED", Some("audience_cannot_read")),
        },
        Case {
            name: "no channel to a workspace-wide channel accepted as a disclosure destination",
            origin: "NONE",
            step: |_, _, _, wide| json!({"kind": "send_channel_message", "params": {"channelId": wide, "text": "{{ticket.title}}"}}),
            disclosure: true,
            expect: ("SUCCEEDED", None),
        },
    ];
    for (n, case) in cases.iter().enumerate() {
        let (project, _) = new_project(world, world.workspace_id, &format!("Aud{n}")).await;
        let project_id: Uuid = project.parse().unwrap();
        // A person of the Project who is in no private channel.
        let (editor, _) = invite_member(world, world.workspace_id, "MEMBER").await;
        grant(world, &project, editor, "EDITOR").await;
        let mut rooms = Vec::new();
        for (suffix, visibility) in [
            (
                "origin",
                if case.origin == "PRIVATE" {
                    "PRIVATE"
                } else {
                    "PUBLIC"
                },
            ),
            ("other", "PUBLIC"),
        ] {
            let room = super::channel(
                world,
                world.workspace_id,
                &format!("aud{n}-{suffix}"),
                visibility,
            )
            .await;
            sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
                .bind(room)
                .bind(project_id)
                .execute(&world.pool)
                .await
                .unwrap();
            rooms.push(room);
        }
        let (origin, other) = (rooms[0], rooms[1]);
        let step = (case.step)(project_id, origin, other, wide);
        let mut scope = json!({"projectIds": [project], "channelIds": [origin, other, wide]});
        if case.disclosure {
            scope["disclosureChannelIds"] = json!([wide]);
        }
        let rule = active_rule(
            world,
            &project,
            json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                    "filter": {"field": "priority", "operator": "changedTo", "value": "HIGH"}},
                "search": {"limit": 5, "filter": {"field": "statusCategory", "operator": "is", "value": "NOT_STARTED"}},
                "branches": [{"actions": [step]}],
                "scope": scope
            }),
        )
        .await;
        // The run's ticket is in the origin channel, except for the search case, where the hit is and the run's
        // ticket (the comment's place) has no channel.
        let (source, revision) = ticket_in(world, &project, &format!("aud{n}-source")).await;
        let searched = case.name.contains("listed");
        if case.origin != "NONE" {
            in_channel(world, source, origin).await;
        }
        let trigger = if searched {
            let (plain, revision) = ticket_in(world, &project, &format!("aud{n}-plain")).await;
            prioritise(world, plain, revision, "HIGH").await;
            plain
        } else {
            prioritise(world, source, revision, "HIGH").await;
            source
        };
        let _ = trigger;
        settle(world).await;
        let got: (String, Option<String>) = sqlx::query_as(
            "SELECT s.state, s.error_code FROM penfii.automation_run_steps s JOIN penfii.automation_runs r
             ON r.id = s.run_id WHERE r.rule_id=$1 ORDER BY r.seq DESC LIMIT 1",
        )
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        assert_eq!(
            (got.0.as_str(), got.1.as_deref()),
            case.expect,
            "{}",
            case.name
        );
    }
}

/// fix2 step 1: a rule whose text cannot go where it is meant to (`audience_cannot_read`) is not left blocking quietly.
/// Five such runs in a row stop it like five failures, and its owner is told in words (the "stopped" notice).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn five_runs_blocked_by_their_audience_stop_the_rule_and_tell_its_owner(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Unheard").await;
    let project_id: Uuid = project.parse().unwrap();
    let (editor, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, editor, "EDITOR").await;
    let mut rooms = Vec::new();
    for (name, visibility) in [("unheard-room", "PRIVATE"), ("unheard-open", "PUBLIC")] {
        let room = super::channel(world, world.workspace_id, name, visibility).await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(project_id)
            .execute(&world.pool)
            .await
            .unwrap();
        rooms.push(room);
    }
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
            "branches": [{"actions": [{"kind": "send_channel_message",
                "params": {"channelId": rooms[1], "text": "{{ticket.title}} changed"}}]}],
            "scope": {"projectIds": [project], "channelIds": rooms}
        }),
    )
    .await;
    let (ticket, mut revision) = ticket_in(world, &project, "Private plan").await;
    in_channel(world, ticket, rooms[0]).await;
    for n in 0..5 {
        revision = retitle(world, ticket, revision, &format!("Private plan {n}")).await;
        settle(world).await;
    }
    let all = runs(world, rule).await;
    assert_eq!(all.len(), 5, "{all:?}");
    assert!(
        all.iter().all(|(s, r)| s == "BLOCKED_PERMISSION" && r.as_deref() == Some("audience_cannot_read")),
        "{all:?}"
    );
    let (state, reason): (String, Option<String>) =
        sqlx::query_as("SELECT state, suspended_reason FROM penfii.automation_rules WHERE id=$1")
            .bind(rule)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(
        (state.as_str(), reason.as_deref()),
        ("SUSPENDED", Some("REPEATED_FAILURES"))
    );
    // The "stopped" notice is delivered by the next pass of the event consumers.
    settle(world).await;
    let (status, inbox) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{}/inbox?limit=100", world.workspace_id),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        inbox["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["params"]["ruleId"] == json!(rule)
                || i.to_string().contains(&rule.to_string())),
        "{inbox}"
    );
}

/// One person of every kind a Ticket's readers come in, and Tickets of one Project with each kind of origin channel.
struct Readers {
    people: Vec<Uuid>,
    tickets: Vec<Uuid>,
    project: Uuid,
    group: Uuid,
}

async fn every_kind_of_reader(world: &World) -> Readers {
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, "SetRule").await;
    let project_id: Uuid = project.parse().unwrap();
    let mut people = Vec::new();
    for _ in 0..8 {
        people.push(invite_member(world, ws, "MEMBER").await.0);
    }
    let [
        direct,
        by_team,
        by_group,
        team_no_role,
        none,
        inactive,
        in_private,
        in_team,
    ] = people[..]
    else {
        unreachable!()
    };
    for person in [direct, inactive, in_private, in_team] {
        grant(world, &project, person, "VIEWER").await;
    }
    let exec = |sql: &'static str, a: Uuid, b: Uuid| {
        let pool = world.pool.clone();
        async move {
            sqlx::query(sql)
                .bind(a)
                .bind(b)
                .execute(&pool)
                .await
                .unwrap()
        }
    };
    let (team, quiet_team, group) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    exec(
        "INSERT INTO penfii.teams(id,workspace_id,name) VALUES($1,$2,'set-team')",
        team,
        ws,
    )
    .await;
    exec(
        "INSERT INTO penfii.teams(id,workspace_id,name) VALUES($1,$2,'set-quiet')",
        quiet_team,
        ws,
    )
    .await;
    exec(
        "INSERT INTO penfii.team_members(team_id,user_id,role) VALUES($1,$2,'MEMBER')",
        team,
        by_team,
    )
    .await;
    exec(
        "INSERT INTO penfii.team_members(team_id,user_id,role) VALUES($1,$2,'MEMBER')",
        team,
        in_team,
    )
    .await;
    exec(
        "INSERT INTO penfii.team_members(team_id,user_id,role) VALUES($1,$2,'MEMBER')",
        quiet_team,
        team_no_role,
    )
    .await;
    exec(
        "INSERT INTO penfii.project_teams(project_id,team_id,access_role) VALUES($1,$2,'VIEWER')",
        project_id,
        team,
    )
    .await;
    exec(
        "INSERT INTO penfii.project_teams(project_id,team_id,access_role) VALUES($1,$2,NULL)",
        project_id,
        quiet_team,
    )
    .await;
    exec(
        "INSERT INTO penfii.groups(id,workspace_id,name) VALUES($1,$2,'set-group')",
        group,
        ws,
    )
    .await;
    exec(
        "INSERT INTO penfii.group_members(group_id,user_id) VALUES($1,$2)",
        group,
        by_group,
    )
    .await;
    exec(
        "INSERT INTO penfii.project_group_grants(project_id,group_id,role) VALUES($1,$2,'VIEWER')",
        project_id,
        group,
    )
    .await;
    exec("UPDATE penfii.workspace_members SET state='INACTIVE', deactivated_at=now() WHERE user_id=$1 AND workspace_id=$2", inactive, ws).await;
    let mut tickets = Vec::new();
    let (plain, _) = ticket_in(world, &project, "set-plain").await;
    tickets.push(plain);
    for (name, visibility, in_project, team_of) in [
        ("set-public", "PUBLIC", true, None),
        ("set-private", "PRIVATE", true, None),
        ("set-team-public", "PUBLIC", true, Some(team)),
        ("set-wide", "PUBLIC", false, None),
    ] {
        let room = super::channel(world, ws, name, visibility).await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2, team_id=$3 WHERE id=$1")
            .bind(room)
            .bind(in_project.then_some(project_id))
            .bind(team_of)
            .execute(&world.pool)
            .await
            .unwrap();
        if visibility == "PRIVATE" {
            exec("INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')", room, in_private).await;
        }
        let (ticket, _) = ticket_in(world, &project, name).await;
        in_channel(world, ticket, room).await;
        tickets.push(ticket);
    }
    Readers {
        people: vec![
            world.owner_id,
            direct,
            by_team,
            by_group,
            team_no_role,
            none,
            inactive,
            in_private,
            in_team,
        ],
        tickets,
        project: project_id,
        group,
    }
}

/// The people a Ticket change is told to are asked for all at once (`work_live`), by the set form of the rule. Told
/// exactly: whoever `visibility::tickets_in_any_state` says may read the Ticket, asked one person at a time.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_work_notice_goes_to_exactly_those_who_may_read_the_ticket(pool: PgPool) {
    use penfii_core::events::{EventRow, ExternalConsumer};
    use penfii_core::work::work_live::WorkLiveConsumer;
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let Readers {
        people,
        tickets,
        project,
        group,
    } = every_kind_of_reader(world).await;
    sqlx::query(
        "INSERT INTO penfii.subscriptions(user_id, workspace_id, target_kind, target_id, mode)
         SELECT person, $3, 'TICKET', ticket, 'EXPLICIT' FROM unnest($1::uuid[]) person, unnest($2::uuid[]) ticket
         ON CONFLICT DO NOTHING",
    )
    .bind(&people)
    .bind(&tickets)
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    // A follower who may read and has opted out.
    let (muted, _) = invite_member(world, ws, "MEMBER").await;
    grant(world, &project.to_string(), muted, "VIEWER").await;
    sqlx::query(
        "INSERT INTO penfii.subscriptions(user_id, workspace_id, target_kind, target_id, mode)
         SELECT $1, $3, 'TICKET', ticket, 'OPT_OUT' FROM unnest($2::uuid[]) ticket",
    )
    .bind(muted)
    .bind(&tickets)
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    assert!(
        !penfii_core::visibility::tickets_in_any_state(
            &mut world.pool.acquire().await.unwrap(),
            muted,
            &tickets[..1],
        )
        .await
        .unwrap()
        .is_empty(),
        "they may read, and are still not told"
    );
    let (sender, mut heard) = tokio::sync::broadcast::channel(64);
    let consumer = WorkLiveConsumer::new(sender);
    let mut told_in_all = Vec::new();
    for (phase, change) in [
        ("as built", None),
        // Neither of these takes a reader away.
        (
            "a Ticket in the trash",
            Some((
                "UPDATE penfii.tickets SET trashed_at=now(), trashed_by=created_by WHERE id=$1",
                tickets[0],
            )),
        ),
        (
            "the Project archived",
            Some((
                "UPDATE penfii.projects SET archived_at=now(), archived_by=(SELECT id FROM penfii.users LIMIT 1)
                 WHERE id=$1",
                project,
            )),
        ),
        (
            "the Group deleted",
            Some((
                "UPDATE penfii.groups SET deleted_at=now() WHERE id=$1",
                group,
            )),
        ),
        (
            "the Project in the trash",
            Some((
                "UPDATE penfii.projects SET trashed_at=now(), trashed_by=(SELECT id FROM penfii.users LIMIT 1)
                 WHERE id=$1",
                project,
            )),
        ),
    ] {
        if let Some((sql, id)) = change {
            sqlx::query(sql)
                .bind(id)
                .execute(&world.pool)
                .await
                .unwrap();
        }
        let mut told_now = 0;
        for ticket in &tickets {
            let event = EventRow {
                event_id: Uuid::new_v4(),
                seq: 1,
                workspace_id: ws,
                target_kind: "TICKET".into(),
                target_id: *ticket,
                target_version: None,
                kind: "ticket.updated".into(),
                actor_user_id: None,
                command_id: Uuid::new_v4(),
                facts: json!({}),
                security_context: json!({}),
                occurred_at: chrono::Utc::now(),
            };
            consumer.handle(&world.pool, &event).await.unwrap();
            let mut told = std::collections::BTreeSet::new();
            while let Ok(notice) = heard.try_recv() {
                if let penfii_core::ChangeNotice::Work { user_ids, .. } = notice {
                    told.extend(user_ids.iter().copied());
                }
            }
            let mut expected = std::collections::BTreeSet::new();
            let mut conn = world.pool.acquire().await.unwrap();
            for person in &people {
                if !penfii_core::visibility::tickets_in_any_state(&mut conn, *person, &[*ticket])
                    .await
                    .unwrap()
                    .is_empty()
                {
                    expected.insert(*person);
                }
            }
            assert_eq!(told, expected, "{phase}, ticket {ticket}");
            told_now += told.len();
        }
        told_in_all.push(told_now);
    }
    // A trashed Ticket and an archived Project are told as before; the Group and the trashed Project take readers away.
    assert!(
        told_in_all[0] == told_in_all[1]
            && told_in_all[1] == told_in_all[2]
            && told_in_all[2] > told_in_all[3]
            && told_in_all[3] > told_in_all[4],
        "{told_in_all:?}"
    );
}

/// R3: the audience check asks the ticket read rule of many people in one query. It must answer exactly as
/// `visibility::tickets` does, for every way of being in a Project (direct, Team, group, none, inactive) and every kind
/// of origin channel (none, public, private, a Team's public channel, workspace-wide).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_set_rule_for_reading_a_ticket_is_visibility_tickets(pool: PgPool) {
    use penfii_core::automation::audience::{Audience, check};
    use penfii_core::automation::definition::Scope;
    let world = &World::new(pool).await;
    let Readers {
        people, tickets, ..
    } = every_kind_of_reader(world).await;
    let mut readable_somewhere = 0;
    for person in people {
        for ticket in &tickets {
            // One connection at a time: a test that holds one while it asks for a second can starve on a busy runner
            // (every test pool draws from one parent pool of 20 connections; see `docs/development.md`).
            let expected = {
                let mut conn = world.pool.acquire().await.unwrap();
                penfii_core::visibility::tickets(&mut conn, person, &[*ticket])
                    .await
                    .unwrap()
                    .contains(ticket)
            };
            let checked = check(
                &world.pool,
                &Scope::default(),
                &Audience::Person(person),
                &[*ticket],
            )
            .await;
            // A refusal is the answer "no"; any other failure (a connection that never came) is not an answer.
            let got = match &checked {
                Ok(()) => true,
                Err(failure) if failure.code == "audience_cannot_read" => false,
                Err(other) => panic!("the check failed instead of answering: {other:?}"),
            };
            assert_eq!(got, expected, "person {person} ticket {ticket}");
            readable_somewhere += usize::from(expected);
        }
    }
    // The cases differ: some read, some do not.
    assert!(
        readable_somewhere > 5 && readable_somewhere < 45,
        "{readable_somewhere}"
    );
}

/// R3 measurement, run by hand: `cargo test --test integration -- --ignored audience_check_with_two_thousand`. A
/// Workspace of 2,000 people who all read the Project; prints the time of one check for the common case (decided
/// without listing people) and the worst cases (every reader asked).
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore]
async fn audience_check_with_two_thousand_people(pool: PgPool) {
    use penfii_core::automation::audience::{Audience, check};
    use penfii_core::automation::definition::Scope;
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, "Big").await;
    let project_id: Uuid = project.parse().unwrap();
    sqlx::query(
        "WITH u AS (INSERT INTO penfii.users(id,email,email_key,display_name)
                    SELECT gen_random_uuid(), 'big'||n||'@penfii.test', 'big'||n||'@penfii.test', 'Big '||n
                    FROM generate_series(1,2000) n RETURNING id),
              m AS (INSERT INTO penfii.workspace_members(workspace_id,user_id,role) SELECT $1, id, 'MEMBER' FROM u RETURNING user_id)
         INSERT INTO penfii.project_user_grants(project_id,user_id,role) SELECT $2, user_id, 'VIEWER' FROM m",
    )
    .bind(ws)
    .bind(project_id)
    .execute(&world.pool)
    .await
    .unwrap();
    let open = super::channel(world, ws, "big-open", "PUBLIC").await;
    let private = super::channel(world, ws, "big-private", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id = ANY($1)")
        .bind(vec![open, private])
        .bind(project_id)
        .execute(&world.pool)
        .await
        .unwrap();
    // Everyone is in the private channel too, so the worst allowed case asks all 2,000 of every source.
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role)
         SELECT $1, user_id, 'MEMBER' FROM penfii.workspace_members WHERE workspace_id=$2 ON CONFLICT DO NOTHING",
    )
    .bind(private)
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    let (plain, _) = ticket_in(world, &project, "big-plain").await;
    let (secret, _) = ticket_in(world, &project, "big-secret").await;
    let (target, _) = ticket_in(world, &project, "big-target").await;
    in_channel(world, secret, private).await;
    let lonely = super::channel(world, ws, "big-lonely", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(lonely)
        .bind(project_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (hidden, _) = ticket_in(world, &project, "big-hidden").await;
    in_channel(world, hidden, lonely).await;
    let scope = Scope::default();
    for (name, audience, sources, allowed) in [
        (
            "common: open source -> channel of the Project",
            Audience::Channel(open),
            vec![plain],
            true,
        ),
        (
            "common: open source -> comment on a ticket",
            Audience::Ticket(target),
            vec![plain],
            true,
        ),
        (
            "worst allowed: private source -> channel, 2,000 readers",
            Audience::Channel(open),
            vec![secret, plain],
            true,
        ),
        (
            "worst allowed: private source -> comment, 2,000 readers",
            Audience::Ticket(target),
            vec![secret],
            true,
        ),
        (
            "blocked: hidden source -> channel",
            Audience::Channel(open),
            vec![hidden],
            false,
        ),
    ] {
        let started = std::time::Instant::now();
        let got = check(&world.pool, &scope, &audience, &sources)
            .await
            .is_ok();
        let first = started.elapsed();
        let started = std::time::Instant::now();
        for _ in 0..10 {
            check(&world.pool, &scope, &audience, &sources).await.ok();
        }
        println!(
            "R3 {name}: first {first:?}, mean of 10 {:?}",
            started.elapsed() / 10
        );
        assert_eq!(got, allowed, "{name}");
    }
}

/// F4 (step 19): the audience check and the step's write are two moments. The order is controlled here, not timed: the
/// check passes (only the owner reads the private destination, and the owner reads the private source ticket), then a
/// Project admin who may not read that ticket is added to the destination, then the step's effect runs. The write
/// asks again inside its own transaction and is refused as `audience_cannot_read`; nothing is posted.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reader_added_between_the_check_and_the_write_never_gets_the_text(pool: PgPool) {
    use penfii_core::automation::{actions, audience, definition::Scope};
    actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Between").await;
    let project_id: Uuid = project.parse().unwrap();
    let (admin, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    grant(world, &project, admin, "ADMIN").await;
    let mut rooms = Vec::new();
    for name in ["Between-dest", "Between-src"] {
        let room = super::channel(world, world.workspace_id, name, "PRIVATE").await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(project_id)
            .execute(&world.pool)
            .await
            .unwrap();
        rooms.push(room);
    }
    let (dest, src) = (rooms[0], rooms[1]);
    let (secret, _) = ticket_in(world, &project, "secret-between").await;
    in_channel(world, secret, src).await;

    let scope = Scope {
        project_ids: vec![project_id],
        channel_ids: vec![dest, src],
        disclosure_channel_ids: Vec::new(),
    };
    let ctx = |idem: &'static str| actions::StepContext {
        sources: &[],
        pool: &world.pool,
        workspace_id: world.workspace_id,
        approver: world.owner_id,
        ticket_id: None,
        idem,
        scope: &scope,
        changes: None,
    };
    let params = json!({"channelId": dest, "text": "Built from the secret ticket"});
    let target = audience::Audience::Channel(dest);
    let sources = [secret];
    let posted = |pool: PgPool| async move {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM penfii.messages WHERE conversation_id=$1",
        )
        .bind(dest)
        .fetch_one(&pool)
        .await
        .unwrap()
    };

    // The check passes: whoever reads the destination reads the source.
    audience::check(&world.pool, &scope, &target, &sources)
        .await
        .expect("the owner alone reads the destination");
    // Between the check and the write, a reader who may not read the source is added to the destination.
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
    )
    .bind(dest)
    .bind(admin)
    .execute(&world.pool)
    .await
    .unwrap();
    let failure = audience::execute_guarded(
        &ctx("s19-f4-a"),
        "send_channel_message",
        &params,
        Some(target),
        &sources,
    )
    .await
    .expect_err("the write asks again");
    assert_eq!(failure.code, "audience_cannot_read");
    assert_eq!(failure.run_state, "BLOCKED_PERMISSION");
    assert_eq!(posted(world.pool.clone()).await, 0, "nothing was posted");

    // The same write goes out when the added reader may read the source too.
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
    )
    .bind(src)
    .bind(admin)
    .execute(&world.pool)
    .await
    .unwrap();
    audience::execute_guarded(
        &ctx("s19-f4-b"),
        "send_channel_message",
        &params,
        Some(target),
        &sources,
    )
    .await
    .expect("every reader may read the source now");
    assert_eq!(posted(world.pool.clone()).await, 1);
}

/// The Tickets a schedule targets are the first ones, in creation order, that match the filter, up to the cap, however
/// the candidates are read (PFI-136 reads several at a time and must give what a one-by-one read gives).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_schedule_targets_the_first_matching_tickets_in_creation_order_up_to_the_cap(
    pool: PgPool,
) {
    use penfii_core::automation::schedule;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Order").await;
    let mut matching = Vec::new();
    for n in 0..140 {
        let even = n % 3 != 1;
        let (id, _) = ticket_in(
            world,
            &project,
            &format!("{} {n}", if even { "pick" } else { "skip" }),
        )
        .await;
        if even {
            matching.push(id);
        }
    }
    assert!(
        matching.len() > schedule::MAX_TARGETS + 20,
        "{}",
        matching.len()
    );
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00",
                "targetFilter": {"field": "title", "operator": "startsWith", "value": "pick"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "x {{ticket.key}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    rewind(world, rule, 1).await;
    let queued = schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    assert_eq!(queued, schedule::MAX_TARGETS);
    let mut targeted: Vec<Uuid> = sqlx::query_scalar(
        "SELECT target_ticket_id FROM penfii.automation_runs WHERE rule_id=$1 AND state='QUEUED'",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let mut expected = matching[..schedule::MAX_TARGETS].to_vec();
    targeted.sort();
    expected.sort();
    assert_eq!(
        targeted, expected,
        "the first 50 matching Tickets, not any other 50"
    );
}

/// The pass that picks the targets of a schedule stops at the cap while it has read the next candidates: none of those
/// reads may be cut off half-way. A read cancelled after its `BEGIN` was sent leaves its connection inside an open
/// transaction; the runs queued and the day looked at, written on that connection by the next caller, were then
/// uncommitted and invisible to every other connection (the failure of the test above on a slow machine, PFI-136).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_schedule_pass_that_stops_at_the_cap_leaves_no_connection_in_a_transaction(pool: PgPool) {
    use penfii_core::automation::schedule;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Cap").await;
    for n in 0..60 {
        ticket_in(world, &project, &format!("pick {n}")).await;
    }
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00",
                "targetFilter": {"field": "title", "operator": "startsWith", "value": "pick"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "x {{ticket.key}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    schedule::run_due(&world.pool, Some(world.workspace_id))
        .await
        .unwrap();
    // The same pass again and again, each one reading past the 50th target. What it queues is written through the pool and
    // must be seen by every connection of it: a connection that was left inside a transaction keeps its writes to itself.
    for pass in 0..25 {
        sqlx::query("DELETE FROM penfii.automation_runs WHERE rule_id=$1")
            .bind(rule)
            .execute(&world.pool)
            .await
            .unwrap();
        rewind(world, rule, 1).await;
        let queued = schedule::run_due(&world.pool, Some(world.workspace_id))
            .await
            .unwrap();
        assert_eq!(queued, schedule::MAX_TARGETS, "pass {pass}");
        let mut held = Vec::new();
        for _ in 0..4 {
            held.push(world.pool.acquire().await.unwrap());
        }
        for connection in &mut held {
            let seen: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM penfii.automation_runs WHERE rule_id=$1 AND state='QUEUED'",
            )
            .bind(rule)
            .fetch_one(&mut **connection)
            .await
            .unwrap();
            assert_eq!(
                seen,
                schedule::MAX_TARGETS as i64,
                "pass {pass}: a connection of the pool does not see the runs that were queued"
            );
        }
    }
}

/// Cost of choosing the targets of a scheduled rule (`--ignored`, prints): a Project with 600 live tickets, a rule whose
/// filter matches none of them (all 500 candidates are read, one by one) and a rule whose filter matches all (the pass
/// stops at the 50th target).
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "a measurement, run by hand with --ignored --nocapture"]
async fn schedule_target_selection_cost(pool: PgPool) {
    use penfii_core::automation::schedule;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Cost").await;
    for n in 0..600 {
        ticket_in(world, &project, &format!("load {n}")).await;
    }
    for (name, filter) in [
        (
            "filter matches none (500 candidates read)",
            json!({"field": "priority", "operator": "is", "value": "HIGH"}),
        ),
        (
            "filter matches every ticket (stops at 50)",
            json!({"field": "title", "operator": "startsWith", "value": "load"}),
        ),
    ] {
        let rule = active_rule(
            world,
            &project,
            json!({
                "schema": 1,
                "trigger": {"kind": "SCHEDULE", "every": {"kind": "DAILY"}, "time": "00:00", "targetFilter": filter},
                "branches": [{"actions": [{"kind": "comment", "params": {"text": "x {{ticket.key}}"}}]}],
                "scope": {"projectIds": [project], "channelIds": []},
                "settings": {"timeZone": "UTC"}
            }),
        )
        .await;
        schedule::run_due(&world.pool, Some(world.workspace_id))
            .await
            .unwrap();
        rewind(world, rule, 1).await;
        let started = std::time::Instant::now();
        let queued = schedule::run_due(&world.pool, Some(world.workspace_id))
            .await
            .unwrap();
        println!(
            "SCHEDULE targets, {name}: {queued} runs queued in {:?}",
            started.elapsed()
        );
        sqlx::query("UPDATE penfii.automation_rules SET state='DISABLED' WHERE id=$1")
            .bind(rule)
            .execute(&world.pool)
            .await
            .unwrap();
    }
}

/// Queues a finished (or, for `QUEUED` and `RUNNING`, unfinished) run of `rule` that began `age` ago.
async fn run_aged(world: &World, rule: Uuid, state: &str, age: &str) {
    sqlx::query(
        "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,approval_id,trigger_kind,dedupe_key,state,created_at,finished_at)
         SELECT gen_random_uuid(), workspace_id, id, active_version_id, approval_id, 'MANUAL', 'aged-' || gen_random_uuid(), $2,
                now() - $3::interval, CASE WHEN $2 IN ('QUEUED','RUNNING') THEN NULL ELSE now() - $3::interval END
         FROM penfii.automation_rules WHERE id=$1",
    )
    .bind(rule)
    .bind(state)
    .bind(age)
    .execute(&world.pool)
    .await
    .unwrap();
}

async fn problems_of(world: &World, rule: Uuid) -> penfii_contracts::AutomationRecentProblems {
    rules::list_rules(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        None,
        None,
        None,
    )
    .await
    .unwrap()
    .into_iter()
    .find(|r| r.id == rule)
    .unwrap()
    .recent_problems
}

/// PFI-128: the list says how many runs of the last 7 days ended in a result that needs action, in one query for the
/// whole list, with the same definition the run log's `PROBLEMS` filter uses.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_rule_list_counts_the_failures_and_blocks_of_the_last_seven_days(pool: PgPool) {
    use penfii_core::automation::history::{self, RunFilter};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Recent").await;
    let mixed = active_rule(world, &project, comment_rule(&project, json!({}))).await;
    let blocked = active_rule(world, &project, comment_rule(&project, json!({}))).await;
    let quiet = active_rule(world, &project, comment_rule(&project, json!({}))).await;
    // Every kind that counts, inside the window; one at each side of its edge; every kind that does not count.
    for state in [
        "FAILED",
        "PARTIAL",
        "BLOCKED_PERMISSION",
        "BLOCKED_WORKFLOW",
        "BLOCKED_MAPPING",
        "BLOCKED_LOOP",
    ] {
        run_aged(world, mixed, state, "2 hours").await;
    }
    run_aged(world, mixed, "FAILED", "6 days 23 hours 59 minutes").await;
    run_aged(world, mixed, "FAILED", "7 days 1 minute").await;
    run_aged(world, mixed, "BLOCKED_PERMISSION", "30 days").await;
    for state in ["NO_MATCH", "SKIPPED", "CANCELED", "QUEUED", "RUNNING"] {
        run_aged(world, mixed, state, "1 hour").await;
    }
    run_aged(world, mixed, "SUCCEEDED", "1 minute").await;
    for _ in 0..3 {
        run_aged(world, blocked, "BLOCKED_PERMISSION", "1 day").await;
    }

    let seen = problems_of(world, mixed).await;
    assert_eq!(
        (seen.count, seen.window_days),
        (7, 7),
        "six kinds and the one just inside the window"
    );
    assert_eq!(
        seen.last_finished_state.as_deref(),
        Some("SUCCEEDED"),
        "the latest finished run succeeded: the rule has recovered"
    );
    assert!(seen.latest_at.is_some());
    let seen = problems_of(world, blocked).await;
    assert_eq!(seen.count, 3);
    assert_eq!(
        seen.last_finished_state.as_deref(),
        Some("BLOCKED_PERMISSION")
    );
    let seen = problems_of(world, quiet).await;
    assert_eq!(
        (seen.count, seen.latest_at, seen.last_finished_state),
        (0, None, None)
    );

    // A suspended rule keeps its state and its count; the detail carries the same numbers.
    sqlx::query("UPDATE penfii.automation_rules SET state='SUSPENDED', suspended_reason='REPEATED_FAILURES' WHERE id=$1")
        .bind(blocked)
        .execute(&world.pool)
        .await
        .unwrap();
    let listed = rules::list_rules(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let row = listed.iter().find(|r| r.id == blocked).unwrap();
    assert_eq!(
        (row.state.as_str(), row.recent_problems.count),
        ("SUSPENDED", 3)
    );
    let detail = rules::get_rule(&world.pool, world.owner_id, blocked)
        .await
        .unwrap();
    assert_eq!(detail.summary.recent_problems.count, 3);

    // The run log lists exactly those runs: `PROBLEMS` from the window's start, and one result alone still works.
    let window = history::list_runs(
        &world.pool,
        world.owner_id,
        mixed,
        &RunFilter {
            state: Some("PROBLEMS".into()),
            from: Some(problems_of(world, mixed).await.since),
            to: None,
        },
        200,
    )
    .await
    .unwrap();
    assert_eq!(window.runs.len(), 7);
    assert!(
        window
            .runs
            .iter()
            .all(|r| history::PROBLEM_STATES.contains(&r.state.as_str()))
    );
    let failed = history::list_runs(
        &world.pool,
        world.owner_id,
        mixed,
        &RunFilter {
            state: Some("FAILED".into()),
            ..RunFilter::default()
        },
        200,
    )
    .await
    .unwrap();
    assert_eq!(failed.runs.len(), 3);
    let all = history::list_workspace_runs(
        &world.pool,
        world.owner_id,
        world.workspace_id,
        None,
        &RunFilter {
            state: Some("PROBLEMS".into()),
            ..RunFilter::default()
        },
        200,
    )
    .await
    .unwrap();
    assert_eq!(
        all.runs.len(),
        9 + 3,
        "the runs outside the window are in the log, not in the count"
    );

    // Who may not manage rules sees neither the rules nor their counts, nor the runs (web and API share these calls).
    let (member, member_cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    let none = rules::list_rules(&world.pool, member, world.workspace_id, None, None, None)
        .await
        .unwrap();
    assert!(none.is_empty());
    let (status, body) = get_as(
        world,
        &member_cookie,
        &format!("/v1/workspaces/{}/automation/rules", world.workspace_id),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["rules"].as_array().map(Vec::len), Some(0), "{body}");
    let (status, _) = get_as(
        world,
        &member_cookie,
        &format!("/v1/automation/rules/{mixed}/runs?state=PROBLEMS"),
    )
    .await;
    assert!(
        status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN,
        "{status}"
    );
    let (status, body) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{}/automation/rules", world.workspace_id),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let row = body["rules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == mixed.to_string())
        .unwrap();
    assert_eq!(row["recentProblems"]["count"], 7);
    assert_eq!(row["recentProblems"]["lastFinishedState"], "SUCCEEDED");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_status_name_variable_writes_the_name_and_the_status_variable_still_writes_the_id(
    pool: PgPool,
) {
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Status names").await;
    let (todo, done) = (
        status_of(world, &project, "NOT_STARTED").await,
        status_of(world, &project, "DONE").await,
    );
    let name_of = async |id: Uuid| -> String {
        sqlx::query_scalar("SELECT name FROM penfii.workflow_statuses WHERE id=$1")
            .bind(id)
            .fetch_one(&world.pool)
            .await
            .unwrap()
    };
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text":
                "{{ticket.statusName}}|{{event.before.statusName}}|{{event.after.statusName}}|{{ticket.status}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, _) = ticket_in(world, &project, "Named").await;

    // A preview reads the ticket as it is, so before and after are its present status.
    let preview = history::preview(&world.pool, world.owner_id, rule, Some(ticket), None)
        .await
        .unwrap();
    let present = name_of(todo).await;
    assert_eq!(
        preview.actions[0].params.as_ref().unwrap()["text"],
        json!(format!("{present}|{present}|{present}|{todo}"))
    );

    move_to(world, ticket, done).await;
    settle(world).await;
    assert_eq!(runs(world, rule).await, vec![("SUCCEEDED".into(), None)]);
    let body: String =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    // A plain comment is stored with Markdown characters escaped.
    let expected = format!(
        "{after}|{present}|{after}|{done}",
        after = name_of(done).await
    );
    assert_eq!(body.replace('\\', ""), expected);
}

/// Lets the worker die after the first step's write has committed and before its record: the run stays RUNNING with
/// that step RUNNING and the next one PENDING, until its lease runs out.
async fn run_and_lose_the_first_step_record(world: &World) {
    sqlx::query("CREATE OR REPLACE FUNCTION penfii.lose_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the worker died'; END $$")
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER lose_record BEFORE UPDATE ON penfii.automation_run_steps FOR EACH ROW WHEN (NEW.state = 'SUCCEEDED' AND NEW.step_no = 1) EXECUTE FUNCTION penfii.lose_record()")
        .execute(&world.pool)
        .await
        .unwrap();
    deliver(world).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .expect_err("the step's record was lost");
    sqlx::query("DROP TRIGGER lose_record ON penfii.automation_run_steps")
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.automation_runs SET lease_until=now() - interval '1 second' WHERE state='RUNNING'")
        .execute(&world.pool)
        .await
        .unwrap();
}

/// The run of a rule whose second matching branch comments twice, with `event` of its steps failing as `name` for the
/// rows that satisfy `when`. The first branch does not match, so a plan is not simply every action of the rule.
async fn interrupted_two_comments(world: &World, event: &str, when: &str) -> (Uuid, Uuid) {
    let (project, _) = new_project(world, world.workspace_id, "Plan").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branchMode": "ALL",
            "branches": [
                {"when": {"field": "priority", "operator": "is", "value": "HIGH"},
                 "actions": [{"kind": "comment", "params": {"text": "never"}}]},
                {"actions": [
                    {"kind": "comment", "params": {"text": "one"}},
                    {"kind": "comment", "params": {"text": "two"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Planned").await;
    retitle(world, ticket, revision, "Planned 1").await;
    for sql in [
        "CREATE FUNCTION penfii.interrupt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$".to_owned(),
        format!("CREATE TRIGGER interrupt BEFORE {event} ON penfii.automation_run_steps FOR EACH ROW WHEN ({when}) EXECUTE FUNCTION penfii.interrupt()"),
    ] {
        sqlx::query(&sql)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    deliver(world).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .expect_err("the run was interrupted");
    sqlx::query("DROP TRIGGER interrupt ON penfii.automation_run_steps")
        .execute(&world.pool)
        .await
        .unwrap();
    (rule, ticket)
}

/// Takes the interrupted run again, once its lease has run out, and checks that both comments were made.
async fn continue_and_expect_both_comments(world: &World, rule: Uuid, ticket: Uuid) {
    sqlx::query("UPDATE penfii.automation_runs SET lease_until=now() - interval '1 second' WHERE rule_id=$1")
        .bind(rule)
        .execute(&world.pool)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, [("SUCCEEDED".to_owned(), None)]);
    assert_eq!(comments_on(world, ticket).await, 2);
    let steps: Vec<(i32, i32, String)> = sqlx::query_as(
        "SELECT s.step_no, s.branch_index, s.state FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
    )
    .bind(rule)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let done = "SUCCEEDED".to_owned();
    assert_eq!(steps, [(1, 1, done.clone()), (2, 1, done)]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_interrupted_while_planning_still_runs_every_step(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (rule, ticket) = interrupted_two_comments(world, "INSERT", "NEW.step_no = 2").await;
    continue_and_expect_both_comments(world, rule, ticket).await;
}

/// Up to 0.7.2 the steps of a run were written one at a time: a run can be in the database with only the first of them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_left_half_planned_by_an_earlier_version_is_completed(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (rule, ticket) = interrupted_two_comments(world, "UPDATE", "NEW.state = 'RUNNING'").await;
    sqlx::query("DELETE FROM penfii.automation_run_steps WHERE step_no = 2")
        .execute(&world.pool)
        .await
        .unwrap();
    continue_and_expect_both_comments(world, rule, ticket).await;
}

/// A failed step, the steps skipped after it and the run's end are recorded together: a run stopped between them would
/// later try the failed step again and go on to steps already marked skipped.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_step_is_recorded_with_the_end_of_its_run_or_not_at_all(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Ending").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            // The Ticket has no parent, so the first step fails.
            "branches": [{"actions": [
                {"kind": "comment", "target": "parent", "params": {"text": "up"}},
                {"kind": "comment", "params": {"text": "after"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Ending").await;
    retitle(world, ticket, revision, "Ending 1").await;
    for sql in [
        "CREATE FUNCTION penfii.interrupt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$",
        "CREATE TRIGGER interrupt BEFORE UPDATE ON penfii.automation_runs FOR EACH ROW WHEN (NEW.finished_at IS NOT NULL) EXECUTE FUNCTION penfii.interrupt()",
    ] {
        sqlx::query(sql).execute(&world.pool).await.unwrap();
    }
    deliver(world).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .expect_err("the run was interrupted");
    let steps = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT s.state FROM penfii.automation_run_steps s
             JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 ORDER BY s.step_no",
        )
        .bind(rule)
        .fetch_all(&world.pool)
        .await
        .unwrap()
    };
    assert_eq!(steps().await, ["RUNNING", "PENDING"]);

    sqlx::query("DROP TRIGGER interrupt ON penfii.automation_runs")
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.automation_runs SET lease_until=now() - interval '1 second' WHERE rule_id=$1")
        .bind(rule)
        .execute(&world.pool)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(steps().await[1], "SKIPPED");
    assert_ne!(runs(world, rule).await[0].0, "RUNNING");
    assert_eq!(comments_on(world, ticket).await, 0);
}

/// A ticket and a rule that runs `[kind, comment]` when its title changes; the title is changed, and the worker dies
/// after `kind` applied. Gives the rule, the Ticket and the Ticket's revision before the run.
async fn crashed_after_the_first_step(world: &World, kind: &str) -> (Uuid, Uuid, i64, Value) {
    let (project, _) = new_project(world, world.workspace_id, &format!("replay-{kind}")).await;
    let (target, _) = new_project(world, world.workspace_id, &format!("replay-{kind}-to")).await;
    let (status, above) = make_ticket(
        world,
        &project,
        &Uuid::new_v4().to_string(),
        json!({"title": "above", "hierarchyKind": "EPIC"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{above}");
    let params = match kind {
        "change_status" => json!({"statusId": status_of(world, &project, "IN_PROGRESS").await}),
        "assign" => json!({"assigneeId": world.owner_id}),
        "unassign" => json!({}),
        "update_fields" => json!({"priority": "HIGH"}),
        "set_parent" => json!({"parentId": above["id"]}),
        "move_ticket" => json!({"projectId": target}),
        _ => unreachable!(),
    };
    let rule = active_workspace_rule(
        world,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branches": [{"actions": [
                {"kind": kind, "params": params},
                {"kind": "comment", "params": {"text": "after"}}]}],
            "scope": {"projectIds": [project, target], "channelIds": []}
        }),
    )
    .await;
    let (ticket, mut revision) = ticket_in(world, &project, "Crashed").await;
    if kind == "unassign" {
        let (done, _) = update_ticket(
            &world.pool,
            world.owner_id,
            ticket,
            revision,
            TicketUpdate {
                assignee_id: Some(Some(world.owner_id)),
                ..Default::default()
            },
            &Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();
        revision = done.revision_no;
    }
    let revision = retitle(world, ticket, revision, "Crashed 1").await;
    run_and_lose_the_first_step_record(world).await;
    assert_eq!(
        revision_of(world, ticket).await,
        revision + 1,
        "{kind} applied"
    );
    assert_eq!(comments_on(world, ticket).await, 0);
    (rule, ticket, revision, above["id"].clone())
}

async fn revision_of(world: &World, ticket: Uuid) -> i64 {
    sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// What a step that wrote the Ticket answers must not depend on whether its record was lost on the way.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_step_replayed_after_its_write_applied_answers_from_the_write(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let mut seen = Vec::new();
    let mut expected = Vec::new();
    for kind in [
        "change_status",
        "assign",
        "unassign",
        "update_fields",
        "set_parent",
        "move_ticket",
    ] {
        let (rule, ticket, before, above) = crashed_after_the_first_step(world, kind).await;
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap();
        let refs: Value = sqlx::query_scalar(
            "SELECT coalesce(s.result_refs, 'null') FROM penfii.automation_run_steps s
             JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 AND s.step_no=1",
        )
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        let steps: Vec<(String, Option<String>)> = steps_of(world, rule)
            .await
            .into_iter()
            .map(|step| (step.2, step.3))
            .collect();
        seen.push((
            kind,
            runs(world, rule).await,
            steps,
            refs,
            revision_of(world, ticket).await - before,
            comments_on(world, ticket).await,
        ));
        let done = ("SUCCEEDED".to_owned(), None);
        expected.push((
            kind,
            vec![done.clone()],
            vec![done.clone(), done],
            match kind {
                "set_parent" => json!({"ticketId": ticket, "parentId": above}),
                "move_ticket" => json!({"ticketId": ticket, "tickets": 1, "losses": 0}),
                _ => json!({"ticketId": ticket, "revisionNo": before + 1}),
            },
            1,
            1,
        ));
    }
    assert_eq!(seen, expected);
}

/// The write stays; what comes after it is judged by what the approver may do now.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn after_a_replayed_step_the_next_one_is_refused_when_the_right_is_gone(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (rule, ticket, before, _) = crashed_after_the_first_step(world, "update_fields").await;
    // The Ticket goes into a private channel the approver is not in.
    let room = super::channel(world, world.workspace_id, "replay-room", "PRIVATE").await;
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1")
        .bind(room)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(ticket)
        .bind(room)
        .execute(&world.pool)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    let steps: Vec<(String, Option<String>)> = steps_of(world, rule)
        .await
        .into_iter()
        .map(|step| (step.2, step.3))
        .collect();
    assert_eq!(
        steps,
        [
            ("SUCCEEDED".to_owned(), None),
            ("BLOCKED".to_owned(), Some("not_found".to_owned()))
        ]
    );
    assert_eq!(
        runs(world, rule).await,
        [(
            "BLOCKED_PERMISSION".to_owned(),
            Some("not_found".to_owned())
        )]
    );
    assert_eq!(revision_of(world, ticket).await, before + 1);
    assert_eq!(comments_on(world, ticket).await, 0);
}

/// A step's key is one any client can send. A receipt that the approver's own request left under it is taken for the
/// step's only when it is about the step's Ticket.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_receipt_under_a_steps_key_for_another_ticket_does_not_stand_for_the_step(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Borrowed key").await;
    let (other, revision) = ticket_in(world, &project, "Other").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branches": [{"actions": [{"kind": "update_fields", "params": {"priority": "HIGH"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, first) = ticket_in(world, &project, "Target").await;
    retitle(world, ticket, first, "Target 1").await;
    deliver(world).await;
    let run: Uuid = sqlx::query_scalar("SELECT id FROM penfii.automation_runs WHERE rule_id=$1")
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    update_ticket(
        &world.pool,
        world.owner_id,
        other,
        revision,
        TicketUpdate {
            priority: Some(Some("LOW".into())),
            ..Default::default()
        },
        &format!("auto:{run}:1"),
    )
    .await
    .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await,
        [("FAILED".to_owned(), Some("idempotency_conflict".to_owned()))]
    );
    assert_eq!(revision_of(world, ticket).await, first + 1);
}

/// A run that continues (after its worker died, or a retry) fills its steps' texts as the first attempt did: who
/// triggered it and what the event changed come from the run.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_continued_run_still_knows_the_event_it_came_from(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Continued").await;
    let text = "{{actor.name}} renamed {{event.before.title}} to {{event.after.title}}";
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branches": [{"actions": [
                {"kind": "update_fields", "params": {"priority": "HIGH"}},
                {"kind": "comment", "params": {"text": text}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Old name").await;
    retitle(world, ticket, revision, "New name").await;
    run_and_lose_the_first_step_record(world).await;
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, [("SUCCEEDED".to_owned(), None)]);
    let written: String = sqlx::query_scalar(
        "SELECT s.params_resolved->>'text' FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1 AND s.step_no=2",
    )
    .bind(rule)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let owner: String = sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
        .bind(world.owner_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(written, format!("{owner} renamed Old name to New name"));
}

/// The values an event recorded of a Ticket are filled in only while the approver may read that Ticket.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_continued_run_does_not_fill_in_a_ticket_the_approver_no_longer_reads(pool: PgPool) {
    penfii_core::automation::actions::configure_limits(crate::common::limits());
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Hidden").await;
    let say = super::channel(world, world.workspace_id, "hidden-say", "PUBLIC").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(say)
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branches": [{"actions": [
                {"kind": "update_fields", "params": {"priority": "HIGH"}},
                {"kind": "send_channel_message",
                 "params": {"channelId": say, "text": "was {{event.before.title}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": [say]}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Secret name").await;
    retitle(world, ticket, revision, "Secret name 2").await;
    run_and_lose_the_first_step_record(world).await;
    let room = super::channel(world, world.workspace_id, "hidden-room", "PRIVATE").await;
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1")
        .bind(room)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(ticket)
        .bind(room)
        .execute(&world.pool)
        .await
        .unwrap();
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await,
        [(
            "PARTIAL".to_owned(),
            Some("missing_variable:event.before.title".to_owned())
        )]
    );
    let sent: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.messages WHERE conversation_id=$1")
            .bind(say)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(sent, 0);
}

/// PFI-309: the runs of one click are queued together. A failure at the second Ticket used to leave the first one
/// queued, and clicking again then ran it twice.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_manual_run_that_cannot_queue_every_target_queues_none(pool: PgPool) {
    use penfii_contracts::RunAutomationRuleRequest;
    use penfii_core::automation::manual;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Manual").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "MANUAL", "buttonLabel": "Note it", "targetKind": "TICKET", "runnableBy": "EDITOR",
                "variables": [], "maxTargets": 2},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "noted"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    let mut tickets = [
        ticket_in(world, &project, "One").await.0,
        ticket_in(world, &project, "Two").await.0,
    ];
    // Targets are queued in the order of their ids.
    tickets.sort();
    for sql in [
        "CREATE FUNCTION penfii.refuse_run() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$".to_owned(),
        format!("CREATE TRIGGER refuse_run BEFORE INSERT ON penfii.automation_runs FOR EACH ROW WHEN (NEW.target_ticket_id = '{}') EXECUTE FUNCTION penfii.refuse_run()", tickets[1]),
    ] {
        sqlx::query(&sql).execute(&world.pool).await.unwrap();
    }
    let request = RunAutomationRuleRequest {
        request_id: Uuid::new_v4(),
        ticket_ids: tickets.to_vec(),
        project_id: None,
        inputs: Default::default(),
    };
    manual::run_manual(&world.pool, world.owner_id, rule, request.clone())
        .await
        .expect_err("the second target was refused");
    assert!(runs(world, rule).await.is_empty());

    sqlx::query("DROP TRIGGER refuse_run ON penfii.automation_runs")
        .execute(&world.pool)
        .await
        .unwrap();
    let queued = manual::run_manual(&world.pool, world.owner_id, rule, request)
        .await
        .unwrap();
    assert_eq!(queued.run_ids.len(), 2);
    settle(world).await;
    for ticket in tickets {
        assert_eq!(comments_on(world, ticket).await, 1);
    }
}

/// PFI-309: a person who presses a button, or retries a run, does not wait for the worker's next round: what it waits for
/// between two rounds is over at once. Each future is polled once, by hand.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_manual_run_and_a_retry_wake_the_worker(pool: PgPool) {
    use futures_util::FutureExt as _;
    use penfii_contracts::RunAutomationRuleRequest;
    use penfii_core::automation::{history, manual, schedule};
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Manual").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "MANUAL", "buttonLabel": "Note it", "targetKind": "TICKET", "runnableBy": "EDITOR",
                "variables": [], "maxTargets": 1},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "noted"}}]}],
            "scope": {"projectIds": [project], "channelIds": []},
            "settings": {"timeZone": "UTC"}
        }),
    )
    .await;
    let request = RunAutomationRuleRequest {
        request_id: Uuid::new_v4(),
        ticket_ids: vec![ticket_in(world, &project, "One").await.0],
        project_id: None,
        inputs: Default::default(),
    };
    let queued = manual::run_manual(&world.pool, world.owner_id, rule, request)
        .await
        .unwrap();
    assert!(schedule::next_round().now_or_never().is_some(), "the press");
    settle(world).await;

    sqlx::query(
        "UPDATE penfii.automation_runs SET state='FAILED', state_reason='test' WHERE rule_id=$1",
    )
    .bind(rule)
    .execute(&world.pool)
    .await
    .unwrap();
    history::retry_run(&world.pool, world.owner_id, queued.run_ids[0])
        .await
        .unwrap();
    assert!(schedule::next_round().now_or_never().is_some(), "the retry");
}

/// PFI-309: a run that ends early keeps what its interrupted step had done. A committed change is found from its
/// command and recorded; a step without such a record stays RUNNING, because it may or may not have been applied.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_that_ends_early_records_only_the_steps_whose_change_is_known(pool: PgPool) {
    use penfii_core::automation::rules as r;
    let world = &World::new(pool).await;
    let update = json!({"kind": "update_fields", "params": {"priority": "LOW"}});
    let comment = json!({"kind": "comment", "params": {"text": "done"}});
    // (action, the step's write the worker dies at, the state the step has after the run ended)
    let cases = [
        // The change committed, its record did not.
        (&update, "NEW.state = 'SUCCEEDED'", "SUCCEEDED"),
        // The worker died before the change.
        (&update, "NEW.params_resolved IS NOT NULL", "RUNNING"),
        // A comment leaves no record that is looked at.
        (&comment, "NEW.state = 'SUCCEEDED'", "RUNNING"),
    ];
    sqlx::query("CREATE FUNCTION penfii.die() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the worker died'; END $$")
        .execute(&world.pool)
        .await
        .unwrap();
    for (number, (action, dies_at, expected)) in cases.into_iter().enumerate() {
        let (project, _) = new_project(world, world.workspace_id, &format!("P{number}")).await;
        let rule = active_rule(
            world,
            &project,
            json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                            "filter": {"field": "title", "operator": "changed"}},
                "branches": [{"actions": [action]}],
                "scope": {"projectIds": [project], "channelIds": []}
            }),
        )
        .await;
        let (ticket, revision) = ticket_in(world, &project, "Early").await;
        retitle(world, ticket, revision, "Early 1").await;
        sqlx::query(&format!("CREATE TRIGGER die BEFORE UPDATE ON penfii.automation_run_steps FOR EACH ROW WHEN ({dies_at}) EXECUTE FUNCTION penfii.die()"))
            .execute(&world.pool)
            .await
            .unwrap();
        deliver(world).await;
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .expect_err("the worker died");
        sqlx::query("DROP TRIGGER die ON penfii.automation_run_steps")
            .execute(&world.pool)
            .await
            .unwrap();
        r::deactivate_rule(&world.pool, world.owner_id, rule)
            .await
            .unwrap();
        sqlx::query("UPDATE penfii.automation_runs SET lease_until=now() - interval '1 second' WHERE rule_id=$1")
            .bind(rule)
            .execute(&world.pool)
            .await
            .unwrap();
        runner::run_pending(&world.pool, Some(world.workspace_id), None)
            .await
            .unwrap();
        assert_eq!(
            runs(world, rule).await,
            [("CANCELED".to_owned(), Some("rule_inactive".to_owned()))],
            "case {number}"
        );
        let state: String = sqlx::query_scalar(
            "SELECT s.state FROM penfii.automation_run_steps s
             JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1",
        )
        .bind(rule)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        assert_eq!(state, expected, "case {number}");
    }
}

/// PFI-309: what a release up to 0.7.2 could leave, a run that ended with only some of its steps, is counted. The
/// branch that did not match has no part in what a run should have.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn finished_runs_without_all_their_steps_are_counted(pool: PgPool) {
    use penfii_core::automation::history;
    let world = &World::new(pool).await;
    let (rule, ticket) = interrupted_two_comments(world, "INSERT", "NEW.step_no = 2").await;
    continue_and_expect_both_comments(world, rule, ticket).await;
    assert_eq!(
        history::count_runs_missing_steps(&world.pool)
            .await
            .unwrap(),
        0
    );
    sqlx::query("DELETE FROM penfii.automation_run_steps WHERE step_no=2")
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        history::count_runs_missing_steps(&world.pool)
            .await
            .unwrap(),
        1
    );
}

/// PFI-309: a step that failed on a lost or busy database may have committed. While its run waits for the next attempt
/// it stays RUNNING, so a run ended in the wait does not say that the step did not run.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_ended_while_it_waits_to_retry_keeps_the_step_unconfirmed(pool: PgPool) {
    use penfii_core::automation::rules as r;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Wait").await;
    let rule = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.updated",
                        "filter": {"field": "title", "operator": "changed"}},
            "branches": [{"actions": [{"kind": "update_fields", "params": {"priority": "LOW"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, revision) = ticket_in(world, &project, "Waits").await;
    retitle(world, ticket, revision, "Waits 1").await;
    deliver(world).await;
    // The step's write fails the way a lock that cannot be had does, which is retried.
    for sql in [
        "CREATE FUNCTION penfii.busy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'busy' USING ERRCODE = 'lock_not_available'; END $$".to_owned(),
        format!("CREATE TRIGGER busy BEFORE UPDATE ON penfii.tickets FOR EACH ROW WHEN (NEW.id = '{ticket}') EXECUTE FUNCTION penfii.busy()"),
    ] {
        sqlx::query(&sql).execute(&world.pool).await.unwrap();
    }
    runner::run_pending(&world.pool, Some(world.workspace_id), None)
        .await
        .unwrap();
    assert_eq!(runs(world, rule).await, [("QUEUED".to_owned(), None)]);

    r::deactivate_rule(&world.pool, world.owner_id, rule)
        .await
        .unwrap();
    assert_eq!(
        runs(world, rule).await,
        [("CANCELED".to_owned(), Some("rule_disabled".to_owned()))]
    );
    let state: String = sqlx::query_scalar(
        "SELECT s.state FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id WHERE r.rule_id=$1",
    )
    .bind(rule)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(state, "RUNNING");
}
