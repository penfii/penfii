//! Ticket snapshots, and the change records and notices a Ticket write leaves behind.

use penfii_contracts::Ticket;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use std::collections::HashMap;
use uuid::Uuid;

use super::activity::is_link_activity;
use crate::error::CoreError;

/// Snapshot of the fields Revision, History and restore use. It keeps the display values
/// (status, type, assignee, labels, parent key) that were true when the revision was written.
pub(super) async fn snapshot_value(
    conn: &mut PgConnection,
    ticket: &Ticket,
) -> Result<Value, CoreError> {
    let status = sqlx::query("SELECT name,category FROM penfii.workflow_statuses WHERE id=$1")
        .bind(ticket.status_id)
        .fetch_optional(&mut *conn)
        .await?;
    let (status_name, status_category): (Option<String>, Option<String>) = match status {
        Some(row) => (Some(row.try_get("name")?), Some(row.try_get("category")?)),
        None => (None, None),
    };
    Ok(json!({
        "key": ticket.key,
        "title": ticket.title,
        "description": ticket.description_md,
        "hierarchyKind": ticket.hierarchy_kind,
        "projectId": ticket.project_id,
        "channelId": ticket.channel_id,
        "parentId": ticket.parent_id,
        "parentKey": ticket.parent.as_ref().map(|p| p.key.clone()),
        "statusId": ticket.status_id,
        "statusName": status_name,
        "statusCategory": status_category,
        "assigneeId": ticket.assignee_id,
        "assigneeName": ticket.assignee_name,
        "requesterId": ticket.requester_id,
        "requesterName": ticket.requester_name,
        "priority": ticket.priority,
        "dueOn": ticket.due_on,
        "typeId": ticket.ticket_type.as_ref().map(|t| t.id),
        "typeName": ticket.ticket_type.as_ref().map(|t| t.name.clone()),
        "labels": ticket.labels,
        "estimateValue": ticket.estimate.as_ref().map(|e| e.value.clone()),
        "estimateUnit": ticket.estimate.as_ref().map(|e| e.unit.clone()),
        "schedule": ticket.schedule.as_ref().map(|s| json!({
            "plannedStartAt": s.planned_start_at,
            "durationMinutes": s.duration_minutes,
            "isScheduleMilestone": s.is_schedule_milestone,
        })),
        "revisionNo": ticket.revision_no,
    }))
}

pub(super) async fn save_snapshot(
    conn: &mut PgConnection,
    ticket: &Ticket,
    actor_id: Uuid,
    command_id: Uuid,
    restore: Option<(i64, Value)>,
) -> Result<(), CoreError> {
    let snapshot = snapshot_value(conn, ticket).await?;
    let (kind, recorded, initiated_by) = crate::origin::recorded_actor(actor_id);
    let (restore_source, restore_metadata) = match restore {
        Some((source, metadata)) => (Some(source), Some(metadata)),
        None => (None, None),
    };
    sqlx::query(
        "INSERT INTO penfii.ticket_revisions(ticket_id,revision_no,actor_kind,actor_user_id,initiated_by_user_id,command_id,snapshot_schema_version,snapshot,security_context,restore_source_revision_no,restore_metadata,via)
         VALUES($1,$2,$10,$3,$11,$4,2,$5,jsonb_build_object('projectId',$6::text,'channelId',$7::text),$8,$9,$12)",
    ).bind(ticket.id).bind(ticket.revision_no).bind(recorded).bind(crate::origin::command_id(command_id)).bind(snapshot)
     .bind(ticket.project_id).bind(ticket.channel_id).bind(restore_source).bind(restore_metadata).bind(kind).bind(initiated_by).bind(crate::origin::via()).execute(&mut *conn).await?;
    Ok(())
}

