//! Matches domain events to active Automation rules and queues one run per match.
//!
//! It runs inside the receipt transaction (`PgConsumer`), so queuing and the receipt's DONE commit together.
//! `UNIQUE(rule_id, dedupe_key)` with the event id as key makes a redelivered event queue nothing new. Nothing is
//! executed here: the runner does that outside any transaction.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::definition::{self, Condition, Trigger};
use super::eval::{self, Env};
use super::views::{facts_view, ticket_view};
use crate::error::CoreError;
use crate::events::{EventRow, HandlerFuture, PgConsumer};

/// Runs per rule and hour; more are recorded as skipped so the history shows why nothing happened.
pub const RUNS_PER_HOUR: i64 = 120;
/// No setting can raise the chain depth above this.
pub const HARD_MAX_DEPTH: i32 = 5;

pub struct AutomationConsumer;

impl PgConsumer for AutomationConsumer {
    fn name(&self) -> &'static str {
        "automation"
    }

    fn accepts(&self, kind: &str) -> bool {
        definition::EVENT_KINDS.contains(&kind) || kind == "ticket.watchers_changed"
    }

    fn handle<'a>(&'a self, conn: &'a mut PgConnection, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(async move { queue_runs(conn, event).await })
    }
}

fn uuid_at(v: &Value, key: &str) -> Option<Uuid> {
    v.get(key)
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
}

/// The trigger kinds a recorded event satisfies: its own, and those nothing records under their own name
/// (assigned, a field changed, requester or watchers changed). One event is one change, so a rule, which has one
/// trigger kind, starts at most once for it.
fn trigger_kinds(event_kind: &str, facts: &Value) -> Vec<String> {
    let mut kinds = vec![event_kind.to_string()];
    let mut add = |kind: &str| kinds.push(kind.to_string());
    let (before, after) = (&facts["before"], &facts["after"]);
    if event_kind == "ticket.watchers_changed" {
        add("ticket.stakeholders_changed");
    } else if after.is_object() {
        // A value that was not recorded before (an older revision) has not changed; empty is a value.
        let differs = |key: &str| before.get(key).is_some_and(|value| *value != after[key]);
        let created = event_kind == "ticket.created";
        if after["assigneeId"].is_string() && (created || differs("assigneeId")) {
            add("ticket.assigned");
        }
        if !created {
            // An update is always a change, also of what the values do not hold (the description).
            let any = before
                .as_object()
                .is_some_and(|values| values.keys().any(|key| differs(key)));
            if event_kind == "ticket.updated" || any {
                add("ticket.field_changed");
            }
            if differs("requesterId") {
                add("ticket.stakeholders_changed");
            }
        }
    }
    kinds
}

/// The project an event is about (the ticket's, or one a non-ticket event names).
async fn event_project(
    conn: &mut PgConnection,
    event: &EventRow,
) -> Result<Option<Uuid>, CoreError> {
    if let Some(p) =
        uuid_at(&event.facts["after"], "projectId").or_else(|| uuid_at(&event.facts, "projectId"))
    {
        return Ok(Some(p));
    }
    if event.target_kind == "TICKET" {
        return Ok(
            sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1")
                .bind(event.target_id)
                .fetch_optional(&mut *conn)
                .await?,
        );
    }
    Ok(None)
}

