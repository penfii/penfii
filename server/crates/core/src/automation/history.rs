//! Run history, preview and recovery (PFI-071). Everything here is read-only except `retry_run`, which only puts a
//! run back in the queue: the runner continues from the first step that did not succeed and each step's idempotency
//! key makes one that did apply a replay.

use std::collections::{HashMap, HashSet};

use penfii_contracts::{
    AutomationExampleEvent, AutomationPreview, AutomationPreviewAction, AutomationRecentProblems,
    AutomationRunDetail, AutomationRunList, AutomationRunStep, AutomationRunSummary,
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row, postgres::PgRow};
use uuid::Uuid;

use super::definition::{self, Condition};
use super::eval::{self, Env};
use super::rules::{can_manage_project_rules, load_rule, require_manage, workspace_manager};
use super::runner::select_branches;
use super::texts;
use super::views::{self, VariableInput};
use crate::error::CoreError;

const RETRYABLE: &[&str] = &[
    "FAILED",
    "PARTIAL",
    "BLOCKED_PERMISSION",
    "BLOCKED_WORKFLOW",
    "BLOCKED_MAPPING",
];

/// The results that need action (PFI-128): the ones that can be run again, and a stop by the loop guard. The
/// consecutive-failure counter that suspends a rule is a different contract and does not use this set.
pub const PROBLEM_STATES: &[&str] = &[
    "FAILED",
    "PARTIAL",
    "BLOCKED_PERMISSION",
    "BLOCKED_WORKFLOW",
    "BLOCKED_MAPPING",
    "BLOCKED_LOOP",
];

/// The value of a run list's `state` filter that stands for every result in `PROBLEMS_STATES` ("failures and blocks").
pub const PROBLEMS_FILTER: &str = "PROBLEMS";

/// The window of "recent" in days: the run log's "last 7 days".
pub const PROBLEM_WINDOW_DAYS: i32 = 7;

