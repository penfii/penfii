//! What a permanent deletion does to the copies of what it deletes.
//!
//! The rows of a Ticket, Doc, channel or Project are deleted or emptied by their own purge. Text made from them also
//! lives elsewhere: in events and what was decided from them for the Inbox, in Automation runs, in unsent drafts, in
//! dependency waiver reasons and in the stored answers of commands. [`erase_copies`] removes those, inside the
//! transaction of the deletion; every permanent deletion calls it. [`operator`] uses the same function for what an
//! operator asks for afterwards.
//!
//! File names go with the file (`files::retire`). The audit log is append-only and keeps only what identifies a deleted
//! thing: ids, a Ticket's key, and the name of a Project or of a public channel.

pub mod operator;

use std::collections::BTreeMap;

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CoreError;

/// How many rows were changed, by the kind of copy. A kind with nothing to change is absent, so running the same
/// erasure again gives an empty map.
pub type Counts = BTreeMap<&'static str, u64>;

/// What applying an earlier erasure again found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reapplied {
    Erased,
    AlreadyErased,
    /// Not in this database: made after the backup, or gone with its Project.
    NotFound,
    /// Cannot be erased without widening who sees something else.
    Held,
}

/// The `target_kind`s of events about things that can be deleted for good. Named, so that the lookups use the index
/// on (`target_kind`, `target_id`).
const EVENT_KINDS: [&str; 11] = [
    "TICKET",
    "DOC",
    "MESSAGE",
    "CHANNEL",
    "PROJECT",
    "SPRINT",
    "MILESTONE",
    "AUTOMATION_RULE",
    "TICKET_TEMPLATE",
    "LABEL_GROUP",
    "VIEW",
];

/// The keys of a notification's decision that hold text of the thing it was about.
const DECISION_TEXT: [&str; 4] = ["text", "name", "ruleName", "targetName"];

pub(crate) fn add(counts: &mut Counts, kind: &'static str, rows: u64) {
    if rows > 0 {
        *counts.entry(kind).or_default() += rows;
    }
}

/// Removes every derived copy of what is being deleted for good in this Workspace. `tickets` are the Tickets; `others`
/// every other id that goes: pages, comments, channels, messages, a Project and what belongs to it. Stored command
/// answers that name one of them become markers, so a retry of that command is "not found" and never runs again.
pub(crate) async fn erase_copies(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    tickets: &[Uuid],
    others: &[Uuid],
) -> Result<Counts, CoreError> {
    let mut counts = Counts::new();
    let all: Vec<Uuid> = tickets.iter().chain(others).copied().collect();
    if all.is_empty() {
        return Ok(counts);
    }
    // The Tickets first: a run that is recording or sending something read from them holds them shared, so it has
    // committed before anything is looked for, or it finds them erased.
    sqlx::query(
        "SELECT count(*) FROM (SELECT 1 FROM penfii.tickets WHERE id = ANY($1) ORDER BY id FOR UPDATE) AS held",
    )
    .bind(tickets)
    .execute(&mut *conn)
    .await?;
    let sent = sent_events(conn, workspace_id, tickets, &all).await?;
    // Then the events, so that a consumer that is making Inbox entries or runs from them commits before they are looked
    // for, and one that comes later reads them emptied (`events::run_pg_consumer` holds them shared).
    sqlx::query(
        "SELECT count(*) FROM (SELECT 1 FROM penfii.domain_events
                               WHERE (target_kind = ANY($1) AND target_id = ANY($2)) OR event_id = ANY($3)
                               ORDER BY event_id FOR UPDATE) AS held",
    )
    .bind(EVENT_KINDS.to_vec())
    .bind(&all)
    .bind(&sent)
    .execute(&mut *conn)
    .await?;
    // Runs are found through the events too, so before anything is emptied.
    erase_automation(conn, tickets, &all, &mut counts).await?;
    erase_events(conn, &all, &mut counts).await?;
    erase_sent(conn, &sent, &mut counts).await?;
    let drafts = "SELECT id FROM penfii.drafts WHERE context_id = ANY($1)";
    let removed = sqlx::query(&format!(
        "DELETE FROM penfii.draft_conflicts WHERE draft_id IN ({drafts})"
    ))
    .bind(&all)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(&mut counts, "draftConflicts", removed);
    let removed = sqlx::query("DELETE FROM penfii.drafts WHERE context_id = ANY($1)")
        .bind(&all)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    add(&mut counts, "drafts", removed);
    erase_waivers(conn, tickets, &mut counts).await?;

    let ids: Vec<String> = all.iter().map(Uuid::to_string).collect();
    let receipts = sqlx::query(
        // The ids are joined (hashed), not compared with `= ANY`: in a prepared statement that is a linear search for
        // every field of every answer (65 s instead of 0.2 s for 100,000 ids and 20,000 answers).
        "UPDATE penfii.commands c
         SET result_refs = jsonb_build_object('erased', true, 'status', c.result_refs -> 'status', 'body', NULL)
         WHERE c.id IN (
             SELECT named.id FROM penfii.commands named
             CROSS JOIN LATERAL jsonb_path_query(named.result_refs -> 'body', 'strict $.**') AS o
             CROSS JOIN LATERAL (VALUES (o ->> 'id'), (o ->> 'ticketId'), (o ->> 'pageId'), (o ->> 'docId'),
                                        (o ->> 'conversationId')) AS field(value)
             WHERE named.workspace_id = $1 AND named.completed_at IS NOT NULL
               AND named.result_refs -> 'erased' IS NULL AND jsonb_typeof(o) = 'object'
               AND field.value IN (SELECT unnest($2::text[])))",
    )
    .bind(workspace_id)
    .bind(&ids)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(&mut counts, "commandReceipts", receipts);
    Ok(counts)
}

