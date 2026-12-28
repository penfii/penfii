//! What every action kind of a rule does, and how it refuses, as `actions::execute` answers it: the run's state and
//! the step's error code, or what the step made; the events the write left and the notices open pages heard. The run
//! record is made from exactly these by the runner (`runner::work`), which is tested in `automation_engine`.
//!
//! Each line is `case => outcome | events | notices`. A refusal that writes or tells something shows in the line.

use super::{World, channel, grant, invite_member, make_ticket, new_project, post_as};
use penfii_core::automation::actions::{self, StepContext};
use penfii_core::automation::definition::Scope;
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

/// Every kind `execute` knows.
const KINDS: [&str; 22] = [
    "change_status",
    "assign",
    "unassign",
    "update_fields",
    "comment",
    "create_ticket",
    "create_subtask",
    "archive",
    "add_dependency",
    "add_relation",
    "remove_dependency",
    "remove_relation",
    "assign_sprint",
    "unassign_sprint",
    "copy_ticket",
    "send_channel_message",
    "set_parent",
    "notify_user",
    "mirror_ticket",
    "change_mirror_placement",
    "remove_mirror",
    "move_ticket",
];

struct Net {
    world: World,
    project: Uuid,
    target: Uuid,
    approver: Uuid,
    /// A Workspace member with no role in either Project.
    outsider: Uuid,
    scope: Scope,
    room: Uuid,
    sprint: Uuid,
    doing: Uuid,
    target_status: Uuid,
}

/// A step ready to run: its kind, parameters and Ticket.
#[derive(Clone)]
struct Step {
    kind: &'static str,
    params: Value,
    ticket: Option<Uuid>,
    other: Uuid,
}

impl Net {
    async fn new(pool: sqlx::PgPool) -> Net {
        actions::configure_limits(crate::common::limits());
        let world = World::new(pool).await;
        let (project, _) = new_project(&world, world.workspace_id, "Net").await;
        let (target, _) = new_project(&world, world.workspace_id, "Elsewhere").await;
        let (approver, _) = invite_member(&world, world.workspace_id, "MEMBER").await;
        let (outsider, _) = invite_member(&world, world.workspace_id, "MEMBER").await;
        grant(&world, &project, approver, "ADMIN").await;
        grant(&world, &target, approver, "ADMIN").await;
        let room = channel(&world, world.workspace_id, "net-room", "PRIVATE").await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(project.parse::<Uuid>().unwrap())
            .execute(&world.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
        )
        .bind(room)
        .bind(approver)
        .execute(&world.pool)
        .await
        .unwrap();
        let (code, sprint) = post_as(
            &world,
            &world.owner_cookie,
            &format!("/v1/projects/{project}/sprints"),
            &Uuid::new_v4().to_string(),
            json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13","timeZone":"Europe/London",
                   "estimateUnit":"HOURS"}),
        )
        .await;
        assert!(code.is_success(), "{sprint}");
        let (project, target): (Uuid, Uuid) = (project.parse().unwrap(), target.parse().unwrap());
        let doing = sqlx::query_scalar(
            "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category='IN_PROGRESS'",
        )
        .bind(project)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        let target_status = sqlx::query_scalar(
            "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 ORDER BY position LIMIT 1",
        )
        .bind(target)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        Net {
            scope: Scope {
                project_ids: vec![project, target],
                channel_ids: vec![room],
                disclosure_channel_ids: Vec::new(),
            },
            project,
            target,
            approver,
            outsider,
            room,
            sprint: sprint["id"].as_str().unwrap().parse().unwrap(),
            doing,
            target_status,
            world,
        }
    }

    async fn restore_roles(&self) {
        for project in [self.project, self.target] {
            grant(&self.world, &project.to_string(), self.approver, "ADMIN").await;
        }
    }

    async fn ticket(&self) -> Uuid {
        self.ticket_with(json!({"title": "subject"})).await
    }

    async fn ticket_with(&self, body: Value) -> Uuid {
        let (status, made) = make_ticket(
            &self.world,
            &self.project.to_string(),
            &Uuid::new_v4().to_string(),
            body,
        )
        .await;
        assert!(status.is_success(), "{made}");
        made["id"].as_str().unwrap().parse().unwrap()
    }

    /// A new Ticket with whatever `kind` needs to have something to do, and the parameters for it.
    async fn step(&self, kind: &'static str) -> Step {
        let ticket = self.ticket().await;
        // A parent is one level up.
        let other = if kind == "set_parent" {
            self.ticket_with(json!({"title": "above", "hierarchyKind": "EPIC"}))
                .await
        } else {
            self.ticket().await
        };
        let (project, target) = (self.project, self.target);
        let params = match kind {
            "change_status" => json!({"statusId": self.doing}),
            "assign" => json!({"assigneeId": self.approver}),
            "update_fields" => json!({"priority": "HIGH"}),
            "comment" => json!({"text": "noted"}),
            "create_ticket" => json!({"title": "made"}),
            "create_subtask" => json!({"title": "child"}),
            "add_dependency" | "add_relation" | "remove_dependency" | "remove_relation" => {
                json!({"otherTicketId": other})
            }
            "assign_sprint" => json!({"sprintId": self.sprint}),
            "copy_ticket" => json!({"title": "copy"}),
            "send_channel_message" => json!({"channelId": self.room, "text": "hello"}),
            "set_parent" => json!({"parentId": other}),
            "notify_user" => json!({"recipientId": self.world.owner_id, "text": "look"}),
            "mirror_ticket" => json!({"projectId": target, "statusId": self.target_status}),
            "change_mirror_placement" => {
                json!({"projectId": target, "statusId": self.target_status})
            }
            "remove_mirror" => json!({"projectId": target}),
            "move_ticket" => json!({"projectId": target}),
            "unassign" | "archive" | "unassign_sprint" => json!({}),
            _ => unreachable!("{kind} of {project}"),
        };
        let before: &[(&str, Value)] = &match kind {
            "unassign" => vec![("assign", json!({"assigneeId": self.approver}))],
            "remove_dependency" => vec![("add_dependency", json!({"otherTicketId": other}))],
            "remove_relation" => vec![("add_relation", json!({"otherTicketId": other}))],
            "unassign_sprint" => vec![("assign_sprint", json!({"sprintId": self.sprint}))],
            "change_mirror_placement" | "remove_mirror" => vec![(
                "mirror_ticket",
                json!({"projectId": target, "statusId": self.target_status}),
            )],
            _ => vec![],
        };
        for (kind, params) in before {
            let line = self
                .run(kind, params, Some(ticket), &Uuid::new_v4().to_string())
                .await;
            assert!(line.starts_with("ok"), "{kind}: {line}");
        }
        Step {
            kind,
            params,
            ticket: Some(ticket),
            other,
        }
    }

    async fn events(&self) -> Vec<(Uuid, String)> {
        sqlx::query_as("SELECT event_id, event_kind FROM penfii.domain_events")
            .fetch_all(&self.world.pool)
            .await
            .unwrap()
    }

    async fn run(&self, kind: &str, params: &Value, ticket: Option<Uuid>, idem: &str) -> String {
        let before: HashSet<Uuid> = self.events().await.into_iter().map(|e| e.0).collect();
        let (changes, mut heard) = tokio::sync::broadcast::channel(64);
        let ctx = StepContext {
            sources: &[],
            pool: &self.world.pool,
            workspace_id: self.world.workspace_id,
            approver: self.approver,
            ticket_id: ticket,
            idem,
            scope: &self.scope,
            changes: Some(&changes),
        };
        let outcome = match actions::execute(&ctx, kind, params).await {
            Ok(refs) => format!("ok {}", self.shape(&refs)),
            Err(failure) => format!(
                "{} {}{}",
                failure.run_state,
                failure.code,
                if failure.retry { " (retry)" } else { "" }
            ),
        };
        let mut events: Vec<String> = self
            .events()
            .await
            .into_iter()
            .filter(|e| !before.contains(&e.0))
            .map(|e| e.1)
            .collect();
        events.sort();
        let mut notices = Vec::new();
        while let Ok(notice) = heard.try_recv() {
            let debug = format!("{notice:?}");
            notices.push(debug.split([' ', '{', '(']).next().unwrap().to_owned());
        }
        notices.sort();
        format!("{outcome} | {} | {}", events.join(","), notices.join(","))
    }

    /// The names of what a step returns; numbers and booleans with their value.
    fn shape(&self, refs: &Value) -> String {
        let mut fields: Vec<String> = refs
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, value)| match value {
                Value::String(_) => key.clone(),
                other => format!("{key}={other}"),
            })
            .collect();
        fields.sort();
        fields.join(" ")
    }

    async fn go(&self, step: &Step) -> String {
        self.run(
            step.kind,
            &step.params,
            step.ticket,
            &Uuid::new_v4().to_string(),
        )
        .await
    }

    async fn sql(&self, query: &str, id: Uuid) {
        let done = sqlx::query(query)
            .bind(id)
            .execute(&self.world.pool)
            .await
            .unwrap();
        assert!(done.rows_affected() > 0, "{query}");
    }
}