pub(super) async fn status_names(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<HashMap<Uuid, String>, CoreError> {
    let rows = sqlx::query("SELECT id,name FROM penfii.workflow_statuses WHERE project_id=$1")
        .bind(project_id)
        .fetch_all(&mut *conn)
        .await?;
    rows.into_iter()
        .map(|row| Ok((row.try_get("id")?, row.try_get("name")?)))
        .collect()
}

/// Appends one entry to the Project change feed. The Project row lock serializes writers, so
/// sequence numbers never repeat. It is `FOR NO KEY UPDATE`: the writer has usually inserted rows that refer to the
/// Project already (a key-share lock from their foreign key), and `FOR UPDATE` would wait for the same key-share lock
/// of another writer while that writer waits for ours, a deadlock (PFI-070 #7). Writers still exclude each other.
/// The next number is above the Project's floor as well, so one whose row was deleted is not given again (PFI-294).
pub(crate) async fn project_change(
    conn: &mut PgConnection,
    project_id: Uuid,
    ticket_id: Uuid,
    revision_no: i64,
    kind: &str,
) -> Result<i64, CoreError> {
    sqlx::query("SELECT id FROM penfii.projects WHERE id=$1 FOR NO KEY UPDATE")
        .bind(project_id)
        .fetch_one(&mut *conn)
        .await?;
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
         SELECT p.id, greatest(p.change_floor, (SELECT max(change_seq) FROM penfii.project_ticket_changes WHERE project_id=p.id))+1, $2, $3, $4
         FROM penfii.projects p WHERE p.id=$1
         RETURNING change_seq",
    ).bind(project_id).bind(ticket_id).bind(revision_no).bind(kind).fetch_one(&mut *conn).await?;
    Ok(seq)
}

/// The fields a View or Search can filter on, taken from a revision snapshot, plus the planning
/// values (estimate, schedule) that events carry.
fn filterable(snapshot: &Value) -> Value {
    let labels: Vec<Value> = snapshot
        .get("labels")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|i| i.get("id").cloned()).collect())
        .unwrap_or_default();
    json!({
        "projectId": snapshot.get("projectId"),
        "channelId": snapshot.get("channelId"),
        "statusId": snapshot.get("statusId"),
        "statusCategory": snapshot.get("statusCategory"),
        "typeId": snapshot.get("typeId"),
        "priority": snapshot.get("priority"),
        "assigneeId": snapshot.get("assigneeId"),
        "requesterId": snapshot.get("requesterId"),
        "labelIds": labels,
        "dueOn": snapshot.get("dueOn"),
        "parentId": snapshot.get("parentId"),
        "title": snapshot.get("title"),
        "estimateValue": snapshot.get("estimateValue"),
        "estimateUnit": snapshot.get("estimateUnit"),
        "schedule": snapshot.get("schedule"),
    })
}

/// The number of the history row that holds revision `revision_no` of a Ticket. It is the same number, except for the
/// current revision after a backup was restored: `after_restore` moved it on without a new row, so until the next edit the
/// row is the greatest one below. Numbers in the history can have gaps for the same reason.
pub(super) async fn history_row(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    revision_no: i64,
) -> Result<Option<i64>, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT max(r.revision_no) FROM penfii.ticket_revisions r JOIN penfii.tickets t ON t.id=r.ticket_id
         WHERE r.ticket_id=$1 AND (r.revision_no=$2 OR (r.revision_no<$2 AND t.revision_no=$2))",
    )
    .bind(ticket_id)
    .bind(revision_no)
    .fetch_one(conn)
    .await?)
}