async fn queue_runs(conn: &mut PgConnection, event: &EventRow) -> Result<(), CoreError> {
    let rules = sqlx::query(
        "SELECT r.id AS rule_id, r.event_kind, r.active_version_id, r.approval_id, v.definition, a.approved_scope, a.approver_user_id
         FROM penfii.automation_rules r
         JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.workspace_id=$1 AND r.state='ACTIVE' AND r.trigger_kind='EVENT' AND r.event_kind = ANY($2)
         ORDER BY r.created_at, r.id",
    )
    .bind(event.workspace_id)
    .bind(trigger_kinds(&event.kind, &event.facts))
    .fetch_all(&mut *conn)
    .await?;
    if rules.is_empty() {
        return Ok(());
    }
    let project = event_project(&mut *conn, event).await?;
    let caused_by_rule = uuid_at(&event.facts, "automationRuleId");
    let depth = event
        .facts
        .get("automationDepth")
        .and_then(Value::as_i64)
        .unwrap_or(0) as i32;
    let lineage: Vec<Uuid> = event
        .facts
        .get("automationLineage")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().and_then(|s| Uuid::parse_str(s).ok()))
                .collect()
        })
        .unwrap_or_default();

    let mut days = std::collections::HashMap::<String, chrono::NaiveDate>::new();
    // Events that change no field (a comment, a mirror, the archive or trash) carry no `before`/`after`. Their rules
    // judge the Ticket as it is, both sides alike, so that nothing counts as changed.
    let ticket_event = event.target_kind == "TICKET";
    let facts = event.facts.clone();
    // A rule learns nothing of a Ticket its approver may not read, or whose home Project it was not approved for
    // (an event can reach it through a mirror): its filter is not judged on the Ticket, or whether a run
    // appears would tell what the Ticket says, and nothing is read from the Ticket for its run. (A rule without a filter
    // still gets a run with what the event recorded; the runner refuses the target and the history hides it.) Asked and
    // read once per approver.
    let home: Option<Uuid> = if ticket_event {
        sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1")
            .bind(event.target_id)
            .fetch_optional(&mut *conn)
            .await?
    } else {
        None
    };
    let mut readable = std::collections::HashMap::<Uuid, bool>::new();
    let mut tickets = std::collections::HashMap::<Uuid, Option<(Value, eval::View)>>::new();
    for row in rules {
        let rule_id: Uuid = row.try_get("rule_id")?;
        let version_id: Uuid = row.try_get("active_version_id")?;
        let approval_id: Uuid = row.try_get("approval_id")?;
        let Ok(def) = definition::parse(&row.try_get::<Value, _>("definition")?) else {
            continue;
        };
        // The kind the rule waits for, which the event's own kind may only imply.
        let bound: String = row.try_get("event_kind")?;
        let Trigger::Event {
            transition_id,
            filter,
            ..
        } = &def.trigger
        else {
            continue;
        };
        // The approved scope is what a rule may touch; an event elsewhere is none of its business.
        let scope: definition::Scope =
            serde_json::from_value(row.try_get("approved_scope")?).unwrap_or_default();
        if !project.is_some_and(|p| scope.project_ids.contains(&p)) {
            continue;
        }
        if let Some(t) = transition_id
            && uuid_at(&event.facts, "transitionId") != Some(*t)
        {
            continue;
        }
        // Events written by automation start a run only when the rule allows chaining.
        let mut state = ("QUEUED", None::<&str>);
        let chained = caused_by_rule.is_some();
        if chained && !def.settings.allow_chain {
            continue;
        }
        let approver: Uuid = row.try_get("approver_user_id")?;
        let visible = ticket_event && home.is_some_and(|p| scope.project_ids.contains(&p)) && {
            if let std::collections::hash_map::Entry::Vacant(entry) = readable.entry(approver) {
                let ids = [event.target_id];
                let found = crate::visibility::tickets_in_any_state(conn, approver, &ids).await?;
                entry.insert(found.contains(&event.target_id));
            }
            readable[&approver]
        };
        // This rule's own copy: what is filled in for one approver is not another's.
        let mut facts = facts.clone();
        // A Ticket created with an assignee was assigned: before that it had none.
        if bound == "ticket.assigned" && event.kind == "ticket.created" {
            facts["before"]["assigneeId"] = Value::Null;
        }
        // A change the trigger's filter does not take is no run at all, chained or not: only a run that would start
        // is judged as a loop or too deep, so the history never shows a loop that was not one.
        if let Some(filter) = filter.as_ref() {
            // "Today" is the rule's own day, as it is for the run this would queue. Most filters never ask for it,
            // and rules of one zone share the answer: the event path asks the database no more than that.
            let zone = def.settings.time_zone.as_deref().unwrap_or("UTC");
            let today = match days.get(zone) {
                _ if !eval::reads_today(filter) => chrono::NaiveDate::default(),
                Some(day) => *day,
                None => {
                    let day: chrono::NaiveDate =
                        sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
                            .bind(zone)
                            .fetch_one(&mut *conn)
                            .await?;
                    days.insert(zone.to_string(), day);
                    day
                }
            };
            if ticket_event && !visible {
                continue;
            }
            let unrecorded = ticket_event && !facts["after"].is_object();
            let mut current = None;
            if ticket_event && (unrecorded || eval::reads_beyond_event(filter)) {
                if let std::collections::hash_map::Entry::Vacant(entry) = tickets.entry(approver) {
                    entry.insert(ticket_now(conn, event.target_id, approver).await?);
                }
                if let Some(Some((values, view))) = tickets.get(&approver) {
                    if unrecorded {
                        facts["before"] = values.clone();
                        facts["after"] = values.clone();
                    }
                    current = Some(view);
                }
            }
            if !filter_holds(conn, filter, &facts, current, zone, today).await? {
                continue;
            }
        }
        if chained {
            let limit = i32::from(def.settings.max_depth).min(HARD_MAX_DEPTH);
            if lineage.contains(&rule_id) {
                state = ("BLOCKED_LOOP", Some("rule_reentry"));
            } else if depth + 1 > limit {
                state = ("BLOCKED_LOOP", Some("depth_limit"));
            }
        }
        if state.0 == "QUEUED" {
            let recent: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM penfii.automation_runs WHERE rule_id=$1 AND created_at > now() - interval '1 hour'",
            )
            .bind(rule_id)
            .fetch_one(&mut *conn)
            .await?;
            if recent >= RUNS_PER_HOUR {
                state = ("SKIPPED", Some("rate_limited"));
            }
        }
        // A run of a rule without a filter records the values too: its branches and texts read them.
        if visible
            && !facts["after"].is_object()
            && let Some((values, _)) = ticket_now(conn, event.target_id, approver).await?
        {
            facts["before"] = values.clone();
            facts["after"] = values;
        }
        let mut next_lineage = lineage.clone();
        next_lineage.push(rule_id);
        let ticket = (event.target_kind == "TICKET").then_some(event.target_id);
        sqlx::query(
            "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,approval_id,trigger_kind,dedupe_key,event_id,event_kind,
                 trigger_actor_user_id,target_ticket_id,target_project_id,ordering_key,state,state_reason,depth,lineage,context,finished_at)
             VALUES($1,$2,$3,$4,$5,'EVENT',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, CASE WHEN $13='QUEUED' THEN NULL ELSE now() END)
             ON CONFLICT (rule_id, dedupe_key) DO NOTHING",
        )
        .bind(Uuid::new_v4())
        .bind(event.workspace_id)
        .bind(rule_id)
        .bind(version_id)
        .bind(approval_id)
        .bind(event.event_id.to_string())
        .bind(event.event_id)
        .bind(&bound)
        .bind(event.facts.get("triggeredByUserId").and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()).or(event.actor_user_id))
        .bind(ticket)
        .bind(project)
        .bind(ticket.map(|t| format!("{rule_id}:{t}")))
        .bind(state.0)
        .bind(state.1)
        .bind(if chained { depth + 1 } else { 0 })
        .bind(&next_lineage)
        .bind(json!({"before": facts["before"], "after": facts["after"], "facts": event.facts}))
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The ticket as it is now: the values an event records, and every field a condition can name.
async fn ticket_now(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    approver: Uuid,
) -> Result<Option<(Value, eval::View)>, CoreError> {
    let Some(ticket) = crate::work::load_event_ticket(conn, ticket_id, approver).await? else {
        return Ok(None);
    };
    let category: Option<String> =
        sqlx::query_scalar("SELECT category FROM penfii.workflow_statuses WHERE id=$1")
            .bind(ticket.status_id)
            .fetch_optional(&mut *conn)
            .await?;
    let values = crate::work::unchanged_values(conn, &ticket).await?;
    Ok(Some((values, ticket_view(&ticket, category.as_deref()))))
}