fn check(actual: &[String], expected: &str) {
    let expected: Vec<&str> = expected
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let actual_text = actual.join("\n");
    assert_eq!(
        actual.iter().map(|l| l.trim()).collect::<Vec<_>>(),
        expected,
        "\n--- actual ---\n{actual_text}\n"
    );
}

/// Each kind with something to do; the same step again under the same key, as after a crash between the write and the
/// step record; and once more as a new step, when there is nothing left to change.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_action_kind_does_its_work_once(pool: sqlx::PgPool) {
    let net = Net::new(pool).await;
    let mut lines = Vec::new();
    for kind in KINDS {
        let step = net.step(kind).await;
        let key = Uuid::new_v4().to_string();
        let first = net.run(kind, &step.params, step.ticket, &key).await;
        let effect = net.effect(&step).await;
        // The kinds that read the Ticket anew are not replayed by their command: the runner answers for them
        // (`actions::applied`, tested in `automation_engine`).
        let replay = if matches!(
            kind,
            "change_status"
                | "assign"
                | "unassign"
                | "update_fields"
                | "set_parent"
                | "move_ticket"
        ) {
            "by the runner".to_owned()
        } else {
            net.run(kind, &step.params, step.ticket, &key).await
        };
        assert_eq!(
            net.effect(&step).await,
            effect,
            "{kind}: a replay changes nothing"
        );
        let anew = net.go(&step).await;
        lines.push(format!("{kind} => {first}"));
        lines.push(format!("  state: {effect}"));
        lines.push(format!("  replayed: {replay}"));
        lines.push(format!("  again: {anew}"));
    }
    check(
        &lines,
        r#"
change_status => ok revisionNo=2 ticketId | ticket.status_changed | Ticket
  state: project=own status=IN_PROGRESS priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: by the runner
  again: ok revisionNo=2 ticketId |  |
assign => ok revisionNo=2 ticketId | ticket.updated | Ticket
  state: project=own status=NOT_STARTED assigned priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: by the runner
  again: ok revisionNo=2 ticketId |  |
unassign => ok revisionNo=3 ticketId | ticket.updated | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: by the runner
  again: ok revisionNo=3 ticketId |  |
update_fields => ok revisionNo=2 ticketId | ticket.updated | Ticket
  state: project=own status=NOT_STARTED priority=HIGH comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: by the runner
  again: ok revisionNo=2 ticketId |  |
comment => ok commentId | ticket.commented | Ticket
  state: project=own status=NOT_STARTED priority=- comments=1 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok commentId |  |
  again: ok commentId | ticket.commented | Ticket
create_ticket => ok key ticketId | ticket.created | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok key ticketId |  |
  again: ok key ticketId | ticket.created | Ticket
create_subtask => ok key ticketId | ticket.created | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=1 links=- sprints=0 mirrors=0 messages=0
  replayed: ok key ticketId |  |
  again: ok key ticketId | ticket.created | Ticket
archive => ok ticketId | ticket.archived | Ticket
  state: project=own status=NOT_STARTED priority=- archived comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok ticketId |  |
  again: ok ticketId |  |
add_dependency => ok otherTicketId ticketId | ticket.dependency_added | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=BLOCKS> sprints=0 mirrors=0 messages=0
  replayed: ok otherTicketId ticketId |  |
  again: FAILED dependency_exists |  |
add_relation => ok otherTicketId ticketId | ticket.related_added | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=RELATED< sprints=0 mirrors=0 messages=0
  replayed: ok otherTicketId ticketId |  |
  again: FAILED dependency_exists |  |
remove_dependency => ok otherTicketId ticketId | ticket.dependency_removed | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok otherTicketId ticketId |  |
  again: ok otherTicketId ticketId |  |
remove_relation => ok otherTicketId ticketId | ticket.related_removed | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok otherTicketId ticketId |  |
  again: ok otherTicketId ticketId |  |
assign_sprint => ok ticketId | ticket.sprint_changed | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=1 mirrors=0 messages=0
  replayed: ok ticketId |  |
  again: ok ticketId |  |
unassign_sprint => ok ticketId | ticket.sprint_changed | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok ticketId |  |
  again: ok ticketId |  |
copy_ticket => ok key ticketId | ticket.copied,ticket.created | Ticket
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=0
  replayed: ok key ticketId |  |
  again: ok key ticketId | ticket.copied,ticket.created | Ticket
send_channel_message => ok messageId | message.created | Conversation
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=1
  replayed: ok messageId |  |
  again: ok messageId | message.created | Conversation
set_parent => ok parentId ticketId | ticket.updated | Ticket
  state: project=own status=NOT_STARTED priority=- parent=other comments=0 children=0 links=- sprints=0 mirrors=0 messages=2
  replayed: by the runner
  again: ok parentId ticketId |  |
notify_user => ok recipientId | automation.notice |
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=2
  replayed: ok recipientId | automation.notice |
  again: ok recipientId | automation.notice |
mirror_ticket => ok mirrorId | ticket.mirror_added | Project
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=1 messages=2
  replayed: ok mirrorId |  |
  again: FAILED mirror_exists |  |
change_mirror_placement => ok mirrorId | ticket.mirror_placed | Project
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=1 messages=2
  replayed: ok mirrorId |  |
  again: ok mirrorId | ticket.mirror_placed | Project
remove_mirror => ok removed=true | ticket.mirror_removed | Project
  state: project=own status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=2
  replayed: ok removed=false |  |
  again: ok removed=false |  |
move_ticket => ok losses=0 ticketId tickets=1 | ticket.project_moved | Ticket,Ticket
  state: project=other status=NOT_STARTED priority=- comments=0 children=0 links=- sprints=0 mirrors=0 messages=2
  replayed: by the runner
  again: FAILED same_project |  |
"#,
    );
}