/// The recent problems of each of `rule_ids`, from one query for all of them (no query per rule): the count in the
/// window, when the latest ended, and the result of the latest finished run. It uses `automation_runs_rule_idx`
/// (rule, created_at): the window is a range on it and the latest finished run is the first match backwards.
/// Every id has an entry.
pub async fn recent_problems(
    conn: &mut sqlx::PgConnection,
    rule_ids: &[Uuid],
) -> Result<HashMap<Uuid, AutomationRecentProblems>, CoreError> {
    let since = chrono::Utc::now() - chrono::Duration::days(i64::from(PROBLEM_WINDOW_DAYS));
    let rows = sqlx::query(
        "SELECT ids.id AS rule_id, p.count, p.latest_at, l.state AS last_state
         FROM unnest($1::uuid[]) AS ids(id)
         CROSS JOIN LATERAL (
             SELECT count(*) AS count, max(finished_at) AS latest_at FROM penfii.automation_runs
             WHERE rule_id = ids.id AND created_at >= $2 AND finished_at IS NOT NULL AND state = ANY($3)
         ) p
         LEFT JOIN LATERAL (
             SELECT state FROM penfii.automation_runs
             WHERE rule_id = ids.id AND finished_at IS NOT NULL ORDER BY created_at DESC LIMIT 1
         ) l ON true",
    )
    .bind(rule_ids)
    .bind(since)
    .bind(PROBLEM_STATES.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    .fetch_all(&mut *conn)
    .await?;
    let mut out = HashMap::new();
    for row in &rows {
        out.insert(
            row.try_get::<Uuid, _>("rule_id")?,
            AutomationRecentProblems {
                count: row.try_get("count")?,
                window_days: PROBLEM_WINDOW_DAYS,
                since,
                latest_at: row.try_get("latest_at")?,
                last_finished_state: row.try_get("last_state")?,
            },
        );
    }
    Ok(out)
}

/// A rule with no run to speak of: the answer when a rule has no entry (it is never expected to).
pub fn no_problems() -> AutomationRecentProblems {
    AutomationRecentProblems {
        count: 0,
        window_days: PROBLEM_WINDOW_DAYS,
        since: chrono::Utc::now() - chrono::Duration::days(i64::from(PROBLEM_WINDOW_DAYS)),
        latest_at: None,
        last_finished_state: None,
    }
}

/// The states a run list's `state` filter stands for: one result, or all of the problems.
fn states_of(filter: &RunFilter) -> Option<Vec<String>> {
    filter.state.as_deref().map(|state| {
        if state == PROBLEMS_FILTER {
            PROBLEM_STATES.iter().map(|s| s.to_string()).collect()
        } else {
            vec![state.to_string()]
        }
    })
}

fn summary(row: &PgRow) -> Result<AutomationRunSummary, sqlx::Error> {
    Ok(AutomationRunSummary {
        id: row.try_get("id")?,
        rule_id: row.try_get("rule_id")?,
        rule_name: row.try_get("rule_name")?,
        version_no: row.try_get("version_no")?,
        trigger_kind: row.try_get("trigger_kind")?,
        state: row.try_get("state")?,
        state_reason: row.try_get("state_reason")?,
        target_ticket_id: row.try_get("target_ticket_id")?,
        target_ticket_key: row.try_get("ticket_key")?,
        target_hidden: false,
        target_trashed: row.try_get("target_trashed")?,
        triggered_by_name: row.try_get("triggered_by_name")?,
        depth: row.try_get("depth")?,
        created_at: row.try_get("created_at")?,
        finished_at: row.try_get("finished_at")?,
    })
}

const RUN_SELECT: &str = "SELECT r.id, r.rule_id, (SELECT name FROM penfii.automation_rules WHERE id=r.rule_id) AS rule_name, v.version_no, r.trigger_kind, r.state, r.state_reason, r.target_ticket_id,
        (SELECT t.public_key FROM penfii.tickets t WHERE t.id=r.target_ticket_id) AS ticket_key,
        COALESCE((SELECT t.trashed_at IS NOT NULL OR t.purged_at IS NOT NULL FROM penfii.tickets t WHERE t.id=r.target_ticket_id), false) AS target_trashed,
        (SELECT display_name FROM penfii.users WHERE id=r.trigger_actor_user_id) AS triggered_by_name,
        r.depth, r.created_at, r.finished_at, r.condition_result
     FROM penfii.automation_runs r JOIN penfii.automation_rule_versions v ON v.id=r.version_id";

/// Which runs a list shows: by result (the run's state) and by the time they were queued (`from` inclusive,
/// `to` exclusive).
#[derive(Debug, Clone, Default)]
pub struct RunFilter {
    pub state: Option<String>,
    pub from: Option<chrono::DateTime<chrono::Utc>>,
    pub to: Option<chrono::DateTime<chrono::Utc>>,
}

/// The rule's runs, newest first. Only people who manage the rule see them (they can show ticket keys).
pub async fn list_runs(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    filter: &RunFilter,
    limit: i64,
) -> Result<AutomationRunList, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    runs_of(&mut tx, actor, &[rule_id], filter, limit).await
}

/// The runs of every rule the actor manages in the workspace (all of them for an owner or admin, the rules of
/// the projects they administer otherwise), optionally of one rule, newest first.
pub async fn list_workspace_runs(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    rule_id: Option<Uuid>,
    filter: &RunFilter,
    limit: i64,
) -> Result<AutomationRunList, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let manager = workspace_manager(&mut conn, workspace_id, actor).await?;
    let rules = sqlx::query(
        "SELECT id, project_id FROM penfii.automation_rules WHERE workspace_id=$1 AND ($2::uuid IS NULL OR id=$2)",
    )
    .bind(workspace_id)
    .bind(rule_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut ids = Vec::new();
    let mut projects: HashMap<Uuid, bool> = HashMap::new();
    for row in &rules {
        let id: Uuid = row.try_get("id")?;
        if manager {
            ids.push(id);
            continue;
        }
        let Some(project) = row.try_get::<Option<Uuid>, _>("project_id")? else {
            continue;
        };
        let allowed = match projects.get(&project) {
            Some(known) => *known,
            None => {
                let ok = can_manage_project_rules(&mut conn, actor, workspace_id, project).await?;
                projects.insert(project, ok);
                ok
            }
        };
        if allowed {
            ids.push(id);
        }
    }
    runs_of(&mut conn, actor, &ids, filter, limit).await
}

