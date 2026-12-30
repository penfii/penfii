//! Schedule and due-date triggers. One pass looks at every active rule with such a trigger, finds the occurrences
//! that came due since the rule's `evaluated_until`, and queues idempotent runs (`dedupe_key` names the occurrence,
//! so a repeated pass or a second worker queues nothing twice). Times are read in the rule's IANA zone by
//! PostgreSQL, which also decides a DST gap (the nonexistent local time becomes the first valid instant after it)
//! and an overlap (the local time exists once as an occurrence key, so it fires once).

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::definition::{self, Condition, Definition, DueWhen, MissedPolicy, Recurrence, Trigger};
use super::eval::{self, Env};
use super::views;
use crate::error::CoreError;

/// A catch-up run is only made for an occurrence at most this old.
const CATCH_UP_HOURS: i64 = 24;
/// An occurrence this much older than now counts as missed (the worker was down), not as due.
const GRACE_MINUTES: i64 = 10;
pub const MAX_TARGETS: usize = 50;
/// How many candidates are read at once; a pass holds this many connections of the pool (10 by default) at most, one rule at a time.
const TARGET_READS_AT_ONCE: usize = 4;

struct RuleRow {
    id: Uuid,
    workspace_id: Uuid,
    version_id: Uuid,
    approval_id: Uuid,
    approver: Uuid,
    scope: definition::Scope,
    definition: Definition,
}

fn recurs_on(every: &Recurrence, day: NaiveDate) -> bool {
    use chrono::Datelike;
    match every {
        Recurrence::Daily => true,
        Recurrence::Weekly { days } => days.contains(&(day.weekday().number_from_monday() as u8)),
        Recurrence::Monthly { day: d } => day.day() == u32::from(*d),
        // Hourly rules are handled by hour slots, not by dates.
        Recurrence::Hourly { .. } => false,
    }
}

/// One pass. Returns how many runs were queued or recorded.
pub async fn run_due(pool: &PgPool, workspace: Option<Uuid>) -> Result<usize, CoreError> {
    let rows = sqlx::query(
        "SELECT r.id, r.workspace_id, r.active_version_id, r.approval_id, v.definition, a.approver_user_id, a.approved_scope
         FROM penfii.automation_rules r
         JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.state='ACTIVE' AND r.trigger_kind IN ('SCHEDULE','DUE_DATE') AND ($1::uuid IS NULL OR r.workspace_id=$1)
         ORDER BY r.id",
    )
    .bind(workspace)
    .fetch_all(pool)
    .await?;
    let mut queued = 0;
    for row in rows {
        let Ok(definition) = definition::parse(&row.try_get::<Value, _>("definition")?) else {
            continue;
        };
        let rule = RuleRow {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            version_id: row.try_get("active_version_id")?,
            approval_id: row.try_get("approval_id")?,
            approver: row.try_get("approver_user_id")?,
            scope: serde_json::from_value(row.try_get("approved_scope")?).unwrap_or_default(),
            definition,
        };
        queued += one_rule(pool, &rule).await?;
    }
    Ok(queued)
}