impl Net {
    /// What the database holds about the step's Ticket.
    async fn effect(&self, step: &Step) -> String {
        sqlx::query_scalar(
            "SELECT concat_ws(' ',
               'project=' || CASE WHEN t.project_id=$3 THEN 'own' ELSE 'other' END,
               CASE WHEN s.category IS NOT NULL THEN 'status=' || s.category END,
               CASE WHEN t.assignee_id IS NOT NULL THEN 'assigned' END,
               'priority=' || coalesce(t.priority,'-'),
               CASE WHEN t.archived_at IS NOT NULL THEN 'archived' END,
               CASE WHEN t.parent_id=$2 THEN 'parent=other' END,
               'comments=' || (SELECT count(*) FROM penfii.ticket_comments c WHERE c.ticket_id=t.id),
               'children=' || (SELECT count(*) FROM penfii.tickets c WHERE c.parent_id=t.id),
               'links=' || coalesce((SELECT string_agg(d.kind || CASE WHEN d.predecessor_id=t.id THEN '>' ELSE '<' END, ',')
                   FROM penfii.ticket_dependencies d WHERE t.id IN (d.predecessor_id, d.successor_id)), '-'),
               'sprints=' || (SELECT count(*) FROM penfii.sprint_assignments a WHERE a.ticket_id=t.id AND a.ended_at IS NULL),
               'mirrors=' || (SELECT count(*) FROM penfii.ticket_mirrors m WHERE m.ticket_id=t.id),
               'messages=' || (SELECT count(*) FROM penfii.messages m WHERE m.conversation_id=$4))
             FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id WHERE t.id=$1",
        )
        .bind(step.ticket)
        .bind(step.other)
        .bind(self.project)
        .bind(self.room)
        .fetch_one(&self.world.pool)
        .await
        .unwrap()
    }
}