/// The trigger's `filter` over the event's before/after values; `current` answers for the fields they do not record.
async fn filter_holds(
    conn: &mut PgConnection,
    filter: &Condition,
    facts: &Value,
    current: Option<&eval::View>,
    zone: &str,
    today: chrono::NaiveDate,
) -> Result<bool, CoreError> {
    let (before, after) = (facts_view(&facts["before"]), facts_view(&facts["after"]));
    let (sets, vars) = (Default::default(), Default::default());
    let current = current.unwrap_or(&after);
    let days = eval::days_of(conn, zone, &[filter], &[&before, &after, current], &vars).await?;
    let env = Env {
        current: Some(current),
        before: Some(&before),
        after: Some(&after),
        sets: &sets,
        variables: &vars,
        today,
        days: &days,
    };
    Ok(eval::evaluate(filter, &env).unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_that_was_not_recorded_before_has_not_changed() {
        let kinds = |before: Value| {
            let after = json!({"requesterId": "b", "assigneeId": "c"});
            trigger_kinds(
                "ticket.restored",
                &json!({"before": before, "after": after}),
            )
        };
        assert_eq!(kinds(json!({})), ["ticket.restored"]);
        assert_eq!(
            kinds(json!({"requesterId": "b", "assigneeId": "c"})),
            ["ticket.restored"]
        );
        // Empty is a recorded value.
        assert_eq!(
            kinds(json!({"requesterId": "b", "assigneeId": null})),
            ["ticket.restored", "ticket.assigned", "ticket.field_changed"]
        );
        assert!(
            kinds(json!({"requesterId": "a"})).contains(&"ticket.stakeholders_changed".to_string())
        );
    }
}