/// Adds `before` and `after` of every filterable field to an event's facts. `after` is the
/// Ticket now; `before` is the previous revision when this event produced a new revision, and
/// the same as `after` for events that only link or plan (they change no field).
async fn with_before_after(
    conn: &mut PgConnection,
    ticket: &Ticket,
    kind: &str,
    facts: Value,
) -> Result<Value, CoreError> {
    let after = filterable(&snapshot_value(conn, ticket).await?);
    let before = if ticket.revision_no > 1 && !is_link_activity(kind) {
        let previous: Option<Value> = sqlx::query_scalar(
            "SELECT snapshot FROM penfii.ticket_revisions WHERE ticket_id=$1 AND revision_no<$2
             ORDER BY revision_no DESC LIMIT 1",
        )
        .bind(ticket.id)
        .bind(ticket.revision_no)
        .fetch_optional(&mut *conn)
        .await?;
        match previous {
            Some(snapshot) => {
                let mut before = filterable(&snapshot);
                if before["statusCategory"].is_null()
                    && let Some(id) = snapshot
                        .get("statusId")
                        .and_then(Value::as_str)
                        .and_then(|t| Uuid::parse_str(t).ok())
                {
                    let category: Option<String> = sqlx::query_scalar(
                        "SELECT category FROM penfii.workflow_statuses WHERE id=$1",
                    )
                    .bind(id)
                    .fetch_optional(&mut *conn)
                    .await?;
                    before["statusCategory"] = json!(category);
                }
                // A value an older revision did not record is left out, not shown as empty.
                if let Some(values) = before.as_object_mut() {
                    values.retain(|key, value| {
                        let recorded = if key == "labelIds" { "labels" } else { key };
                        snapshot.get(recorded).is_some()
                            || (key == "statusCategory" && !value.is_null())
                    });
                }
                before
            }
            None => after.clone(),
        }
    } else {
        after.clone()
    };
    let mut facts = facts;
    if let Value::Object(map) = &mut facts {
        map.insert("before".into(), before);
        map.insert("after".into(), after);
    }
    Ok(facts)
}

/// What an event that changes no field records as `before` and `after`: the Ticket as it is.
pub(crate) async fn unchanged_values(
    conn: &mut PgConnection,
    ticket: &Ticket,
) -> Result<Value, CoreError> {
    Ok(filterable(&snapshot_value(conn, ticket).await?))
}

pub(crate) async fn record_change(
    conn: &mut PgConnection,
    ticket: &Ticket,
    actor_id: Uuid,
    command_id: Uuid,
    kind: &str,
    facts: Value,
) -> Result<(i64, Uuid), CoreError> {
    let seq = project_change(conn, ticket.project_id, ticket.id, ticket.revision_no, kind).await?;
    let (actor_kind, recorded, _) = crate::origin::recorded_actor(actor_id);
    sqlx::query(
        "INSERT INTO penfii.activity_entries(id,workspace_id,origin_project_id,origin_channel_id,ticket_id,ticket_revision_no,actor_kind,actor_user_id,command_id,activity_kind,data,security_context,via)
         VALUES($1,$2,$3,$4,$5,$6,$11,$7,$8,$9,$10,jsonb_build_object('projectId',$3::text,'channelId',$4::text),$12)",
    ).bind(Uuid::new_v4()).bind(ticket.workspace_id).bind(ticket.project_id).bind(ticket.channel_id)
     .bind(ticket.id).bind(ticket.revision_no).bind(recorded).bind(crate::origin::command_id(command_id)).bind(kind).bind(crate::origin::event_facts(facts.clone())).bind(actor_kind)
     .bind(crate::origin::via())
     .execute(&mut *conn).await?;
    let facts = with_before_after(conn, ticket, kind, facts).await?;
    let event_id = crate::events::emit(
        conn,
        crate::events::NewEvent {
            workspace_id: ticket.workspace_id,
            target_kind: "TICKET",
            target_id: ticket.id,
            target_version: Some(ticket.revision_no),
            kind,
            actor_user_id: Some(actor_id),
            command_id,
            facts,
            security_context: json!({
                "projectId": ticket.project_id.to_string(),
                "channelId": ticket.channel_id.map(|c| c.to_string()),
            }),
        },
    )
    .await?;
    Ok((seq, event_id))
}