/// Parameters a variable can render to something unusable; none of them writes or tells anything.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn unusable_parameters_and_a_missing_ticket_are_refused(pool: sqlx::PgPool) {
    let net = Net::new(pool).await;
    let ticket = net.ticket().await;
    let id = Uuid::new_v4();
    let (project, outside) = (net.project, Uuid::new_v4());
    let cases: Vec<(&str, Value)> = vec![
        ("change_status", json!({})),
        ("change_status", json!({"statusId": "soon"})),
        ("change_status", json!({"statusId": id, "transitionId": 3})),
        ("assign", json!({})),
        ("assign", json!({"assigneeId": "nobody"})),
        ("update_fields", json!({"title": 3})),
        ("update_fields", json!({"description": 3})),
        (
            "update_fields",
            json!({"description": "x", "format": "html"}),
        ),
        ("update_fields", json!({"dueOn": "tomorrow"})),
        ("update_fields", json!({"dueOn": 3})),
        ("update_fields", json!({"labelIds": "one"})),
        ("update_fields", json!({"labelIds": ["one"]})),
        ("update_fields", json!({"typeId": "one"})),
        ("update_fields", json!({"estimate": []})),
        ("update_fields", json!({"plannedStartAt": "noon"})),
        ("update_fields", json!({"plannedStartAt": 3})),
        ("comment", json!({})),
        ("comment", json!({"text": "x", "format": "html"})),
        ("create_ticket", json!({"title": " "})),
        ("create_ticket", json!({"projectId": "here", "title": "x"})),
        ("create_ticket", json!({"projectId": outside, "title": ""})),
        ("create_ticket", json!({"title": "x", "labelIds": ["one"]})),
        ("create_ticket", json!({"title": "x", "dueOn": "soon"})),
        ("create_ticket", json!({"title": "x", "estimate": []})),
        ("create_ticket", json!({"title": "x", "assigneeId": "me"})),
        ("create_ticket", json!({"title": "x", "format": "html"})),
        (
            "create_ticket",
            json!({"title": "x", "hierarchyKind": "SUBTASK"}),
        ),
        ("copy_ticket", json!({"projectId": outside})),
        ("add_dependency", json!({})),
        ("add_dependency", json!({"otherTicketId": id})),
        ("add_relation", json!({})),
        ("remove_dependency", json!({})),
        ("remove_relation", json!({})),
        ("assign_sprint", json!({})),
        ("assign_sprint", json!({"sprintId": "next"})),
        ("send_channel_message", json!({"text": "x"})),
        (
            "send_channel_message",
            json!({"channelId": net.room, "text": " "}),
        ),
        (
            "send_channel_message",
            json!({"channelId": id, "text": "x"}),
        ),
        (
            "send_channel_message",
            json!({"channelId": net.room, "text": "x", "format": "html"}),
        ),
        ("set_parent", json!({"parentId": "up"})),
        ("set_parent", json!({"parentId": id})),
        ("notify_user", json!({"text": "x"})),
        (
            "notify_user",
            json!({"recipientId": net.outsider, "text": " "}),
        ),
        (
            "notify_user",
            json!({"recipientId": id, "text": "x", "format": "html"}),
        ),
        ("mirror_ticket", json!({})),
        ("mirror_ticket", json!({"projectId": net.target})),
        (
            "mirror_ticket",
            json!({"projectId": outside, "statusId": "x"}),
        ),
        ("change_mirror_placement", json!({})),
        ("remove_mirror", json!({"projectId": outside})),
        ("move_ticket", json!({})),
        ("move_ticket", json!({"projectId": outside})),
        ("paint", json!({})),
    ];
    let mut lines = Vec::new();
    for (kind, params) in &cases {
        let line = net
            .run(kind, params, Some(ticket), &Uuid::new_v4().to_string())
            .await;
        lines.push(format!("{kind} => {line}"));
    }
    // A run without a Ticket: the two kinds that name their own place work, the others stop here.
    for kind in KINDS {
        let mut step = net.step(kind).await;
        step.ticket = None;
        if kind == "create_ticket" {
            step.params = json!({"title": "made", "projectId": project});
        }
        lines.push(format!("no ticket: {kind} => {}", net.go(&step).await));
    }
    check(
        &lines,
        r#"
change_status => FAILED invalid_statusId |  |
change_status => FAILED invalid_statusId |  |
change_status => FAILED invalid_transitionId |  |
assign => FAILED invalid_assigneeId |  |
assign => FAILED invalid_assigneeId |  |
update_fields => FAILED invalid_title |  |
update_fields => FAILED invalid_description |  |
update_fields => FAILED invalid_format |  |
update_fields => FAILED invalid_dueOn |  |
update_fields => FAILED invalid_dueOn |  |
update_fields => FAILED invalid_labelIds |  |
update_fields => FAILED invalid_labelIds |  |
update_fields => FAILED invalid_typeId |  |
update_fields => FAILED invalid_estimate |  |
update_fields => FAILED invalid_plannedStartAt |  |
update_fields => FAILED invalid_plannedStartAt |  |
comment => FAILED invalid_text |  |
comment => FAILED invalid_format |  |
create_ticket => FAILED invalid_title |  |
create_ticket => FAILED invalid_projectId |  |
create_ticket => BLOCKED_PERMISSION project_not_in_scope |  |
create_ticket => FAILED invalid_labelIds |  |
create_ticket => FAILED invalid_dueOn |  |
create_ticket => FAILED invalid_estimate |  |
create_ticket => FAILED invalid_assigneeId |  |
create_ticket => FAILED invalid_format |  |
create_ticket => FAILED validation |  |
copy_ticket => BLOCKED_PERMISSION project_not_in_scope |  |
add_dependency => FAILED invalid_otherTicketId |  |
add_dependency => BLOCKED_PERMISSION not_found |  |
add_relation => FAILED invalid_otherTicketId |  |
remove_dependency => FAILED invalid_otherTicketId |  |
remove_relation => FAILED invalid_otherTicketId |  |
assign_sprint => FAILED invalid_sprintId |  |
assign_sprint => FAILED invalid_sprintId |  |
send_channel_message => FAILED invalid_channelId |  |
send_channel_message => FAILED invalid_text |  |
send_channel_message => BLOCKED_PERMISSION channel_not_in_scope |  |
send_channel_message => FAILED invalid_format |  |
set_parent => FAILED invalid_parentId |  |
set_parent => BLOCKED_PERMISSION not_found |  |
notify_user => FAILED invalid_recipientId |  |
notify_user => FAILED invalid_text |  |
notify_user => FAILED invalid_format |  |
mirror_ticket => FAILED invalid_projectId |  |
mirror_ticket => FAILED invalid_statusId |  |
mirror_ticket => BLOCKED_PERMISSION project_not_in_scope |  |
change_mirror_placement => FAILED invalid_projectId |  |
remove_mirror => BLOCKED_PERMISSION project_not_in_scope |  |
move_ticket => FAILED invalid_projectId |  |
move_ticket => BLOCKED_PERMISSION project_not_in_scope |  |
paint => FAILED action_not_available:paint |  |
no ticket: change_status => FAILED no_target_ticket |  |
no ticket: assign => FAILED no_target_ticket |  |
no ticket: unassign => FAILED no_target_ticket |  |
no ticket: update_fields => FAILED no_target_ticket |  |
no ticket: comment => FAILED no_target_ticket |  |
no ticket: create_ticket => ok key ticketId | ticket.created | Ticket
no ticket: create_subtask => FAILED no_target_ticket |  |
no ticket: archive => FAILED no_target_ticket |  |
no ticket: add_dependency => FAILED no_target_ticket |  |
no ticket: add_relation => FAILED no_target_ticket |  |
no ticket: remove_dependency => FAILED no_target_ticket |  |
no ticket: remove_relation => FAILED no_target_ticket |  |
no ticket: assign_sprint => FAILED no_target_ticket |  |
no ticket: unassign_sprint => FAILED no_target_ticket |  |
no ticket: copy_ticket => FAILED no_target_ticket |  |
no ticket: send_channel_message => ok messageId | message.created | Conversation
no ticket: set_parent => FAILED no_target_ticket |  |
no ticket: notify_user => FAILED no_target_ticket |  |
no ticket: mirror_ticket => FAILED no_target_ticket |  |
no ticket: change_mirror_placement => FAILED no_target_ticket |  |
no ticket: remove_mirror => FAILED no_target_ticket |  |
no ticket: move_ticket => FAILED no_target_ticket |  |
"#,
    );
}

