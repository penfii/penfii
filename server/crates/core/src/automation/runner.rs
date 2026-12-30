//! Executes queued runs. A run is claimed with a lease and then executed step by step *outside* any transaction,
//! because every step is a core command with its own transaction. A crash leaves the run RUNNING with an expired
//! lease; the next claim continues it from the first step that did not succeed, and the step's idempotency key
//! (`auto:<run>:<step>`) makes a step that did apply a replay instead of a second effect.

use std::collections::HashMap;

use chrono::NaiveDate;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::actions::{StepContext, StepFailure};
use super::definition::{self, BranchMode, Condition, Definition};
use super::eval::{self, Env};
use super::text;
use super::views::{self, VariableInput};
use tokio::sync::broadcast;

use crate::error::CoreError;
use crate::origin::{AutomationCall, within_automation};
use crate::platform::ChangeNotice;

pub const LEASE_SECS: i64 = 120;
/// Five runs in a row that fail suspend the rule.
pub const FAILURES_BEFORE_SUSPENSION: i32 = 5;
/// Transient database trouble is retried this often before the run fails.
const MAX_ATTEMPTS: i32 = 5;

#[derive(Debug, Clone)]
struct Claimed {
    id: Uuid,
    workspace_id: Uuid,
    rule_id: Uuid,
    version_id: Uuid,
    ticket_id: Option<Uuid>,
    trigger_actor: Option<Uuid>,
    depth: i32,
    lineage: Vec<Uuid>,
    context: Value,
    attempts: i32,
}

/// Runs everything that can run now. `workspace` restricts it (tests); production passes `None`. Each step's write
/// is announced on `changes` (the open pages' broadcast) as the same write through the API would be.
/// Returns how many runs were taken.
pub async fn run_pending(
    pool: &PgPool,
    workspace: Option<Uuid>,
    changes: Option<&broadcast::Sender<ChangeNotice>>,
) -> Result<usize, CoreError> {
    let mut taken = 0;
    while let Some(run) = claim(pool, workspace).await? {
        taken += 1;
        let id = run.id;
        if let Err(error) = execute(pool, run, changes).await {
            // The run stays RUNNING; its lease runs out and it is taken again.
            tracing::warn!(run = %id, ?error, "automation run was interrupted");
            return Err(error);
        }
    }
    Ok(taken)
}

async fn claim(pool: &PgPool, workspace: Option<Uuid>) -> Result<Option<Claimed>, CoreError> {
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "SELECT r.id FROM penfii.automation_runs r
         WHERE ((r.state='QUEUED' AND r.available_at <= now()) OR (r.state='RUNNING' AND r.lease_until < now()))
           AND ($1::uuid IS NULL OR r.workspace_id=$1)
           AND (r.ordering_key IS NULL OR NOT EXISTS (
                SELECT 1 FROM penfii.automation_runs o
                WHERE o.ordering_key=r.ordering_key AND o.seq < r.seq AND o.state IN ('QUEUED','RUNNING')))
         ORDER BY r.seq LIMIT 1 FOR UPDATE OF r SKIP LOCKED",
    )
    .bind(workspace)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let id: Uuid = row.try_get("id")?;
    let run = sqlx::query(
        "UPDATE penfii.automation_runs SET state='RUNNING', lease_token=$2, lease_until=now() + make_interval(secs => $3),
             attempts=attempts+1, started_at=coalesce(started_at, now())
         WHERE id=$1
         RETURNING id, workspace_id, rule_id, version_id, target_ticket_id, trigger_actor_user_id, depth, lineage, context, attempts",
    )
    .bind(id)
    .bind(Uuid::new_v4())
    .bind(LEASE_SECS as f64)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(Claimed {
        id: run.try_get("id")?,
        workspace_id: run.try_get("workspace_id")?,
        rule_id: run.try_get("rule_id")?,
        version_id: run.try_get("version_id")?,
        ticket_id: run.try_get("target_ticket_id")?,
        trigger_actor: run.try_get("trigger_actor_user_id")?,
        depth: run.try_get("depth")?,
        lineage: run.try_get("lineage")?,
        context: run.try_get("context")?,
        attempts: run.try_get("attempts")?,
    }))
}