async fn runs_of(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    rule_ids: &[Uuid],
    filter: &RunFilter,
    limit: i64,
) -> Result<AutomationRunList, CoreError> {
    let rows = sqlx::query(&format!(
        "{RUN_SELECT} WHERE r.rule_id = ANY($1) AND ($2::text[] IS NULL OR r.state = ANY($2))
           AND ($3::timestamptz IS NULL OR r.created_at >= $3) AND ($4::timestamptz IS NULL OR r.created_at < $4)
         ORDER BY r.seq DESC LIMIT $5"
    ))
    .bind(rule_ids)
    .bind(states_of(filter))
    .bind(filter.from)
    .bind(filter.to)
    .bind(limit.clamp(1, 200))
    .fetch_all(&mut *conn)
    .await?;
    let mut runs: Vec<AutomationRunSummary> = rows.iter().map(summary).collect::<Result<_, _>>()?;
    let mut targets: Vec<Uuid> = runs.iter().filter_map(|r| r.target_ticket_id).collect();
    targets.sort();
    targets.dedup();
    let hidden = unreadable(conn, actor, &targets).await?;
    for run in &mut runs {
        hide_target(run, &hidden);
    }
    Ok(AutomationRunList { runs })
}

/// A run's target ticket that the viewer may not read is left out: the history shows a private target instead of
/// its key (design `automation.md` §History: target text only for a viewer who can read the target). A trashed or
/// purged target is judged as where it was (its Project and channel), so its readers still see it, as trashed.
fn hide_target(run: &mut AutomationRunSummary, hidden: &HashSet<Uuid>) {
    if run.target_ticket_id.is_some_and(|id| hidden.contains(&id)) {
        run.target_ticket_id = None;
        run.target_ticket_key = None;
        run.target_hidden = true;
        run.target_trashed = false;
    }
}

fn uuids_in(value: &Value, out: &mut Vec<Uuid>) {
    match value {
        Value::String(s) => {
            if let Ok(id) = Uuid::parse_str(s) {
                out.push(id);
            }
        }
        Value::Array(items) => items.iter().for_each(|v| uuids_in(v, out)),
        Value::Object(map) => map.values().for_each(|v| uuids_in(v, out)),
        _ => {}
    }
}

/// The tickets and channels among `ids` that exist and that `actor` may not read. A ticket is judged whatever its
/// trash state, so the list and the detail of a run agree on a trashed or purged ticket.
async fn unreadable(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    let tickets: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.tickets WHERE id = ANY($1)")
        .bind(ids)
        .fetch_all(&mut *conn)
        .await?;
    let channels: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM penfii.channels WHERE id = ANY($1)")
            .bind(ids)
            .fetch_all(&mut *conn)
            .await?;
    let readable_tickets = crate::visibility::tickets_in_any_state(conn, actor, &tickets).await?;
    let readable_channels = crate::visibility::channels(conn, actor, &channels).await?;
    Ok(tickets
        .into_iter()
        .filter(|id| !readable_tickets.contains(id))
        .chain(
            channels
                .into_iter()
                .filter(|id| !readable_channels.contains(id)),
        )
        .collect())
}

