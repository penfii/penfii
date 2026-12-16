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
use super::views::facts_view;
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
        definition::EVENT_KINDS.contains(&kind)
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
        "SELECT r.id AS rule_id, r.active_version_id, r.approval_id, v.definition, a.approved_scope
         FROM penfii.automation_rules r
         JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.workspace_id=$1 AND r.state='ACTIVE' AND r.trigger_kind='EVENT' AND r.event_kind=$2
         ORDER BY r.created_at, r.id",
    )
    .bind(event.workspace_id)
    .bind(&event.kind)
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

    for row in rules {
        let rule_id: Uuid = row.try_get("rule_id")?;
        let version_id: Uuid = row.try_get("active_version_id")?;
        let approval_id: Uuid = row.try_get("approval_id")?;
        let Ok(def) = definition::parse(&row.try_get::<Value, _>("definition")?) else {
            continue;
        };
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
        // A change the trigger's filter does not take is no run at all, chained or not: only a run that would start
        // is judged as a loop or too deep, so the history never shows a loop that was not one.
        if !filter_holds(filter.as_ref(), &event.facts) {
            continue;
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
        .bind(&event.kind)
        .bind(event.facts.get("triggeredByUserId").and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()).or(event.actor_user_id))
        .bind(ticket)
        .bind(project)
        .bind(ticket.map(|t| format!("{rule_id}:{t}")))
        .bind(state.0)
        .bind(state.1)
        .bind(if chained { depth + 1 } else { 0 })
        .bind(&next_lineage)
        .bind(json!({"before": event.facts["before"], "after": event.facts["after"], "facts": event.facts}))
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The trigger's `filter` over the event's before/after values.
fn filter_holds(filter: Option<&Condition>, facts: &Value) -> bool {
    let Some(filter) = filter else { return true };
    let (before, after) = (facts_view(&facts["before"]), facts_view(&facts["after"]));
    let (sets, vars) = (Default::default(), Default::default());
    let env = Env {
        current: Some(&after),
        before: Some(&before),
        after: Some(&after),
        sets: &sets,
        variables: &vars,
        today: chrono::Utc::now().date_naive(),
    };
    eval::evaluate(filter, &env).unwrap_or(false)
}