/// The Inbox entries made from the events about these ids, the text their recipients' decisions carry, and the facts
/// of the events. The events stay as the record that something happened.
pub(crate) async fn erase_events(
    conn: &mut PgConnection,
    targets: &[Uuid],
    counts: &mut Counts,
) -> Result<(), CoreError> {
    let kinds: Vec<&str> = EVENT_KINDS.to_vec();
    let text: Vec<&str> = DECISION_TEXT.to_vec();
    let events = "SELECT event_id FROM penfii.domain_events WHERE target_kind = ANY($1) AND target_id = ANY($2)";
    for chunk in targets.chunks(5000) {
        let inbox = sqlx::query(&format!(
            "DELETE FROM penfii.inbox_items WHERE event_id IN ({events})"
        ))
        .bind(&kinds)
        .bind(chunk)
        .execute(&mut *conn)
        .await?
        .rows_affected();
        add(counts, "inboxItems", inbox);
        let decisions = sqlx::query(&format!(
            "UPDATE penfii.event_recipients SET decision = decision - $3::text[]
             WHERE event_id IN ({events}) AND decision ?| $3::text[]"
        ))
        .bind(&kinds)
        .bind(chunk)
        .bind(&text)
        .execute(&mut *conn)
        .await?
        .rows_affected();
        add(counts, "notifications", decisions);
        let facts = sqlx::query(
            "UPDATE penfii.domain_events SET facts = '{}'::jsonb
             WHERE target_kind = ANY($1) AND target_id = ANY($2) AND facts <> '{}'::jsonb",
        )
        .bind(&kinds)
        .bind(chunk)
        .execute(&mut *conn)
        .await?
        .rows_affected();
        add(counts, "eventFacts", facts);
    }
    Ok(())
}

/// The search of [`sent_events`]. Its `event_kind` condition is that of `domain_events_automation_notice_idx`
/// (migration 0012): without it every permanent deletion reads the whole event history. `OFFSET 0` keeps the old
/// notices' lookup one step at a time, by its key, instead of a set built from every step.
pub const SENT_EVENTS_SQL: &str = "SELECT e.event_id FROM penfii.domain_events e
         WHERE e.workspace_id = $1
           AND e.event_kind IN ('automation.notice', 'automation.rule_suspended') AND (
             (e.event_kind = 'automation.notice' AND e.facts ? 'text' AND (
                 EXISTS (SELECT 1 FROM jsonb_array_elements_text(e.facts -> 'sources') AS source
                         WHERE source.value IN (SELECT unnest($2::text[])))
                 OR (NOT e.facts ? 'sources' AND EXISTS (
                     SELECT 1 FROM penfii.automation_run_steps step
                     JOIN penfii.automation_runs run ON run.id = step.run_id
                     WHERE step.idempotency_key = e.facts ->> 'key'
                       AND (step.target_ticket_id = ANY($3) OR run.target_ticket_id = ANY($3)
                            OR step.source_ticket_ids && $3)
                     OFFSET 0))))
             OR (e.event_kind = 'automation.rule_suspended' AND e.facts ->> 'targetChannelName' IS NOT NULL
                 AND e.facts ->> 'targetChannelId' IN (SELECT unnest($4::text[]))))";

/// Notifications that are about something that stays and carry text of something that goes: what a run sent with
/// text of a Ticket (`sources`; for one sent before 0.8.0 the run step it came from, while the run is kept), and the
/// name of a channel in the notice that a rule stopped.
async fn sent_events(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    tickets: &[Uuid],
    all: &[Uuid],
) -> Result<Vec<Uuid>, CoreError> {
    let text = |ids: &[Uuid]| ids.iter().map(Uuid::to_string).collect::<Vec<_>>();
    Ok(sqlx::query_scalar(SENT_EVENTS_SQL)
        .bind(workspace_id)
        .bind(text(tickets))
        .bind(tickets)
        .bind(text(all))
        .fetch_all(conn)
        .await?)
}

/// Only the sent copies of these, for what was erased before: the rest is found by the other classes of
/// `scrub-erased`.
pub(super) async fn erase_sent_copies(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    tickets: &[Uuid],
    channels: &[Uuid],
) -> Result<Counts, CoreError> {
    let mut counts = Counts::new();
    let sent = sent_events(conn, workspace_id, tickets, channels).await?;
    erase_sent(conn, &sent, &mut counts).await?;
    Ok(counts)
}