pub async fn get_run(
    pool: &PgPool,
    actor: Uuid,
    run_id: Uuid,
) -> Result<AutomationRunDetail, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let row = sqlx::query(&format!("{RUN_SELECT} WHERE r.id=$1"))
        .bind(run_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(CoreError::NotFound)?;
    let run = summary(&row)?;
    let rule = load_rule(&mut tx, run.rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let rows = sqlx::query(
        "SELECT step_no, action_kind, state, error_code, params_resolved, result_refs, target_ticket_id, source_ticket_ids FROM penfii.automation_run_steps WHERE run_id=$1 ORDER BY step_no",
    )
    .bind(run_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut named = Vec::new();
    named.extend(run.target_ticket_id);
    for s in &rows {
        named.extend(s.try_get::<Option<Uuid>, _>("target_ticket_id")?);
        named.extend(s.try_get::<Vec<Uuid>, _>("source_ticket_ids")?);
        uuids_in(
            &s.try_get::<Option<Value>, _>("params_resolved")?
                .unwrap_or(Value::Null),
            &mut named,
        );
        uuids_in(&s.try_get::<Value, _>("result_refs")?, &mut named);
    }
    named.sort();
    named.dedup();
    // What the viewer may not read is left out of the detail: the steps that name it show their kind, state and
    // error code only.
    let hidden = unreadable(&mut tx, actor, &named).await?;
    let mut run = run;
    hide_target(&mut run, &hidden);
    let steps = rows
        .iter()
        .map(|s| {
            let params: Option<Value> = s.try_get("params_resolved")?;
            let refs: Value = s.try_get("result_refs")?;
            let mut ids = Vec::new();
            ids.extend(s.try_get::<Option<Uuid>, _>("target_ticket_id")?);
            // The tickets whose data went into the text (search hits) count as named by it.
            ids.extend(s.try_get::<Vec<Uuid>, _>("source_ticket_ids")?);
            uuids_in(params.as_ref().unwrap_or(&Value::Null), &mut ids);
            uuids_in(&refs, &mut ids);
            let masked = ids.iter().any(|id| hidden.contains(id));
            Ok(AutomationRunStep {
                step_no: s.try_get("step_no")?,
                action_kind: s.try_get("action_kind")?,
                state: s.try_get("state")?,
                error_code: s.try_get("error_code")?,
                params_resolved: if masked { None } else { params },
                result_refs: if masked { json!({}) } else { refs },
                masked,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let uncertain = steps.iter().any(|s| s.state == "RUNNING");
    let can_retry = RETRYABLE.contains(&run.state.as_str())
        && !uncertain
        && rule.state == "ACTIVE"
        && sqlx::query_scalar::<_, bool>("SELECT r.version_id = ru.active_version_id FROM penfii.automation_runs r JOIN penfii.automation_rules ru ON ru.id=r.rule_id WHERE r.id=$1")
            .bind(run_id)
            .fetch_one(&mut *tx)
            .await?;
    Ok(AutomationRunDetail {
        run,
        steps,
        condition_result: row.try_get("condition_result")?,
        can_retry,
    })
}

/// The runs that ended as SUCCEEDED or PARTIAL with fewer steps recorded than the branches they matched have
/// actions: up to 0.7.2 an interrupted run could end without the rest of its steps (PFI-309). Only the runs still
/// kept can be counted; nothing is run again.
pub async fn count_runs_missing_steps(pool: &PgPool) -> Result<i64, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_runs r
         JOIN penfii.automation_rule_versions v ON v.id=r.version_id
         WHERE r.state IN ('SUCCEEDED','PARTIAL') AND jsonb_typeof(r.condition_result)='array'
           AND (SELECT count(*) FROM penfii.automation_run_steps s WHERE s.run_id=r.id) <
               (SELECT coalesce(sum(jsonb_array_length(v.definition->'branches'->((c->>'branch')::int)->'actions')),0)
                FROM jsonb_array_elements(r.condition_result) c WHERE c->>'matched'='true')",
    )
    .fetch_one(pool)
    .await?)
}

/// Queues the run again. It continues from the first step that did not succeed; succeeded steps are never repeated,
/// and a run whose last step is still marked RUNNING (outcome unknown) is refused until the runner has settled it.
pub async fn retry_run(
    pool: &PgPool,
    actor: Uuid,
    run_id: Uuid,
) -> Result<AutomationRunDetail, CoreError> {
    let detail = get_run(pool, actor, run_id).await?;
    if !detail.can_retry {
        return Err(CoreError::conflict(
            "not_retryable",
            "this run cannot be retried now (not failed, still running, or the rule changed)",
        ));
    }
    let mut tx = pool.begin().await?;
    let changed = sqlx::query(
        "UPDATE penfii.automation_runs SET state='QUEUED', state_reason=NULL, finished_at=NULL, available_at=now(), lease_token=NULL, lease_until=NULL
         WHERE id=$1 AND state = ANY($2)",
    )
    .bind(run_id)
    .bind(RETRYABLE.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() == 0 {
        return Err(CoreError::conflict(
            "not_retryable",
            "the run changed meanwhile",
        ));
    }
    sqlx::query(
        "UPDATE penfii.automation_run_steps SET state='PENDING', error_code=NULL, finished_at=NULL WHERE run_id=$1 AND state IN ('FAILED','BLOCKED','SKIPPED')",
    )
    .bind(run_id)
    .execute(&mut *tx)
    .await?;
    let rule = detail.run.rule_id;
    let ws: Uuid =
        sqlx::query_scalar("SELECT workspace_id FROM penfii.automation_rules WHERE id=$1")
            .bind(rule)
            .fetch_one(&mut *tx)
            .await?;
    crate::audit::audit(
        &mut tx,
        ws,
        Some(actor),
        "automation.run_retried",
        "AUTOMATION_RUN",
        run_id,
        json!({"ruleId": rule}),
    )
    .await?;
    tx.commit().await?;
    super::schedule::run_soon();
    get_run(pool, actor, run_id).await
}

/// What the rule's draft would do for a ticket, judged as the caller and without doing anything. The branches are
/// chosen by the same function the runner uses.
pub async fn preview(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    ticket_id: Option<Uuid>,
    example: Option<&AutomationExampleEvent>,
) -> Result<AutomationPreview, CoreError> {
    let mut conn = pool.acquire().await?;
    let rule = load_rule(&mut conn, rule_id, false).await?;
    require_manage(
        &mut conn,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let draft: Value = sqlx::query_scalar(
        "SELECT definition FROM penfii.automation_rule_versions WHERE rule_id=$1 AND kind='DRAFT'",
    )
    .bind(rule_id)
    .fetch_one(&mut *conn)
    .await?;
    drop(conn);
    let def = definition::parse(&draft).map_err(|p| {
        CoreError::conflict(
            "automation_invalid",
            format!("the draft has {} problem(s); validate it first", p.len()),
        )
    })?;
    let none = |outcome: &str, note: &str| AutomationPreview {
        ticket_key: None,
        outcome: outcome.into(),
        branches: Vec::new(),
        actions: Vec::new(),
        note: Some(texts::english(texts::NOTES, note, &[])),
        note_code: Some(note.into()),
    };
    let Some(ticket_id) = ticket_id else {
        return Ok(none("NO_TARGET", "choose_ticket"));
    };
    let Some((ticket, view)) = views::load_ticket(pool, actor, &def.scope, ticket_id).await? else {
        return Ok(none("NO_TARGET", "ticket_out_of_scope"));
    };
    // An example change: the field has the "before" value on one side and the "after" value on the other; the
    // ticket's current values stand for everything else. Without one both sides are the ticket as it is.
    let (before_view, current_view) = match example {
        Some(change) if matches!(def.trigger, definition::Trigger::Event { .. }) => {
            if !view.contains_key(&change.field) || change.field == "statusCategory" {
                return Err(CoreError::validation(format!(
                    "'{}' is not a field of an event",
                    change.field
                )));
            }
            let (mut before, mut after) = (view.clone(), view.clone());
            before.insert(
                change.field.clone(),
                change.before.clone().unwrap_or(Value::Null),
            );
            after.insert(
                change.field.clone(),
                change.after.clone().unwrap_or(Value::Null),
            );
            if change.field == "status" {
                for (side, value) in [(&mut before, &change.before), (&mut after, &change.after)] {
                    let id = value
                        .as_ref()
                        .and_then(Value::as_str)
                        .and_then(|s| Uuid::parse_str(s).ok());
                    let category = match id {
                        Some(id) => views::status_categories(pool, &[id]).await?.remove(&id),
                        None => None,
                    };
                    side.insert(
                        "statusCategory".into(),
                        category.map_or(Value::Null, Value::from),
                    );
                }
            }
            (before, after)
        }
        _ => (view.clone(), view.clone()),
    };
    let view = current_view;
    let conditions: Vec<&Condition> = def
        .branches
        .iter()
        .filter_map(|b| b.when.as_ref())
        .collect();
    let used = views::contexts_used(&conditions);
    let zone = def.settings.time_zone.as_deref().unwrap_or("UTC");
    let today: chrono::NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
        .bind(zone)
        .fetch_one(pool)
        .await?;
    let found = match &def.search {
        Some(search) => {
            Some(views::run_search(pool, actor, &def.scope, search, zone, today).await?)
        }
        None => None,
    };
    let sets = views::load_sets(
        pool,
        actor,
        &def.scope,
        Some((&ticket, &view)),
        &used,
        found.as_ref().map(|(set, _)| set.clone()),
    )
    .await?;
    let name: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
            .bind(actor)
            .fetch_optional(pool)
            .await?;
    let names = views::status_names(pool, &def.scope, &[Some(&view), Some(&before_view)]).await?;
    // A change is previewed against the ticket as it is: before and after are the same, so "changed" is false.
    let variables = views::variables(&VariableInput {
        ticket: Some(&ticket),
        current: Some(&view),
        before: Some(&before_view),
        after: Some(&view),
        trigger_actor: name.map(|n| (actor, n)),
        today,
        inputs: &serde_json::Map::new(),
        names: &names,
        search: found.as_ref().map(|(_, summary)| summary),
    });
    let judged: Vec<&Condition> = match &def.trigger {
        definition::Trigger::Event {
            filter: Some(filter),
            ..
        } => conditions.iter().copied().chain([filter]).collect(),
        definition::Trigger::Schedule {
            target_filter: Some(filter),
            ..
        }
        | definition::Trigger::DueDate {
            target_filter: Some(filter),
            ..
        } => conditions.iter().copied().chain([filter]).collect(),
        _ => conditions.clone(),
    };
    let compared: Vec<&eval::View> = sets
        .values()
        .flat_map(|set| &set.items)
        .chain([&view, &before_view])
        .collect();
    let days = eval::days_of(pool, zone, &judged, &compared, &variables).await?;
    let env = Env {
        current: Some(&view),
        before: Some(&before_view),
        after: Some(&view),
        sets: &sets,
        variables: &variables,
        today,
        days: &days,
    };
    if let definition::Trigger::Event {
        filter: Some(filter),
        ..
    } = &def.trigger
        && !eval::evaluate(filter, &env).unwrap_or(false)
    {
        let mut out = none("NO_MATCH", "trigger_filter");
        out.ticket_key = Some(ticket.key);
        return Ok(out);
    }
    // The scan takes only the Tickets the target filter holds for, and judges it without event values.
    if let definition::Trigger::Schedule {
        target_filter: Some(filter),
        ..
    }
    | definition::Trigger::DueDate {
        target_filter: Some(filter),
        ..
    } = &def.trigger
    {
        let scanned = Env {
            current: Some(&view),
            before: None,
            after: None,
            sets: &Default::default(),
            variables: &Default::default(),
            today,
            days: &days,
        };
        if !eval::evaluate(filter, &scanned).unwrap_or(false) {
            let mut out = none("NO_MATCH", "not_a_target");
            out.ticket_key = Some(ticket.key);
            return Ok(out);
        }
    }
    let (branches, chosen) = match select_branches(&def, &env) {
        Ok(done) => done,
        Err(error) => {
            // Not a sentence of the table: the engine's own word, shown as it is.
            let mut out = none("NO_MATCH", "trigger_filter");
            out.note = Some(format!("{error:?}"));
            out.note_code = None;
            out.ticket_key = Some(ticket.key);
            return Ok(out);
        }
    };
    let mut actions = Vec::new();
    let mut step_no = 0;
    for index in &chosen {
        for action in &def.branches[*index].actions {
            step_no += 1;
            let (params, problem) =
                match super::text::render_params(&action.kind, &action.params, &variables) {
                    Ok(p) => (Some(p), None),
                    Err(name) => (None, Some(format!("missing_variable:{name}"))),
                };
            actions.push(AutomationPreviewAction {
                branch: *index as i32,
                step_no,
                kind: action.kind.clone(),
                params,
                problem,
            });
        }
    }
    let current = matches!(def.trigger, definition::Trigger::Event { .. }) && example.is_none();
    Ok(AutomationPreview {
        ticket_key: Some(ticket.key),
        outcome: if chosen.is_empty() {
            "NO_MATCH"
        } else {
            "WOULD_RUN"
        }
        .into(),
        branches,
        actions,
        note: current.then(|| texts::english(texts::NOTES, "current_values", &[])),
        note_code: current.then(|| "current_values".into()),
    })
}