/// The occurrence instants of a rule's definition in `(from, to]`, oldest first, with their local date. It reads no clock:
/// `run_due` passes `evaluated_until` and `now()`, and a test passes any two instants (PFI-119 part B: Monday, the end of
/// a month and the DST changes with a controlled clock).
pub async fn occurrences(
    pool: &PgPool,
    definition: &Definition,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> Result<Vec<(NaiveDate, DateTime<Utc>)>, CoreError> {
    let zone = definition
        .settings
        .time_zone
        .clone()
        .unwrap_or_else(|| "UTC".into());
    let (time, every) = match &definition.trigger {
        Trigger::Schedule { time, every, .. } => (time.clone(), Some(every.clone())),
        Trigger::DueDate { time, .. } => (time.clone(), None),
        _ => return Ok(Vec::new()),
    };
    let (h, m) = definition::parse_time(&time).unwrap_or((9, 0));
    if let Some(Recurrence::Hourly { n }) = &every {
        // Hour slots from the minute of `time`, every n hours, counted from the epoch so they are stable.
        let step = i64::from((*n).max(1)) * 3600;
        let offset = i64::from(m) * 60;
        let mut t = ((from.timestamp() - offset) / step + 1) * step + offset;
        let mut out = Vec::new();
        while t <= to.timestamp() && out.len() < 200 {
            let at = DateTime::<Utc>::from_timestamp(t, 0).unwrap_or(to);
            out.push((at.date_naive(), at));
            t += step;
        }
        return Ok(out);
    }
    let first: NaiveDate =
        sqlx::query_scalar("SELECT ((($1::timestamptz) AT TIME ZONE $2)::date - 1)")
            .bind(from)
            .bind(&zone)
            .fetch_one(pool)
            .await?;
    let last: NaiveDate = sqlx::query_scalar("SELECT ((($1::timestamptz) AT TIME ZONE $2)::date)")
        .bind(to)
        .bind(&zone)
        .fetch_one(pool)
        .await?;
    let mut out = Vec::new();
    let mut day = first;
    while day <= last && out.len() < 400 {
        let on_day = match &every {
            Some(e) => recurs_on(e, day),
            None => true,
        };
        if on_day {
            let at: DateTime<Utc> =
                sqlx::query_scalar("SELECT (($1::date + make_time($2,$3,0)) AT TIME ZONE $4)")
                    .bind(day)
                    .bind(h as i32)
                    .bind(m as i32)
                    .bind(&zone)
                    .fetch_one(pool)
                    .await?;
            if at > from && at <= to {
                out.push((day, at));
            }
        }
        day = day.succ_opt().unwrap_or(last.succ_opt().unwrap_or(last));
        if day > last {
            break;
        }
    }
    out.sort_by_key(|(_, at)| *at);
    Ok(out)
}

async fn one_rule(pool: &PgPool, rule: &RuleRow) -> Result<usize, CoreError> {
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()").fetch_one(pool).await?;
    // A rule starts looking from the moment it is first seen: activation does not backfill.
    let from: Option<DateTime<Utc>> = sqlx::query_scalar(
        "SELECT evaluated_until FROM penfii.automation_schedules WHERE rule_id=$1 AND version_id=$2",
    )
    .bind(rule.id)
    .bind(rule.version_id)
    .fetch_optional(pool)
    .await?;
    let Some(from) = from else {
        sqlx::query(
            "INSERT INTO penfii.automation_schedules(rule_id,version_id,evaluated_until) VALUES($1,$2,$3)
             ON CONFLICT (rule_id) DO UPDATE SET version_id=$2, evaluated_until=$3, updated_at=now()",
        )
        .bind(rule.id)
        .bind(rule.version_id)
        .bind(now)
        .execute(pool)
        .await?;
        return Ok(0);
    };
    // The Projects a rule is about: while all of them are archived or in the trash nothing is queued, and what was due in
    // the meantime is not made up for afterwards.
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.projects WHERE id = ANY($1) AND archived_at IS NULL AND trashed_at IS NULL",
    )
    .bind(&rule.scope.project_ids)
    .fetch_one(pool)
    .await?;
    if !rule.scope.project_ids.is_empty() && live == 0 {
        sqlx::query("UPDATE penfii.automation_schedules SET evaluated_until=$2, updated_at=now() WHERE rule_id=$1")
            .bind(rule.id)
            .bind(now)
            .execute(pool)
            .await?;
        return Ok(0);
    }
    let due = occurrences(pool, &rule.definition, from, now).await?;
    let mut queued = 0;
    let missed_policy = match &rule.definition.trigger {
        Trigger::Schedule { missed, .. } | Trigger::DueDate { missed, .. } => *missed,
        _ => MissedPolicy::RunOnce,
    };
    let count = due.len();
    for (index, (day, at)) in due.iter().enumerate() {
        let latest = index + 1 == count;
        let age = now - *at;
        let late = age > chrono::Duration::minutes(GRACE_MINUTES);
        let too_old = late
            && (missed_policy == MissedPolicy::Skip
                || age > chrono::Duration::hours(CATCH_UP_HOURS));
        let skip = (!latest || too_old).then_some("missed");
        queued += queue_occurrence(pool, rule, *day, *at, skip).await?;
    }
    sqlx::query("UPDATE penfii.automation_schedules SET evaluated_until=$2, updated_at=now() WHERE rule_id=$1")
        .bind(rule.id)
        .bind(now)
        .execute(pool)
        .await?;
    Ok(queued)
}