/// A transaction that holds these Tickets while something read from them is recorded, or `None` when one of them has
/// been erased for good meanwhile: its erasure either waits and then removes what is recorded, or is already done and
/// nothing is recorded.
async fn hold_tickets(
    pool: &PgPool,
    tickets: &[Uuid],
) -> Result<Option<sqlx::Transaction<'static, sqlx::Postgres>>, CoreError> {
    let wanted: std::collections::BTreeSet<Uuid> = tickets.iter().copied().collect();
    let wanted: Vec<Uuid> = wanted.into_iter().collect();
    let mut tx = pool.begin().await?;
    let held: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.tickets WHERE id = ANY($1) AND purged_at IS NULL ORDER BY id FOR SHARE",
    )
    .bind(&wanted)
    .fetch_all(&mut *tx)
    .await?;
    Ok((held.len() == wanted.len()).then_some(tx))
}

async fn finish(
    pool: &PgPool,
    run: &Claimed,
    state: &str,
    reason: Option<&str>,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    finish_in(&mut tx, run, state, reason).await?;
    tx.commit().await?;
    Ok(())
}

/// [`finish`] as part of the caller's transaction: the run's end, the rule's failure count and a suspension it causes.
async fn finish_in(
    conn: &mut sqlx::PgConnection,
    run: &Claimed,
    state: &str,
    reason: Option<&str>,
) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.automation_runs SET state=$2, state_reason=$3, finished_at=now(), lease_token=NULL, lease_until=NULL WHERE id=$1",
    )
    .bind(run.id)
    .bind(state)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    // Consecutive failures count runs that did their job wrongly; blocked and skipped runs are not failures. A run
    // blocked because its text cannot go where the rule sends it is one: the rule as written cannot do its job, and
    // five in a row stop it and tell its owner, instead of blocking quietly forever.
    let failed = matches!(state, "FAILED" | "PARTIAL")
        || (state == "BLOCKED_PERMISSION" && reason == Some("audience_cannot_read"));
    let succeeded = matches!(state, "SUCCEEDED" | "NO_MATCH");
    if failed || succeeded {
        let count: Option<i32> = sqlx::query_scalar(
            "UPDATE penfii.automation_rules SET consecutive_failures = CASE WHEN $2 THEN consecutive_failures+1 ELSE 0 END
             WHERE id=$1 RETURNING consecutive_failures",
        )
        .bind(run.rule_id)
        .bind(failed)
        .fetch_optional(&mut *conn)
        .await?;
        if count.is_some_and(|c| c >= FAILURES_BEFORE_SUSPENSION) {
            suspend_rule_in(conn, run, "REPEATED_FAILURES", None).await?;
        }
    }
    Ok(())
}

async fn suspend_rule(
    pool: &PgPool,
    run: &Claimed,
    reason: &str,
    target_channel: Option<Uuid>,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    suspend_rule_in(&mut tx, run, reason, target_channel).await?;
    tx.commit().await?;
    Ok(())
}

async fn suspend_rule_in(
    conn: &mut sqlx::PgConnection,
    run: &Claimed,
    reason: &str,
    target_channel: Option<Uuid>,
) -> Result<(), CoreError> {
    super::rules::suspend(&mut *conn, run.rule_id, reason, target_channel).await?;
    crate::audit::audit(
        conn,
        run.workspace_id,
        None,
        "automation.rule_suspended",
        "AUTOMATION_RULE",
        run.rule_id,
        json!({"reason": reason, "runId": run.id, "targetChannelId": target_channel}),
    )
    .await?;
    Ok(())
}