/// Removes the text and the name from those notifications. They stay, and say that something was sent or stopped.
async fn erase_sent(
    conn: &mut PgConnection,
    events: &[Uuid],
    counts: &mut Counts,
) -> Result<(), CoreError> {
    if events.is_empty() {
        return Ok(());
    }
    let decisions = sqlx::query(
        "UPDATE penfii.event_recipients SET decision = decision - ARRAY['text', 'targetName']
         WHERE event_id = ANY($1) AND decision ?| ARRAY['text', 'targetName']",
    )
    .bind(events)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(counts, "notifications", decisions);
    let facts = sqlx::query(
        "UPDATE penfii.domain_events SET facts = facts - ARRAY['text', 'targetChannelName']
         WHERE event_id = ANY($1) AND facts ?| ARRAY['text', 'targetChannelName']",
    )
    .bind(events)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(counts, "eventFacts", facts);
    Ok(())
}

/// The runs [`erase_automation`] empties: each of the three searches has an index (migration 0012).
pub const AUTOMATION_RUNS_SQL: &str = "SELECT id FROM penfii.automation_runs WHERE target_ticket_id = ANY($1)
         UNION SELECT id FROM penfii.automation_runs WHERE event_id IN
             (SELECT event_id FROM penfii.domain_events WHERE target_kind = ANY($3) AND target_id = ANY($2))
         UNION SELECT run_id FROM penfii.automation_run_steps
             WHERE target_ticket_id = ANY($1) OR source_ticket_ids && $1";

/// What Automation runs about these Tickets, or started by these events, recorded of them: the values read, the
/// condition's result and the resolved parameters. States and times stay.
async fn erase_automation(
    conn: &mut PgConnection,
    tickets: &[Uuid],
    all: &[Uuid],
    counts: &mut Counts,
) -> Result<(), CoreError> {
    let runs: Vec<Uuid> = sqlx::query_scalar(AUTOMATION_RUNS_SQL)
        .bind(tickets)
        .bind(all)
        .bind(EVENT_KINDS.to_vec())
        .fetch_all(&mut *conn)
        .await?;
    if runs.is_empty() {
        return Ok(());
    }
    let changed = sqlx::query(
        "UPDATE penfii.automation_runs SET context = '{}'::jsonb, condition_result = NULL
         WHERE id = ANY($1) AND (context <> '{}'::jsonb OR condition_result IS NOT NULL)",
    )
    .bind(&runs)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(counts, "automationRuns", changed);
    let changed = sqlx::query(
        "UPDATE penfii.automation_run_steps SET params_resolved = NULL, error_detail = NULL
         WHERE run_id = ANY($1) AND (params_resolved IS NOT NULL OR error_detail IS NOT NULL)",
    )
    .bind(&runs)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    add(counts, "automationSteps", changed);
    Ok(())
}

/// The reasons typed when a dependency of one of these Tickets was waived or restored. Dependencies are guarded by
/// their Project, so each Project is named to the guard in turn: a deletion also reaches archived Projects.
async fn erase_waivers(
    conn: &mut PgConnection,
    tickets: &[Uuid],
    counts: &mut Counts,
) -> Result<(), CoreError> {
    if tickets.is_empty() {
        return Ok(());
    }
    let projects: Vec<Uuid> = sqlx::query_scalar(
        "SELECT project_id FROM penfii.ticket_dependencies
         WHERE (predecessor_id = ANY($1) OR successor_id = ANY($1)) AND waive_reason IS NOT NULL
         UNION SELECT project_id FROM penfii.dependency_waiver_history
         WHERE (predecessor_id = ANY($1) OR successor_id = ANY($1)) AND reason <> ''",
    )
    .bind(tickets)
    .fetch_all(&mut *conn)
    .await?;
    // The caller may have named its own Project to the guard and still writes to it afterwards.
    let before: String =
        sqlx::query_scalar("SELECT coalesce(current_setting('penfii.purging_project', true), '')")
            .fetch_one(&mut *conn)
            .await?;
    for project in projects {
        allow_closed_project(conn, project).await?;
        for sql in [
            "UPDATE penfii.ticket_dependencies SET waive_reason = NULL
             WHERE project_id = $2 AND (predecessor_id = ANY($1) OR successor_id = ANY($1))
               AND waive_reason IS NOT NULL",
            "UPDATE penfii.dependency_waiver_history SET reason = ''
             WHERE project_id = $2 AND (predecessor_id = ANY($1) OR successor_id = ANY($1)) AND reason <> ''",
        ] {
            let changed = sqlx::query(sql)
                .bind(tickets)
                .bind(project)
                .execute(&mut *conn)
                .await?
                .rows_affected();
            add(counts, "waiverReasons", changed);
        }
    }
    sqlx::query("SELECT set_config('penfii.purging_project', $1, true)")
        .bind(before)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Lets this transaction write the rows of one Project although it is archived or in the trash, as a deletion does.
pub(crate) async fn allow_closed_project(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<(), CoreError> {
    sqlx::query("SELECT set_config('penfii.purging_project', $1, true)")
        .bind(project_id.to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}