/// Tickets in the approved scope the rule may target on `day`, readable by the approver and matching the filter.
async fn targets(
    pool: &PgPool,
    rule: &RuleRow,
    day: NaiveDate,
    due_dates: Option<&DueWhen>,
    filter: Option<&definition::Condition>,
) -> Result<Vec<(Uuid, Option<NaiveDate>)>, CoreError> {
    let candidates: Vec<(Uuid, Option<NaiveDate>)> = match due_dates {
        None => sqlx::query_as(
            "SELECT id, due_on FROM penfii.tickets WHERE project_id = ANY($1) AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL
               AND project_id NOT IN (SELECT id FROM penfii.projects WHERE archived_at IS NOT NULL OR trashed_at IS NOT NULL)
             ORDER BY created_at, id LIMIT 500",
        )
        .bind(&rule.scope.project_ids)
        .fetch_all(pool)
        .await?,
        Some(when) => {
            let (lo, hi) = match when {
                DueWhen::Before { days } => (day + chrono::Days::new(u64::from(*days)), day + chrono::Days::new(u64::from(*days))),
                DueWhen::Today => (day, day),
                DueWhen::Overdue { days } => (day - chrono::Days::new(u64::from(*days)), day - chrono::Days::new(1)),
            };
            sqlx::query_as(
                "SELECT t.id, t.due_on FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id
                 WHERE t.project_id = ANY($1) AND t.due_on BETWEEN $2 AND $3 AND s.category NOT IN ('DONE','CANCELED')
                   AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
                   AND t.project_id NOT IN (SELECT id FROM penfii.projects WHERE archived_at IS NOT NULL OR trashed_at IS NOT NULL)
                 ORDER BY t.due_on, t.id LIMIT 500",
            )
            .bind(&rule.scope.project_ids)
            .bind(lo)
            .bind(hi)
            .fetch_all(pool)
            .await?
        }
    };
    // Each candidate is read as the approver (a Ticket read is about a dozen statements), so the candidates are read a few
    // at a time, in groups: every read of a group is awaited to its end, then the group's results are taken in candidate
    // order, so which Tickets are chosen, the cap and the first error are what a one-by-one read gives (PFI-136).
    // A read is never dropped half-way: a read that is cancelled between sending `BEGIN` and getting its answer leaves its
    // connection inside an open transaction, and the writes that the next user of that connection makes (the runs queued
    // for these Tickets, the day looked at) then wait there, unseen by anyone else, until the connection is closed.
    let read = |(id, due): (Uuid, Option<NaiveDate>)| async move {
        // Not readable by the approver, or outside the scope: not a target.
        let Some((_, view)) = views::load_ticket(pool, rule.approver, &rule.scope, id).await?
        else {
            return Ok::<_, CoreError>(None);
        };
        Ok(Some((id, due, view)))
    };
    let zone = rule
        .definition
        .settings
        .time_zone
        .as_deref()
        .unwrap_or("UTC");
    let filters: Vec<&Condition> = filter.into_iter().collect();
    let (sets, vars) = (Default::default(), Default::default());
    // The days of the whole page are asked for at once, not group by group.
    let mut days: eval::Days = if filter.is_some_and(eval::compares_timestamps) {
        let ids: Vec<Uuid> = candidates.iter().map(|(id, _)| *id).collect();
        sqlx::query_as(
            "SELECT u.at, (u.at AT TIME ZONE $2)::date
             FROM penfii.tickets t LEFT JOIN penfii.ticket_schedules s ON s.ticket_id=t.id,
                  unnest(ARRAY[t.created_at, t.updated_at, s.planned_start_at]) AS u(at)
             WHERE t.id = ANY($1) AND u.at IS NOT NULL",
        )
        .bind(&ids)
        .bind(zone)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect()
    } else {
        eval::Days::new()
    };
    let mut out = Vec::new();
    for group in candidates.chunks(TARGET_READS_AT_ONCE) {
        let read = futures_util::future::join_all(group.iter().copied().map(read)).await;
        let views: Vec<&eval::View> = read
            .iter()
            .filter_map(|found| found.as_ref().ok()?.as_ref().map(|(_, _, view)| view))
            .collect();
        // Asks only for a ticket that changed since the page was read.
        eval::add_days(pool, zone, &filters, &views, &vars, &mut days).await?;
        for found in read {
            let Some((id, due, view)) = found? else {
                continue;
            };
            if let Some(filter) = filter {
                let env = Env {
                    current: Some(&view),
                    before: None,
                    after: None,
                    sets: &sets,
                    variables: &vars,
                    today: day,
                    days: &days,
                };
                if !eval::evaluate(filter, &env).unwrap_or(false) {
                    continue;
                }
            }
            out.push((id, due));
            if out.len() >= MAX_TARGETS {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

async fn queue_occurrence(
    pool: &PgPool,
    rule: &RuleRow,
    day: NaiveDate,
    at: DateTime<Utc>,
    skip: Option<&str>,
) -> Result<usize, CoreError> {
    let (kind, filter, due_when) = match &rule.definition.trigger {
        Trigger::Schedule { target_filter, .. } => ("SCHEDULE", target_filter.as_ref(), None),
        Trigger::DueDate {
            target_filter,
            when,
            ..
        } => ("DUE_DATE", target_filter.as_ref(), Some(when)),
        _ => return Ok(0),
    };
    // A schedule without a target filter runs once for the occurrence, without a ticket.
    let tickets: Vec<(Option<Uuid>, Option<NaiveDate>)> = if kind == "SCHEDULE" && filter.is_none()
    {
        vec![(None, None)]
    } else {
        targets(pool, rule, day, due_when, filter)
            .await?
            .into_iter()
            .map(|(t, d)| (Some(t), d))
            .collect()
    };
    let project = (rule.scope.project_ids.len() == 1).then(|| rule.scope.project_ids[0]);
    let mut queued = 0;
    for (ticket, due_on) in tickets {
        let key = match (kind, ticket) {
            ("DUE_DATE", Some(t)) => {
                // Once per ticket, due date and kind; an overdue reminder repeats by day.
                let when = match due_when {
                    Some(DueWhen::Overdue { .. }) => format!("overdue:{day}"),
                    Some(DueWhen::Before { days }) => format!("before{days}"),
                    _ => "today".to_string(),
                };
                format!(
                    "due:{t}:{}:{when}",
                    due_on.map(|d| d.to_string()).unwrap_or_default()
                )
            }
            (_, Some(t)) => format!("sched:{}:{t}", at.timestamp()),
            _ => format!("sched:{}", at.timestamp()),
        };
        let done = sqlx::query(
            "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,approval_id,trigger_kind,dedupe_key,target_ticket_id,target_project_id,
                 ordering_key,state,state_reason,context,finished_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, CASE WHEN $11='QUEUED' THEN NULL ELSE now() END)
             ON CONFLICT (rule_id, dedupe_key) DO NOTHING",
        )
        .bind(Uuid::new_v4())
        .bind(rule.workspace_id)
        .bind(rule.id)
        .bind(rule.version_id)
        .bind(rule.approval_id)
        .bind(kind)
        .bind(key)
        .bind(ticket)
        .bind(project)
        .bind(ticket.map(|t| format!("{}:{t}", rule.id)))
        .bind(if skip.is_some() { "SKIPPED" } else { "QUEUED" })
        .bind(skip)
        .bind(json!({"occurrence": at, "localDate": day}))
        .execute(pool)
        .await?;
        queued += done.rows_affected() as usize;
    }
    Ok(queued)
}

/// A person queued a run and waits for it. The signal is kept when the worker is busy, so the pass after this one takes it.
static ASKED_FOR: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// To be called after the commit that queued a run somebody waits for (a manual run, a retry).
pub(super) fn run_soon() {
    ASKED_FOR.notify_one();
}

/// What the worker waits for between two passes with nothing to do: the next round, a run somebody asked for, or the stop.
pub async fn next_round() {
    tokio::select! {
        () = crate::lifecycle::pause(std::time::Duration::from_secs(10)) => {}
        () = ASKED_FOR.notified() => {}
    }
}

/// `changes`: the broadcast the runs' writes are announced on (see `runner::run_pending`).
pub fn spawn(
    pool: PgPool,
    changes: Option<tokio::sync::broadcast::Sender<crate::ChangeNotice>>,
) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("automation scheduler", async move {
        let mut last_sweep = std::time::Instant::now() - std::time::Duration::from_secs(3600);
        while !crate::lifecycle::stopping() {
            if last_sweep.elapsed() >= std::time::Duration::from_secs(60) {
                last_sweep = std::time::Instant::now();
                if let Err(error) = crate::lifecycle::guarded(
                    "automation approval sweep",
                    super::rules::sweep_all(&pool),
                )
                .await
                {
                    tracing::warn!(?error, "automation approval sweep failed");
                }
            }
            let pass = async {
                run_due(&pool, None).await?;
                super::runner::run_pending(&pool, None, changes.as_ref()).await
            };
            match crate::lifecycle::guarded("automation scheduler", pass).await {
                Ok(0) | Err(_) => next_round().await,
                Ok(_) => {}
            }
        }
    })
}