struct Loaded {
    definition: Definition,
    version_no: i32,
    approver: Uuid,
    scope: definition::Scope,
    time_zone: String,
}

async fn execute(
    pool: &PgPool,
    run: Claimed,
    changes: Option<&broadcast::Sender<ChangeNotice>>,
) -> Result<(), CoreError> {
    // Before anything can end the run: a change an interrupted attempt committed is recorded.
    record_committed_steps(pool, &run).await?;
    // The rule must still be active at the version that queued the run, with an approval that still holds.
    let row = sqlx::query(
        "SELECT r.state, r.active_version_id, r.approval_id, v.definition, v.version_no, a.approver_user_id, a.approved_scope
         FROM penfii.automation_rules r
         JOIN penfii.automation_rule_versions v ON v.id=$2
         LEFT JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.id=$1",
    )
    .bind(run.rule_id)
    .bind(run.version_id)
    .fetch_one(pool)
    .await?;
    let state: String = row.try_get("state")?;
    let active: Option<Uuid> = row.try_get("active_version_id")?;
    if state != "ACTIVE" || active != Some(run.version_id) {
        return finish(pool, &run, "CANCELED", Some("rule_inactive")).await;
    }
    // A run of an archived Project, or of one in the trash, does not run, and is not kept for later: after the Project
    // is back it is not started (a schedule's missed occurrences are skipped the same way).
    let closed: Option<(bool, bool)> = sqlx::query_as(
        "SELECT p.archived_at IS NOT NULL, p.trashed_at IS NOT NULL
         FROM penfii.automation_runs r
         JOIN penfii.projects p
           ON p.id = COALESCE(r.target_project_id, (SELECT t.project_id FROM penfii.tickets t WHERE t.id = r.target_ticket_id))
         WHERE r.id = $1",
    )
    .bind(run.id)
    .fetch_optional(pool)
    .await?;
    if let Some((archived, trashed)) = closed
        && (archived || trashed)
    {
        let reason = if trashed {
            "project_trashed"
        } else {
            "project_archived"
        };
        return finish(pool, &run, "CANCELED", Some(reason)).await;
    }
    let mut conn = pool.acquire().await?;
    let check = super::rules::approval_check(&mut conn, run.rule_id).await?;
    drop(conn);
    match check {
        super::rules::ApprovalCheck::Valid => {}
        super::rules::ApprovalCheck::ApprovalLost => {
            suspend_rule(pool, &run, "APPROVAL_LOST", None).await?;
            return finish(pool, &run, "BLOCKED_PERMISSION", Some("approval_lost")).await;
        }
        // The approver is fine; a channel the rule writes to is archived or in the trash (PFI-178). The rule stops with
        // its own reason and this run is cancelled, not kept: when the channel is back, nothing queued is sent.
        super::rules::ApprovalCheck::TargetClosed { channel_id } => {
            suspend_rule(pool, &run, "TARGET_ARCHIVED", Some(channel_id)).await?;
            return finish(pool, &run, "CANCELED", Some("target_archived")).await;
        }
    }
    let definition = match definition::parse(&row.try_get::<Value, _>("definition")?) {
        Ok(d) => d,
        Err(_) => return finish(pool, &run, "FAILED", Some("definition_invalid")).await,
    };
    let time_zone = definition
        .settings
        .time_zone
        .clone()
        .unwrap_or_else(|| "UTC".into());
    let loaded = Loaded {
        definition,
        version_no: row.try_get("version_no")?,
        approver: row.try_get("approver_user_id")?,
        scope: serde_json::from_value(row.try_get("approved_scope")?).unwrap_or_default(),
        time_zone,
    };
    let actor_user_id = {
        let mut tx = pool.begin().await?;
        let id = super::rules::ensure_actor(&mut tx, run.workspace_id).await?;
        tx.commit().await?;
        id
    };
    let call = AutomationCall {
        rule_id: run.rule_id,
        run_id: run.id,
        version_no: loaded.version_no,
        approver_id: loaded.approver,
        actor_user_id,
        triggered_by: run.trigger_actor,
        depth: run.depth,
        lineage: run.lineage.clone(),
    };
    within_automation(call, work(pool, &run, &loaded, changes)).await
}