/// Every kind against a Ticket, Project or approver that can no longer take it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_action_kind_when_the_place_is_closed_or_the_right_is_gone(pool: sqlx::PgPool) {
    let net = Net::new(pool).await;
    let states: [(&str, &str, &str); 7] = [
        (
            "ticket archived",
            "UPDATE penfii.tickets SET archived_at=now() WHERE id=$1",
            "",
        ),
        (
            "ticket trashed",
            "UPDATE penfii.tickets SET trashed_at=now() WHERE id=$1",
            "",
        ),
        ("ticket gone", "", ""),
        (
            "project archived",
            "UPDATE penfii.projects SET archived_at=now() WHERE id=$1",
            "UPDATE penfii.projects SET archived_at=NULL WHERE id=$1",
        ),
        (
            "project trashed",
            "UPDATE penfii.projects SET trashed_at=now(), trashed_by=(SELECT id FROM penfii.users LIMIT 1) WHERE id=$1",
            "UPDATE penfii.projects SET trashed_at=NULL, trashed_by=NULL WHERE id=$1",
        ),
        (
            "role lost",
            "DELETE FROM penfii.project_user_grants WHERE user_id=$1",
            "",
        ),
        (
            "viewer only",
            "UPDATE penfii.project_user_grants SET role='VIEWER' WHERE user_id=$1",
            "",
        ),
    ];
    let mut lines = Vec::new();
    for (name, close, open) in states {
        for kind in KINDS {
            let mut step = net.step(kind).await;
            match name {
                "ticket gone" => step.ticket = Some(Uuid::new_v4()),
                n if n.starts_with("ticket") => net.sql(close, step.ticket.unwrap()).await,
                "role lost" | "viewer only" => net.sql(close, net.approver).await,
                _ => net.sql(close, net.project).await,
            }
            lines.push(format!("{name}: {kind} => {}", net.go(&step).await));
            if !open.is_empty() {
                net.sql(open, net.project).await;
            }
            if matches!(name, "role lost" | "viewer only") {
                net.restore_roles().await;
            }
        }
    }
    check(
        &lines,
        r#"
ticket archived: change_status => BLOCKED_PERMISSION not_found |  |
ticket archived: assign => BLOCKED_PERMISSION not_found |  |
ticket archived: unassign => BLOCKED_PERMISSION not_found |  |
ticket archived: update_fields => BLOCKED_PERMISSION not_found |  |
ticket archived: comment => BLOCKED_PERMISSION not_found |  |
ticket archived: create_ticket => ok key ticketId | ticket.created | Ticket
ticket archived: create_subtask => BLOCKED_PERMISSION not_found |  |
ticket archived: archive => ok ticketId |  |
ticket archived: add_dependency => BLOCKED_PERMISSION not_found |  |
ticket archived: add_relation => BLOCKED_PERMISSION not_found |  |
ticket archived: remove_dependency => ok otherTicketId ticketId | ticket.dependency_removed | Ticket
ticket archived: remove_relation => BLOCKED_PERMISSION not_found |  |
ticket archived: assign_sprint => BLOCKED_PERMISSION not_found |  |
ticket archived: unassign_sprint => BLOCKED_PERMISSION not_found |  |
ticket archived: copy_ticket => ok key ticketId | ticket.copied,ticket.created | Ticket
ticket archived: send_channel_message => ok messageId | message.created | Conversation
ticket archived: set_parent => BLOCKED_PERMISSION not_found |  |
ticket archived: notify_user => ok recipientId | automation.notice |
ticket archived: mirror_ticket => FAILED source_not_live |  |
ticket archived: change_mirror_placement => ok mirrorId | ticket.mirror_placed | Project
ticket archived: remove_mirror => ok removed=true | ticket.mirror_removed | Project
ticket archived: move_ticket => BLOCKED_PERMISSION not_found |  |
ticket trashed: change_status => BLOCKED_PERMISSION not_found |  |
ticket trashed: assign => BLOCKED_PERMISSION not_found |  |
ticket trashed: unassign => BLOCKED_PERMISSION not_found |  |
ticket trashed: update_fields => BLOCKED_PERMISSION not_found |  |
ticket trashed: comment => BLOCKED_PERMISSION not_found |  |
ticket trashed: create_ticket => BLOCKED_PERMISSION not_found |  |
ticket trashed: create_subtask => BLOCKED_PERMISSION not_found |  |
ticket trashed: archive => FAILED ticket_trashed |  |
ticket trashed: add_dependency => BLOCKED_PERMISSION not_found |  |
ticket trashed: add_relation => BLOCKED_PERMISSION not_found |  |
ticket trashed: remove_dependency => ok otherTicketId ticketId | ticket.dependency_removed | Ticket
ticket trashed: remove_relation => BLOCKED_PERMISSION not_found |  |
ticket trashed: assign_sprint => BLOCKED_PERMISSION not_found |  |
ticket trashed: unassign_sprint => BLOCKED_PERMISSION not_found |  |
ticket trashed: copy_ticket => BLOCKED_PERMISSION not_found |  |
ticket trashed: send_channel_message => ok messageId | message.created | Conversation
ticket trashed: set_parent => BLOCKED_PERMISSION not_found |  |
ticket trashed: notify_user => BLOCKED_PERMISSION not_found |  |
ticket trashed: mirror_ticket => BLOCKED_PERMISSION not_found |  |
ticket trashed: change_mirror_placement => BLOCKED_PERMISSION not_found |  |
ticket trashed: remove_mirror => BLOCKED_PERMISSION not_found |  |
ticket trashed: move_ticket => BLOCKED_PERMISSION not_found |  |
ticket gone: change_status => BLOCKED_PERMISSION not_found |  |
ticket gone: assign => BLOCKED_PERMISSION not_found |  |
ticket gone: unassign => BLOCKED_PERMISSION not_found |  |
ticket gone: update_fields => BLOCKED_PERMISSION not_found |  |
ticket gone: comment => BLOCKED_PERMISSION not_found |  |
ticket gone: create_ticket => BLOCKED_PERMISSION not_found |  |
ticket gone: create_subtask => BLOCKED_PERMISSION not_found |  |
ticket gone: archive => BLOCKED_PERMISSION not_found |  |
ticket gone: add_dependency => BLOCKED_PERMISSION not_found |  |
ticket gone: add_relation => BLOCKED_PERMISSION not_found |  |
ticket gone: remove_dependency => ok otherTicketId ticketId |  |
ticket gone: remove_relation => ok otherTicketId ticketId |  |
ticket gone: assign_sprint => BLOCKED_PERMISSION not_found |  |
ticket gone: unassign_sprint => BLOCKED_PERMISSION not_found |  |
ticket gone: copy_ticket => BLOCKED_PERMISSION not_found |  |
ticket gone: send_channel_message => ok messageId | message.created | Conversation
ticket gone: set_parent => BLOCKED_PERMISSION not_found |  |
ticket gone: notify_user => BLOCKED_PERMISSION not_found |  |
ticket gone: mirror_ticket => BLOCKED_PERMISSION not_found |  |
ticket gone: change_mirror_placement => FAILED mirror_not_found |  |
ticket gone: remove_mirror => ok removed=false |  |
ticket gone: move_ticket => BLOCKED_PERMISSION not_found |  |
project archived: change_status => CANCELED project_archived |  |
project archived: assign => CANCELED project_archived |  |
project archived: unassign => CANCELED project_archived |  |
project archived: update_fields => CANCELED project_archived |  |
project archived: comment => CANCELED project_archived |  |
project archived: create_ticket => CANCELED project_archived |  |
project archived: create_subtask => CANCELED project_archived |  |
project archived: archive => CANCELED project_archived |  |
project archived: add_dependency => CANCELED project_archived |  |
project archived: add_relation => CANCELED project_archived |  |
project archived: remove_dependency => CANCELED project_archived |  |
project archived: remove_relation => CANCELED project_archived |  |
project archived: assign_sprint => CANCELED project_archived |  |
project archived: unassign_sprint => CANCELED project_archived |  |
project archived: copy_ticket => FAILED target_project_archived |  |
project archived: send_channel_message => CANCELED channel_read_only |  |
project archived: set_parent => CANCELED project_archived |  |
project archived: notify_user => ok recipientId | automation.notice |
project archived: mirror_ticket => ok mirrorId | ticket.mirror_added | Project
project archived: change_mirror_placement => ok mirrorId | ticket.mirror_placed | Project
project archived: remove_mirror => ok removed=true | ticket.mirror_removed | Project
project archived: move_ticket => CANCELED project_archived |  |
project trashed: change_status => BLOCKED_PERMISSION not_found |  |
project trashed: assign => BLOCKED_PERMISSION not_found |  |
project trashed: unassign => BLOCKED_PERMISSION not_found |  |
project trashed: update_fields => BLOCKED_PERMISSION not_found |  |
project trashed: comment => BLOCKED_PERMISSION not_found |  |
project trashed: create_ticket => BLOCKED_PERMISSION not_found |  |
project trashed: create_subtask => BLOCKED_PERMISSION not_found |  |
project trashed: archive => BLOCKED_PERMISSION not_found |  |
project trashed: add_dependency => BLOCKED_PERMISSION not_found |  |
project trashed: add_relation => BLOCKED_PERMISSION not_found |  |
project trashed: remove_dependency => BLOCKED_PERMISSION not_found |  |
project trashed: remove_relation => BLOCKED_PERMISSION not_found |  |
project trashed: assign_sprint => BLOCKED_PERMISSION not_found |  |
project trashed: unassign_sprint => BLOCKED_PERMISSION not_found |  |
project trashed: copy_ticket => BLOCKED_PERMISSION not_found |  |
project trashed: send_channel_message => BLOCKED_PERMISSION not_found |  |
project trashed: set_parent => BLOCKED_PERMISSION not_found |  |
project trashed: notify_user => ok recipientId | automation.notice |
project trashed: mirror_ticket => BLOCKED_PERMISSION not_found |  |
project trashed: change_mirror_placement => BLOCKED_PERMISSION not_found |  |
project trashed: remove_mirror => BLOCKED_PERMISSION not_found |  |
project trashed: move_ticket => BLOCKED_PERMISSION not_found |  |
role lost: change_status => BLOCKED_PERMISSION not_found |  |
role lost: assign => BLOCKED_PERMISSION not_found |  |
role lost: unassign => BLOCKED_PERMISSION not_found |  |
role lost: update_fields => BLOCKED_PERMISSION not_found |  |
role lost: comment => BLOCKED_PERMISSION not_found |  |
role lost: create_ticket => BLOCKED_PERMISSION not_found |  |
role lost: create_subtask => BLOCKED_PERMISSION not_found |  |
role lost: archive => BLOCKED_PERMISSION not_found |  |
role lost: add_dependency => BLOCKED_PERMISSION not_found |  |
role lost: add_relation => BLOCKED_PERMISSION not_found |  |
role lost: remove_dependency => BLOCKED_PERMISSION not_found |  |
role lost: remove_relation => BLOCKED_PERMISSION not_found |  |
role lost: assign_sprint => BLOCKED_PERMISSION not_found |  |
role lost: unassign_sprint => BLOCKED_PERMISSION not_found |  |
role lost: copy_ticket => BLOCKED_PERMISSION not_found |  |
role lost: send_channel_message => BLOCKED_PERMISSION not_found |  |
role lost: set_parent => BLOCKED_PERMISSION not_found |  |
role lost: notify_user => ok recipientId | automation.notice |
role lost: mirror_ticket => BLOCKED_PERMISSION not_found |  |
role lost: change_mirror_placement => BLOCKED_PERMISSION not_found |  |
role lost: remove_mirror => BLOCKED_PERMISSION not_found |  |
role lost: move_ticket => BLOCKED_PERMISSION not_found |  |
viewer only: change_status => BLOCKED_PERMISSION forbidden |  |
viewer only: assign => BLOCKED_PERMISSION forbidden |  |
viewer only: unassign => BLOCKED_PERMISSION forbidden |  |
viewer only: update_fields => BLOCKED_PERMISSION forbidden |  |
viewer only: comment => ok commentId | ticket.commented | Ticket
viewer only: create_ticket => BLOCKED_PERMISSION forbidden |  |
viewer only: create_subtask => BLOCKED_PERMISSION forbidden |  |
viewer only: archive => BLOCKED_PERMISSION forbidden |  |
viewer only: add_dependency => BLOCKED_PERMISSION forbidden |  |
viewer only: add_relation => BLOCKED_PERMISSION forbidden |  |
viewer only: remove_dependency => BLOCKED_PERMISSION forbidden |  |
viewer only: remove_relation => BLOCKED_PERMISSION forbidden |  |
viewer only: assign_sprint => BLOCKED_PERMISSION forbidden |  |
viewer only: unassign_sprint => BLOCKED_PERMISSION forbidden |  |
viewer only: copy_ticket => BLOCKED_PERMISSION forbidden |  |
viewer only: send_channel_message => ok messageId | message.created | Conversation
viewer only: set_parent => BLOCKED_PERMISSION forbidden |  |
viewer only: notify_user => ok recipientId | automation.notice |
viewer only: mirror_ticket => BLOCKED_PERMISSION forbidden |  |
viewer only: change_mirror_placement => BLOCKED_PERMISSION forbidden |  |
viewer only: remove_mirror => BLOCKED_PERMISSION forbidden |  |
viewer only: move_ticket => BLOCKED_PERMISSION forbidden |  |
"#,
    );
}