/// Records the category a State has from now on. Reports read the past through this history and
/// the Ticket revisions, never through the current Workflow.
pub(crate) async fn record_status_category(
    conn: &mut PgConnection,
    status_id: Uuid,
    category: &str,
) -> Result<(), CoreError> {
    sqlx::query("INSERT INTO penfii.workflow_status_history(status_id,category) VALUES($1,$2)")
        .bind(status_id)
        .bind(category)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// One entry of a Project's change feed: a Ticket changed (the reader reads the Ticket to learn how).
#[derive(Debug, Clone)]
pub struct ProjectChange {
    pub change_seq: i64,
    pub ticket_id: Uuid,
    pub ticket_revision_no: i64,
    pub change_kind: String,
}

/// What a Project's change feed holds for a reader that has seen everything up to `after`.
#[derive(Debug)]
pub struct ProjectChanges {
    /// The newest number of the Project: its newest change, or the floor when that is higher (0 when it has neither).
    pub head: i64,
    /// The feed says everything that came after this one. It goes up when rows are deleted (the permanent deletion of
    /// another Project) and when a backup was restored; a reader whose position is older cannot be caught up from the feed.
    pub floor: i64,
    /// The changes after `after`, oldest first, at most `limit`.
    pub changes: Vec<ProjectChange>,
    /// More than `limit` changes came after `after`: the reader is too far behind to replay.
    pub truncated: bool,
}

impl ProjectChanges {
    /// Whether a reader that holds everything up to `after` is up to date once it has `changes`. If not (its position is
    /// not one of this feed, or too far behind), it reads the Project again and goes on from `head`.
    pub fn continues(&self, after: i64) -> bool {
        self.knows(after) && !self.truncated
    }

    /// Whether every change after `after` is still in the feed.
    pub(crate) fn knows(&self, after: i64) -> bool {
        self.floor <= after && after <= self.head
    }
}

/// `head` and `floor` of a Project's feed (see [`ProjectChanges`]): what every reader compares its position with.
const FEED_BOUNDS: &str = "SELECT greatest(p.change_floor, c.newest) AS head,
           greatest(p.change_floor, c.oldest - 1) AS floor
     FROM penfii.projects p
     CROSS JOIN LATERAL (SELECT max(change_seq) AS newest, min(change_seq) AS oldest
                         FROM penfii.project_ticket_changes WHERE project_id = p.id) c
     WHERE p.id = $1";

/// The newest number of the Project's feed, in one small statement: a reader that holds it has nothing to read.
pub async fn project_feed_head(
    executor: impl sqlx::PgExecutor<'_>,
    project_id: Uuid,
) -> Result<i64, CoreError> {
    sqlx::query(FEED_BOUNDS)
        .bind(project_id)
        .fetch_optional(executor)
        .await?
        .ok_or(CoreError::NotFound)?
        .try_get("head")
        .map_err(CoreError::from)
}

/// The change feed after position `after`. It holds only what is recorded per Ticket (`ticket_id` is not
/// null): a Sprint or Milestone that changes without a Ticket is not in it, so a reader cannot replay such a
/// change and is told to read the Project again instead (see the Project socket).
/// The caller decides who may see which Ticket; this reads the feed.
pub async fn project_changes_since(
    pool: &sqlx::PgPool,
    project_id: Uuid,
    after: i64,
    limit: i64,
) -> Result<ProjectChanges, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    project_changes_in(&mut conn, project_id, after, limit).await
}

/// [`project_changes_since`] inside the caller's snapshot.
pub(crate) async fn project_changes_in(
    conn: &mut PgConnection,
    project_id: Uuid,
    after: i64,
    limit: i64,
) -> Result<ProjectChanges, CoreError> {
    let bounds = sqlx::query(FEED_BOUNDS)
        .bind(project_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
    let head: i64 = bounds.try_get("head")?;
    let floor: i64 = bounds.try_get("floor")?;
    let rows = if after >= head {
        Vec::new()
    } else {
        sqlx::query(
            "SELECT change_seq,ticket_id,ticket_revision_no,change_kind FROM penfii.project_ticket_changes
             WHERE project_id=$1 AND change_seq>$2 ORDER BY change_seq LIMIT $3",
        )
        .bind(project_id)
        .bind(after)
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?
    };
    let truncated = rows.len() as i64 > limit;
    let mut changes = Vec::with_capacity(rows.len().min(limit as usize));
    for row in rows.iter().take(limit as usize) {
        changes.push(ProjectChange {
            change_seq: row.try_get("change_seq")?,
            ticket_id: row.try_get("ticket_id")?,
            ticket_revision_no: row.try_get("ticket_revision_no")?,
            change_kind: row.try_get("change_kind")?,
        });
    }
    Ok(ProjectChanges {
        head,
        floor,
        changes,
        truncated,
    })
}