async fn work(
    pool: &PgPool,
    run: &Claimed,
    loaded: &Loaded,
    changes: Option<&broadcast::Sender<ChangeNotice>>,
) -> Result<(), CoreError> {
    let def = &loaded.definition;
    let today: NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
        .bind(&loaded.time_zone)
        .fetch_one(pool)
        .await?;

    // Steps already planned (a continued run) are not planned again.
    let planned: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.automation_run_steps WHERE run_id=$1")
            .bind(run.id)
            .fetch_one(pool)
            .await?;

    // What the run came from, for the texts of its steps: the same for the first attempt and a continued one.
    let before = views::facts_view(&run.context["before"]);
    let after = views::facts_view(&run.context["after"]);
    let trigger_actor = match run.trigger_actor {
        Some(id) => {
            sqlx::query_scalar::<_, String>("SELECT display_name FROM penfii.users WHERE id=$1")
                .bind(id)
                .fetch_optional(pool)
                .await?
                .map(|n| (id, n))
        }
        None => None,
    };

    let mut variables;
    // The tickets the rule's search matched; a step whose text uses them records them (history masking).
    let search_ids: Vec<Uuid>;
    if planned == 0 {
        // The ticket as the approver may read it, inside the approved scope; hidden means the run has nothing to do.
        let mut ticket = None;
        let mut current_view = None;
        if let Some(id) = run.ticket_id {
            match views::load_ticket(pool, loaded.approver, &loaded.scope, id).await? {
                Some((t, v)) => {
                    ticket = Some(t);
                    current_view = Some(v);
                }
                None => return finish(pool, run, "SKIPPED", Some("target_hidden")).await,
            }
        }
        let conditions: Vec<&Condition> = def
            .branches
            .iter()
            .filter_map(|b| b.when.as_ref())
            .collect();
        let used = views::contexts_used(&conditions);
        let found = match &def.search {
            Some(search) => Some(
                views::run_search(
                    pool,
                    loaded.approver,
                    &loaded.scope,
                    search,
                    &loaded.time_zone,
                    today,
                )
                .await?,
            ),
            None => None,
        };
        search_ids = found
            .as_ref()
            .map(|(_, summary)| summary.ids.clone())
            .unwrap_or_default();
        let sets = views::load_sets(
            pool,
            loaded.approver,
            &loaded.scope,
            ticket.as_ref().zip(current_view.as_ref()),
            &used,
            found.as_ref().map(|(set, _)| set.clone()),
        )
        .await?;
        let names = views::status_names(
            pool,
            &loaded.scope,
            &[current_view.as_ref(), Some(&before), Some(&after)],
        )
        .await?;
        let inputs = run
            .context
            .get("inputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        variables = views::variables(&VariableInput {
            ticket: ticket.as_ref(),
            current: current_view.as_ref(),
            before: run
                .context
                .get("before")
                .filter(|v| v.is_object())
                .map(|_| &before),
            after: run
                .context
                .get("after")
                .filter(|v| v.is_object())
                .map(|_| &after),
            trigger_actor,
            today,
            inputs: &inputs,
            names: &names,
            search: found.as_ref().map(|(_, summary)| summary),
        });
        let compared: Vec<&eval::View> = sets
            .values()
            .flat_map(|set| &set.items)
            .chain(current_view.as_ref())
            .chain([&before, &after])
            .collect();
        let days =
            eval::days_of(pool, &loaded.time_zone, &conditions, &compared, &variables).await?;
        let env = Env {
            current: current_view.as_ref(),
            // A scheduled or manual run has no event: the ticket as it is now is judged, as the preview does.
            before: run.context["before"].is_object().then_some(&before),
            after: run.context["after"].is_object().then_some(&after),
            sets: &sets,
            variables: &variables,
            today,
            days: &days,
        };
        let (results, chosen) = match select_branches(def, &env) {
            Ok(done) => done,
            Err(error) => {
                let code = match error {
                    eval::EvalError::MissingVariable(name) => format!("missing_variable:{name}"),
                    eval::EvalError::Unsupported(what) => format!("unsupported_context:{what}"),
                };
                return finish(pool, run, "FAILED", Some(&code)).await;
            }
        };
        let read: Vec<Uuid> = run.ticket_id.iter().chain(&search_ids).copied().collect();
        let Some(mut tx) = hold_tickets(pool, &read).await? else {
            return finish(pool, run, "SKIPPED", Some("target_hidden")).await;
        };
        sqlx::query(
            "UPDATE penfii.automation_runs SET condition_result=$2, branch_index=$3 WHERE id=$1",
        )
        .bind(run.id)
        .bind(json!(results))
        .bind(chosen.first().map(|i| *i as i32))
        .execute(&mut *tx)
        .await?;
        // In the same transaction: a run has all the steps of its matched branches or none of them.
        let parent = ticket.as_ref().and_then(|t| t.parent_id);
        record_steps(&mut tx, run, def, &chosen, parent).await?;
        tx.commit().await?;
        if chosen.is_empty() {
            return finish(pool, run, "NO_MATCH", None).await;
        }
    } else {
        // A continued run reads the variables again from the ticket and the search as they are now.
        let loaded_ticket = match run.ticket_id {
            Some(id) => views::load_ticket(pool, loaded.approver, &loaded.scope, id).await?,
            None => None,
        };
        // Up to 0.7.2 the steps were written one at a time after the branches were chosen, so an interrupted run can
        // hold only the first of them. The missing ones are added; those there are left as they are.
        let results: Option<Value> =
            sqlx::query_scalar("SELECT condition_result FROM penfii.automation_runs WHERE id=$1")
                .bind(run.id)
                .fetch_one(pool)
                .await?;
        let parent = loaded_ticket.as_ref().and_then(|(t, _)| t.parent_id);
        let mut tx = pool.begin().await?;
        record_steps(
            &mut tx,
            run,
            def,
            &matched_branches(results.as_ref()),
            parent,
        )
        .await?;
        tx.commit().await?;
        let found = match &def.search {
            Some(search) => Some(
                views::run_search(
                    pool,
                    loaded.approver,
                    &loaded.scope,
                    search,
                    &loaded.time_zone,
                    today,
                )
                .await?,
            ),
            None => None,
        };
        search_ids = found
            .as_ref()
            .map(|(_, summary)| summary.ids.clone())
            .unwrap_or_default();
        let names = views::status_names(
            pool,
            &loaded.scope,
            &[
                loaded_ticket.as_ref().map(|(_, view)| view),
                Some(&before),
                Some(&after),
            ],
        )
        .await?;
        // A first attempt skips a run whose Ticket the approver may not read; a continued one goes on, without the
        // values the event recorded of that Ticket.
        let seen = run.ticket_id.is_none() || loaded_ticket.is_some();
        variables = views::variables(&VariableInput {
            ticket: loaded_ticket.as_ref().map(|(t, _)| t),
            current: loaded_ticket.as_ref().map(|(_, v)| v),
            before: run.context["before"]
                .is_object()
                .then_some(&before)
                .filter(|_| seen),
            after: run.context["after"]
                .is_object()
                .then_some(&after)
                .filter(|_| seen),
            trigger_actor,
            today,
            inputs: &run
                .context
                .get("inputs")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
            names: &names,
            search: found.as_ref().map(|(_, summary)| summary),
        });
    }

    let steps = sqlx::query(
        "SELECT step_no, action_kind, params, idempotency_key, state, result_refs, target_ticket_id FROM penfii.automation_run_steps WHERE run_id=$1 ORDER BY step_no",
    )
    .bind(run.id)
    .fetch_all(pool)
    .await?;
    let mut done = 0;
    let total = steps.len();
    for step in steps {
        let step_no: i32 = step.try_get("step_no")?;
        let state: String = step.try_get("state")?;
        let kind: String = step.try_get("action_kind")?;
        if state == "SUCCEEDED" {
            done += 1;
            // A resumed run still knows the tickets its earlier steps made.
            note_created(&mut variables, &kind, &step.try_get("result_refs")?);
            continue;
        }
        let idem: String = step.try_get("idempotency_key")?;
        let raw: Value = step.try_get("params")?;
        sqlx::query("UPDATE penfii.automation_run_steps SET state='RUNNING', attempts=attempts+1, started_at=now() WHERE run_id=$1 AND step_no=$2")
            .bind(run.id)
            .bind(step_no)
            .execute(pool)
            .await?;
        // A step whose write committed before its record was made is recorded from that write: nothing is rendered,
        // checked or written again.
        if let Some(refs) = super::actions::applied(
            pool,
            run.workspace_id,
            loaded.approver,
            step.try_get("target_ticket_id")?,
            &kind,
            &idem,
        )
        .await?
        {
            succeeded(pool, run.id, step_no, &refs).await?;
            done += 1;
            continue;
        }
        let outcome = match text::render_params(&kind, &raw, &variables) {
            Err(name) => Err(StepFailure {
                run_state: "FAILED",
                code: format!("missing_variable:{name}"),
                retry: false,
            }),
            Ok(params) => {
                // Text built from the search names tickets that are not in the step's ids: they are kept with it.
                let sources: &[Uuid] = if uses_search(&raw) { &search_ids } else { &[] };
                let target: Option<Uuid> = step.try_get("target_ticket_id")?;
                let read: Vec<Uuid> = run
                    .ticket_id
                    .iter()
                    .chain(sources)
                    .chain(&target)
                    .copied()
                    .collect();
                let Some(mut tx) = hold_tickets(pool, &read).await? else {
                    return finish(pool, run, "SKIPPED", Some("target_hidden")).await;
                };
                sqlx::query("UPDATE penfii.automation_run_steps SET params_resolved=$3, source_ticket_ids=$4 WHERE run_id=$1 AND step_no=$2")
                    .bind(run.id)
                    .bind(step_no)
                    .bind(&params)
                    .bind(sources)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                // A step on another ticket than the run's (the parent) must be readable and inside the scope.
                let outside = match target {
                    Some(id) if Some(id) != run.ticket_id => {
                        views::load_ticket(pool, loaded.approver, &loaded.scope, id)
                            .await?
                            .is_none()
                    }
                    _ => false,
                };
                // The tickets the text was built from, and who will read it (fix2 step 1).
                let mut text_sources = sources.to_vec();
                if let Some(run_ticket) = run.ticket_id
                    && super::audience::uses_run_ticket(&raw)
                {
                    text_sources.push(run_ticket);
                }
                // A copy is the text of the Ticket it copies (title, description), with or without a variable.
                if super::audience::copies_target_text(&kind)
                    && let Some(copied) = target
                {
                    text_sources.push(copied);
                }
                // `{{created.key}}` names the ticket an earlier step of this run made.
                if super::audience::uses_created(&raw)
                    && let Some(created) = variables
                        .get("created.id")
                        .and_then(Value::as_str)
                        .and_then(|id| Uuid::parse_str(id).ok())
                {
                    text_sources.push(created);
                }
                let ctx = StepContext {
                    pool,
                    workspace_id: run.workspace_id,
                    approver: loaded.approver,
                    ticket_id: target,
                    idem: &idem,
                    sources: &text_sources,
                    scope: &loaded.scope,
                    changes,
                };
                let audience = super::audience::of_step(pool, &kind, &params, target).await?;
                let heard = match &audience {
                    Some(audience) if !outside => {
                        super::audience::check(pool, &loaded.scope, audience, &text_sources).await
                    }
                    _ => Ok(()),
                };
                if outside {
                    Err(StepFailure {
                        run_state: "BLOCKED_PERMISSION",
                        code: "target_not_in_scope".into(),
                        retry: false,
                    })
                } else if let Err(failure) = heard {
                    Err(failure)
                } else {
                    super::audience::execute_guarded(&ctx, &kind, &params, audience, &text_sources)
                        .await
                }
            }
        };
        match outcome {
            Ok(refs) => {
                succeeded(pool, run.id, step_no, &refs).await?;
                note_created(&mut variables, &kind, &refs);
                done += 1;
            }
            Err(failure) if failure.retry && run.attempts < MAX_ATTEMPTS => {
                // The step stays RUNNING: its change may have committed before the answer was lost, and a run that is
                // ended while it waits must not say the step did not run. The next attempt asks `applied` first.
                sqlx::query(
                    "UPDATE penfii.automation_runs SET state='QUEUED', lease_token=NULL, lease_until=NULL,
                         available_at=now() + make_interval(secs => $2) WHERE id=$1",
                )
                .bind(run.id)
                .bind((30 * run.attempts) as f64)
                .execute(pool)
                .await?;
                return Ok(());
            }
            Err(failure) => {
                let step_state = if failure.run_state == "FAILED" {
                    "FAILED"
                } else {
                    "BLOCKED"
                };
                // Recorded together: a run continued from between them would go on past a skipped step.
                let mut tx = pool.begin().await?;
                sqlx::query("UPDATE penfii.automation_run_steps SET state=$3, error_code=$4, finished_at=now() WHERE run_id=$1 AND step_no=$2")
                    .bind(run.id)
                    .bind(step_no)
                    .bind(step_state)
                    .bind(&failure.code)
                    .execute(&mut *tx)
                    .await?;
                // Steps after the failed one do not run; steps before it stay done (nothing is rolled back).
                sqlx::query("UPDATE penfii.automation_run_steps SET state='SKIPPED' WHERE run_id=$1 AND step_no>$2 AND state='PENDING'")
                    .bind(run.id)
                    .bind(step_no)
                    .execute(&mut *tx)
                    .await?;
                let state = if failure.run_state == "FAILED" && done > 0 {
                    "PARTIAL"
                } else {
                    failure.run_state
                };
                finish_in(&mut tx, run, state, Some(&failure.code)).await?;
                tx.commit().await?;
                return Ok(());
            }
        }
    }
    debug_assert_eq!(done, total);
    finish(pool, run, "SUCCEEDED", None).await
}