/// What a rule was written against and is gone or closed by the time it runs.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_value_that_is_gone_or_closed_refuses_the_step(pool: sqlx::PgPool) {
    let net = Net::new(pool).await;
    let pool = &net.world.pool;
    let label: Uuid = sqlx::query_scalar("INSERT INTO penfii.labels(id,project_id,name,retired_at) VALUES(gen_random_uuid(),$1,'Old',now()) RETURNING id")
        .bind(net.project).fetch_one(pool).await.unwrap();
    let kind_of: Uuid = sqlx::query_scalar("INSERT INTO penfii.ticket_types(id,project_id,name,retired_at) VALUES(gen_random_uuid(),$1,'Old',now()) RETURNING id")
        .bind(net.project).fetch_one(pool).await.unwrap();
    let mut lines = Vec::new();
    let mut case = |name: &'static str, line: String| lines.push(format!("{name}: {line}"));

    for (name, kind, params) in [
        (
            "label retired",
            "update_fields",
            json!({"labelIds": [label]}),
        ),
        (
            "label retired",
            "create_ticket",
            json!({"title": "x", "labelIds": [label]}),
        ),
        ("type retired", "update_fields", json!({"typeId": kind_of})),
        (
            "type retired",
            "create_ticket",
            json!({"title": "x", "typeId": kind_of}),
        ),
        (
            "assignee without a role",
            "assign",
            json!({"assigneeId": net.outsider}),
        ),
        (
            "assignee without a role",
            "create_ticket",
            json!({"title": "x", "assigneeId": net.outsider}),
        ),
        (
            "assignee unknown",
            "assign",
            json!({"assigneeId": Uuid::new_v4()}),
        ),
        (
            "requester without a role",
            "create_ticket",
            json!({"title": "x", "requesterId": net.outsider}),
        ),
        (
            "recipient without a role",
            "notify_user",
            json!({"recipientId": net.outsider, "text": "x"}),
        ),
        (
            "sprint unknown",
            "assign_sprint",
            json!({"sprintId": Uuid::new_v4()}),
        ),
        (
            "state unknown",
            "change_status",
            json!({"statusId": Uuid::new_v4()}),
        ),
        (
            "first state unknown",
            "create_ticket",
            json!({"title": "x", "statusId": Uuid::new_v4()}),
        ),
        (
            "mirror state of another project",
            "mirror_ticket",
            json!({"projectId": net.target, "statusId": net.doing}),
        ),
    ] {
        let mut step = net.step(kind).await;
        step.params = params;
        case(name, format!("{kind} => {}", net.go(&step).await));
    }

    for kind in [
        "add_dependency",
        "add_relation",
        "remove_dependency",
        "remove_relation",
        "set_parent",
    ] {
        let step = net.step(kind).await;
        net.sql(
            "UPDATE penfii.tickets SET trashed_at=now() WHERE id=$1",
            step.other,
        )
        .await;
        case(
            "other ticket trashed",
            format!("{kind} => {}", net.go(&step).await),
        );
    }
    let mut step = net.step("create_ticket").await;
    step.params = json!({"title": "x", "parentId": step.other, "hierarchyKind": "SUBTASK"});
    net.sql(
        "UPDATE penfii.tickets SET trashed_at=now() WHERE id=$1",
        step.other,
    )
    .await;
    case(
        "parent trashed",
        format!("create_ticket => {}", net.go(&step).await),
    );

    let step = net.step("assign_sprint").await;
    net.sql(
        "UPDATE penfii.sprints SET deleted_at=now() WHERE id=$1",
        net.sprint,
    )
    .await;
    case(
        "sprint deleted",
        format!("assign_sprint => {}", net.go(&step).await),
    );

    let step = net.step("send_channel_message").await;
    net.sql(
        "UPDATE penfii.channels SET archived_at=now() WHERE id=$1",
        net.room,
    )
    .await;
    case(
        "channel archived",
        format!("send_channel_message => {}", net.go(&step).await),
    );
    net.sql(
        "UPDATE penfii.channels SET archived_at=NULL WHERE id=$1",
        net.room,
    )
    .await;
    let step = net.step("send_channel_message").await;
    net.sql(
        "DELETE FROM penfii.channel_members WHERE channel_id=$1",
        net.room,
    )
    .await;
    case(
        "left the channel",
        format!("send_channel_message => {}", net.go(&step).await),
    );
    let step = net.step("send_channel_message").await;
    net.sql(
        "UPDATE penfii.channels SET project_id=NULL WHERE id=$1",
        net.room,
    )
    .await;
    case(
        "channel outside the projects",
        format!("send_channel_message => {}", net.go(&step).await),
    );

    // The other Project of a step that reaches into it.
    let across = |kind: &'static str| {
        let net = &net;
        async move {
            let mut step = net.step(kind).await;
            if matches!(kind, "create_ticket" | "copy_ticket") {
                step.params = json!({"title": "x", "projectId": net.target});
            }
            step
        }
    };
    let reaching = [
        "create_ticket",
        "copy_ticket",
        "mirror_ticket",
        "change_mirror_placement",
        "remove_mirror",
        "move_ticket",
    ];
    for (name, close, open) in [
        (
            "target archived",
            "UPDATE penfii.projects SET archived_at=now() WHERE id=$1",
            "UPDATE penfii.projects SET archived_at=NULL WHERE id=$1",
        ),
        (
            "target trashed",
            "UPDATE penfii.projects SET trashed_at=now(), trashed_by=(SELECT id FROM penfii.users LIMIT 1) WHERE id=$1",
            "UPDATE penfii.projects SET trashed_at=NULL, trashed_by=NULL WHERE id=$1",
        ),
        ("target role lost", "", ""),
    ] {
        for kind in reaching {
            let step = across(kind).await;
            if open.is_empty() {
                sqlx::query(
                    "DELETE FROM penfii.project_user_grants WHERE project_id=$1 AND user_id=$2",
                )
                .bind(net.target)
                .bind(net.approver)
                .execute(&net.world.pool)
                .await
                .unwrap();
            } else {
                net.sql(close, net.target).await;
            }
            case(name, format!("{kind} => {}", net.go(&step).await));
            if open.is_empty() {
                net.restore_roles().await;
            } else {
                net.sql(open, net.target).await;
            }
        }
    }
    let step = net.step("move_ticket").await;
    net.sql(
        "UPDATE penfii.workflow_statuses SET category='DONE', is_initial=false WHERE project_id=$1",
        net.target,
    )
    .await;
    case(
        "target has no open state",
        format!("move_ticket => {}", net.go(&step).await),
    );

    check(
        &lines,
        r#"
label retired: update_fields => FAILED validation |  |
label retired: create_ticket => FAILED validation |  |
type retired: update_fields => FAILED validation |  |
type retired: create_ticket => FAILED validation |  |
assignee without a role: assign => FAILED assignee_not_in_project |  |
assignee without a role: create_ticket => FAILED assignee_not_in_project |  |
assignee unknown: assign => FAILED assignee_not_member |  |
requester without a role: create_ticket => ok key ticketId | ticket.created | Ticket
recipient without a role: notify_user => ok recipientId | automation.notice |
sprint unknown: assign_sprint => FAILED validation |  |
state unknown: change_status => FAILED validation |  |
first state unknown: create_ticket => FAILED validation | ticket.created | Ticket
mirror state of another project: mirror_ticket => FAILED validation |  |
other ticket trashed: add_dependency => BLOCKED_PERMISSION not_found |  |
other ticket trashed: add_relation => BLOCKED_PERMISSION not_found |  |
other ticket trashed: remove_dependency => BLOCKED_PERMISSION not_found |  |
other ticket trashed: remove_relation => ok otherTicketId ticketId | ticket.related_removed | Ticket
other ticket trashed: set_parent => BLOCKED_PERMISSION not_found |  |
parent trashed: create_ticket => BLOCKED_PERMISSION not_found |  |
sprint deleted: assign_sprint => FAILED validation |  |
channel archived: send_channel_message => CANCELED channel_read_only |  |
left the channel: send_channel_message => BLOCKED_PERMISSION not_found |  |
channel outside the projects: send_channel_message => BLOCKED_PERMISSION disclosure_not_approved |  |
target archived: create_ticket => CANCELED project_archived |  |
target archived: copy_ticket => FAILED target_project_archived |  |
target archived: mirror_ticket => FAILED target_project_archived |  |
target archived: change_mirror_placement => CANCELED project_archived |  |
target archived: remove_mirror => CANCELED project_archived |  |
target archived: move_ticket => FAILED target_project_archived |  |
target trashed: create_ticket => BLOCKED_PERMISSION not_found |  |
target trashed: copy_ticket => BLOCKED_PERMISSION not_found |  |
target trashed: mirror_ticket => BLOCKED_PERMISSION not_found |  |
target trashed: change_mirror_placement => BLOCKED_PERMISSION not_found |  |
target trashed: remove_mirror => CANCELED project_trashed |  |
target trashed: move_ticket => BLOCKED_PERMISSION not_found |  |
target role lost: create_ticket => BLOCKED_PERMISSION not_found |  |
target role lost: copy_ticket => BLOCKED_PERMISSION not_found |  |
target role lost: mirror_ticket => BLOCKED_PERMISSION not_found |  |
target role lost: change_mirror_placement => BLOCKED_PERMISSION not_found |  |
target role lost: remove_mirror => ok removed=true | ticket.mirror_removed | Project
target role lost: move_ticket => BLOCKED_PERMISSION not_found |  |
target has no open state: move_ticket => FAILED no_compatible_state |  |
"#,
    );
}