/// Records the steps left RUNNING whose change had committed (see [`super::actions::applied`]). The others stay
/// RUNNING, also when the run then ends: their change may or may not have been applied, and the history says so.
async fn record_committed_steps(pool: &PgPool, run: &Claimed) -> Result<(), CoreError> {
    let steps = sqlx::query(
        // The command is the approver's of that attempt: any approval of the rule, the step's key being its own.
        "SELECT DISTINCT s.step_no, s.action_kind, s.idempotency_key, s.target_ticket_id, a.approver_user_id
         FROM penfii.automation_run_steps s
         JOIN penfii.automation_runs r ON r.id=s.run_id
         JOIN penfii.automation_approvals a ON a.rule_id=r.rule_id
         WHERE s.run_id=$1 AND s.state='RUNNING' ORDER BY s.step_no",
    )
    .bind(run.id)
    .fetch_all(pool)
    .await?;
    for step in steps {
        if let Some(refs) = super::actions::applied(
            pool,
            run.workspace_id,
            step.try_get("approver_user_id")?,
            step.try_get("target_ticket_id")?,
            &step.try_get::<String, _>("action_kind")?,
            &step.try_get::<String, _>("idempotency_key")?,
        )
        .await?
        {
            succeeded(pool, run.id, step.try_get("step_no")?, &refs).await?;
        }
    }
    Ok(())
}

async fn succeeded(pool: &PgPool, run: Uuid, step_no: i32, refs: &Value) -> Result<(), CoreError> {
    sqlx::query("UPDATE penfii.automation_run_steps SET state='SUCCEEDED', result_refs=$3, finished_at=now() WHERE run_id=$1 AND step_no=$2")
        .bind(run)
        .bind(step_no)
        .bind(refs)
        .execute(pool)
        .await?;
    Ok(())
}

/// Records the steps of the chosen branches, numbered in order. A step already recorded stays.
async fn record_steps(
    conn: &mut sqlx::PgConnection,
    run: &Claimed,
    def: &Definition,
    chosen: &[usize],
    parent: Option<Uuid>,
) -> Result<(), CoreError> {
    let mut actions = Vec::new();
    for &index in chosen {
        if let Some(branch) = def.branches.get(index) {
            actions.extend(branch.actions.iter().map(|action| (index, action)));
        }
    }
    for (step_no, (index, action)) in (1i32..).zip(actions) {
        sqlx::query(
            "INSERT INTO penfii.automation_run_steps(run_id,step_no,branch_index,action_kind,params,idempotency_key,target_ticket_id)
             VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (run_id,step_no) DO NOTHING",
        )
        .bind(run.id)
        .bind(step_no)
        .bind(index as i32)
        .bind(&action.kind)
        .bind(&action.params)
        .bind(format!("auto:{}:{step_no}", run.id))
        .bind(match action.target.as_deref() {
            // The parent of the run's ticket; none when it has no parent, and the step then fails.
            Some("parent") => parent,
            _ => run.ticket_id,
        })
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The branches a run's recorded result says were chosen (the `results` of [`select_branches`]).
fn matched_branches(results: Option<&Value>) -> Vec<usize> {
    results
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|r| r["matched"] == true)
        .filter_map(|r| r["branch"].as_u64())
        .map(|i| i as usize)
        .collect()
}

/// Which branches run for this environment, and the per-branch result for the history. Shared with the preview so
/// that what is previewed is what runs.
pub(crate) fn select_branches(
    def: &Definition,
    env: &Env,
) -> Result<(Vec<Value>, Vec<usize>), eval::EvalError> {
    let mut results = Vec::new();
    let mut chosen: Vec<usize> = Vec::new();
    for (index, branch) in def.branches.iter().enumerate() {
        let matched = if branch.is_else && branch.when.is_none() {
            // The fallback holds only when no earlier branch did.
            chosen.is_empty()
        } else {
            match &branch.when {
                None => true,
                Some(c) => eval::evaluate(c, env)?,
            }
        };
        results.push(json!({"branch": index, "matched": matched}));
        if matched {
            chosen.push(index);
            if def.branch_mode == BranchMode::IfElse {
                break;
            }
        }
    }
    Ok((results, chosen))
}

/// `{{created.key}}` and `{{created.id}}` name the ticket the latest create or copy step made, for the steps after it.
fn note_created(variables: &mut HashMap<String, Value>, kind: &str, refs: &Value) {
    if !matches!(kind, "create_ticket" | "create_subtask" | "copy_ticket") {
        return;
    }
    for (name, field) in [("created.id", "ticketId"), ("created.key", "key")] {
        if let Some(v) = refs.get(field) {
            variables.insert(name.into(), v.clone());
        }
    }
}

/// Whether a step's params fill in any `{{search.*}}` variable.
fn uses_search(params: &Value) -> bool {
    match params {
        Value::String(text) => definition::variables_in(text).iter().any(|r| {
            r.split('|')
                .next()
                .unwrap_or("")
                .trim()
                .starts_with("search.")
        }),
        Value::Array(items) => items.iter().any(uses_search),
        Value::Object(map) => map.values().any(uses_search),
        _ => false,
    }
}