/// Every parameter an action takes reaches the field it is for.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_parameter_reaches_its_field(pool: sqlx::PgPool) {
    let net = Net::new(pool).await;
    let pool = &net.world.pool;
    let label: Uuid = sqlx::query_scalar("INSERT INTO penfii.labels(id,project_id,name) VALUES(gen_random_uuid(),$1,'Bug') RETURNING id")
        .bind(net.project).fetch_one(pool).await.unwrap();
    let kind_of: Uuid = sqlx::query_scalar("INSERT INTO penfii.ticket_types(id,project_id,name) VALUES(gen_random_uuid(),$1,'Chore') RETURNING id")
        .bind(net.project).fetch_one(pool).await.unwrap();
    let fields = json!({
        "title": "all of it", "description": "**bold**", "format": "markdown", "priority": "LOW",
        "dueOn": "2027-02-03", "labelIds": [label], "typeId": kind_of, "estimate": "3",
    });
    let stored = |id: Uuid| async move {
        sqlx::query_scalar::<_, String>(
            "SELECT concat_ws(' | ', t.title, t.description_md, t.priority, t.due_on::text,
               (SELECT string_agg(l.name, ',') FROM penfii.ticket_labels tl JOIN penfii.labels l ON l.id=tl.label_id WHERE tl.ticket_id=t.id),
               (SELECT y.name FROM penfii.ticket_types y WHERE y.id=t.ticket_type_id),
               trim_scale(t.estimate_value)::text,
               (SELECT s.category FROM penfii.workflow_statuses s WHERE s.id=t.status_id),
               (SELECT 'assignee ' || u.id FROM penfii.users u WHERE u.id=t.assignee_id),
               (SELECT 'requester ' || u.id FROM penfii.users u WHERE u.id=t.requester_id),
               t.hierarchy_kind)
             FROM penfii.tickets t WHERE t.id=$1")
            .bind(id).fetch_one(pool).await.unwrap()
    };
    sqlx::query("UPDATE penfii.projects SET estimate_unit='HOURS' WHERE id=$1")
        .bind(net.project)
        .execute(pool)
        .await
        .unwrap();
    let new_key = || Uuid::new_v4().to_string();
    let ticket = net.ticket().await;
    let done = net
        .run("update_fields", &fields, Some(ticket), &new_key())
        .await;
    let updated = stored(ticket).await;
    let cleared_params = json!({"description": null, "priority": null, "dueOn": null, "typeId": null, "estimate": null, "labelIds": []});
    let cleared = net
        .run("update_fields", &cleared_params, Some(ticket), &new_key())
        .await;
    let after = stored(ticket).await;

    let mut created = fields.clone();
    created["statusId"] = json!(net.doing);
    created["assigneeId"] = json!(net.approver);
    created["requesterId"] = json!(net.world.owner_id);
    created["hierarchyKind"] = json!("TASK");
    let made = net
        .run("create_ticket", &created, Some(ticket), &new_key())
        .await;
    assert!(made.starts_with("ok"), "{made}");
    let id: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.tickets WHERE title='all of it' AND id<>$1")
            .bind(ticket)
            .fetch_one(pool)
            .await
            .unwrap();
    let fresh = stored(id).await;
    let owner = net.world.owner_id;
    let who = net.approver;
    assert!(
        done.starts_with("ok") && cleared.starts_with("ok") && made.starts_with("ok"),
        "{done}\n{cleared}\n{made}"
    );
    let lines = [updated, after, fresh].map(|l| {
        l.replace(&who.to_string(), "approver")
            .replace(&owner.to_string(), "owner")
    });
    check(
        &lines,
        r#"
all of it | **bold** | LOW | 2027-02-03 | Bug | Chore | 3 | NOT_STARTED | requester owner | TASK
all of it |  | NOT_STARTED | requester owner | TASK
all of it | **bold** | LOW | 2027-02-03 | Bug | Chore | 3 | IN_PROGRESS | assignee approver | requester owner | TASK
"#,
    );

    // A blocker named from either side, and a parent set and taken away.
    let (a, b) = (net.ticket().await, net.ticket().await);
    net.run(
        "add_dependency",
        &json!({"otherTicketId": b, "direction": "blockedBy"}),
        Some(a),
        &new_key(),
    )
    .await;
    let first: Uuid = sqlx::query_scalar(
        "SELECT predecessor_id FROM penfii.ticket_dependencies WHERE successor_id=$1",
    )
    .bind(a)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(first, b);
    let epic = net
        .ticket_with(json!({"title": "above", "hierarchyKind": "EPIC"}))
        .await;
    let parent = |id: Uuid| async move {
        sqlx::query_scalar::<_, Option<Uuid>>("SELECT parent_id FROM penfii.tickets WHERE id=$1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    };
    let set = net
        .run(
            "set_parent",
            &json!({"parentId": epic}),
            Some(a),
            &new_key(),
        )
        .await;
    assert_eq!(parent(a).await, Some(epic), "{set}");
    let unset = net
        .run(
            "set_parent",
            &json!({"parentId": null}),
            Some(a),
            &new_key(),
        )
        .await;
    assert_eq!(parent(a).await, None, "{unset}");
}
