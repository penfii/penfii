//! A Ticket's activity feed and its revision history.

use penfii_contracts::{
    ActivityPage, NamedRef, RestorableField, RevisionDetail, RevisionPage, RevisionSnapshot,
    RevisionSummary, SnapshotParent, SnapshotSchedule, TicketActivity, TicketEstimate,
};
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use super::changes::{history_row, snapshot_value, status_names};
use super::restore::{live_ticket, restore_blocker};
use super::{PAGE_DEFAULT, PAGE_MAX, read_access};
use crate::error::CoreError;
use crate::paging;
use crate::project_role::{channel_allowed, require_project_role};
use crate::work::work_history::{self, RESTORABLE_FIELDS};

/// Normalized field views for the given revisions of one Ticket.
async fn revision_views(
    conn: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    revisions: &[i64],
    names: &HashMap<Uuid, String>,
) -> Result<HashMap<i64, Vec<work_history::FieldView>>, CoreError> {
    if revisions.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT revision_no,snapshot FROM penfii.ticket_revisions WHERE ticket_id=$1 AND revision_no=ANY($2)",
    )
    .bind(ticket_id)
    .bind(revisions)
    .fetch_all(&mut *conn)
    .await?;
    let mut snapshots = Vec::new();
    for row in rows {
        snapshots.push((row.try_get("revision_no")?, row.try_get("snapshot")?));
    }
    views_of(conn, actor, ticket_id, snapshots, names).await
}

/// The field view of one revision of a Ticket.
async fn revision_view(
    conn: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    revision: i64,
    snapshot: &Value,
    names: &HashMap<Uuid, String>,
) -> Result<Vec<work_history::FieldView>, CoreError> {
    let mut views = views_of(
        conn,
        actor,
        ticket_id,
        vec![(revision, snapshot.clone())],
        names,
    )
    .await?;
    Ok(views.remove(&revision).unwrap_or_default())
}

async fn views_of(
    conn: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    snapshots: Vec<(i64, Value)>,
    names: &HashMap<Uuid, String>,
) -> Result<HashMap<i64, Vec<work_history::FieldView>>, CoreError> {
    // Each revision's description as this person may read it.
    let mut described = Vec::new();
    for (revision, snapshot) in snapshots {
        let viewer = match snapshot["description"].as_str() {
            Some(source) => Some(
                crate::restricted::viewer_text(
                    conn,
                    actor,
                    crate::restricted::Body::new("ticket_revision", ticket_id, revision),
                    source,
                )
                .await?,
            ),
            None => None,
        };
        described.push((revision, snapshot, viewer));
    }
    // A parent the person cannot read is named by neither its id nor its key, and is not shown as no parent.
    let parents: Vec<Uuid> = described
        .iter()
        .filter_map(|(_, snapshot, _)| uuid_at(snapshot, "parentId"))
        .collect();
    let readable = crate::visibility::tickets_in_any_state(conn, actor, &parents).await?;
    // L23: the people, Tickets and Docs the previews name, looked up once.
    let workspace_id: Option<Uuid> =
        sqlx::query_scalar("SELECT workspace_id FROM penfii.tickets WHERE id = $1")
            .bind(ticket_id)
            .fetch_optional(&mut *conn)
            .await?;
    let texts: Vec<&str> = described
        .iter()
        .filter_map(|(_, _, v)| v.as_deref())
        .collect();
    let labels = match workspace_id {
        Some(workspace_id) if !texts.is_empty() => {
            crate::message_view::Labels::for_bodies(conn, actor, workspace_id, &texts).await?
        }
        _ => crate::message_view::Labels::default(),
    };
    let mut views = HashMap::new();
    for (revision, snapshot, viewer) in described {
        let mut fields = work_history::view(&snapshot, names);
        if let Some(viewer) = viewer
            && let Some(field) = fields.iter_mut().find(|field| field.field == "description")
        {
            field.display = work_history::description_text(labels.excerpt(&viewer, usize::MAX));
        }
        if uuid_at(&snapshot, "parentId").is_some_and(|parent| !readable.contains(&parent))
            && let Some(field) = fields.iter_mut().find(|field| field.field == "parent")
        {
            field.display = work_history::HIDDEN_TICKET.into();
        }
        views.insert(revision, fields);
    }
    Ok(views)
}

/// The stored fields of a revision as this person may read them: the description is projected like any other body, and a
/// parent they cannot read is told without its id or key (PFI-306).
async fn snapshot_as_read(
    conn: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    project_id: Uuid,
    revision: i64,
    snapshot: &Value,
    status_names: &HashMap<Uuid, String>,
) -> Result<RevisionSnapshot, CoreError> {
    let text = |key: &str| snapshot[key].as_str().map(str::to_owned);
    let named = |id: &str, name: &str| {
        uuid_at(snapshot, id).map(|id| NamedRef {
            id: Some(id),
            name: text(name),
        })
    };
    let description_md = crate::restricted::viewer_text(
        conn,
        actor,
        crate::restricted::Body::new("ticket_revision", ticket_id, revision),
        snapshot["description"].as_str().unwrap_or_default(),
    )
    .await?;
    let parent = match uuid_at(snapshot, "parentId") {
        None => None,
        Some(id) => {
            let readable = crate::visibility::tickets_in_any_state(conn, actor, &[id])
                .await?
                .contains(&id);
            Some(SnapshotParent {
                id: readable.then_some(id),
                key: text("parentKey").filter(|_| readable),
                hidden: !readable,
            })
        }
    };
    let mut status = named("statusId", "statusName");
    if let Some(status) = status.as_mut()
        && status.name.is_none()
    {
        status.name = status.id.and_then(|id| status_names.get(&id).cloned());
    }
    let labels = snapshot["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|label| {
            Some(NamedRef {
                id: Some(uuid_at(label, "id")?),
                name: label["name"].as_str().map(str::to_owned),
            })
        })
        .collect();
    let mut labels: Vec<NamedRef> = labels;
    let mut ticket_type = named("typeId", "typeName");
    // A state, type and labels of a Project the person may not read (the Ticket has moved since) are told by name
    // only, as the Activity of the move leaves their ids out.
    if let Some(stored_in) = uuid_at(snapshot, "projectId")
        && stored_in != project_id
        && !reads_project(conn, actor, stored_in).await?
    {
        for named in status.iter_mut().chain(&mut ticket_type).chain(&mut labels) {
            named.id = None;
        }
    }
    let schedule = snapshot["schedule"].as_object().map(|_| SnapshotSchedule {
        planned_start_at: snapshot["schedule"]["plannedStartAt"]
            .as_str()
            .and_then(|at| at.parse().ok()),
        duration_minutes: snapshot["schedule"]["durationMinutes"].as_i64(),
        is_schedule_milestone: snapshot["schedule"]["isScheduleMilestone"] == true,
    });
    Ok(RevisionSnapshot {
        title: text("title").unwrap_or_default(),
        description_md,
        status,
        ticket_type,
        priority: text("priority"),
        assignee: named("assigneeId", "assigneeName"),
        requester: named("requesterId", "requesterName"),
        due_on: text("dueOn"),
        labels,
        parent,
        estimate: text("estimateValue")
            .zip(text("estimateUnit"))
            .map(|(value, unit)| TicketEstimate { value, unit }),
        schedule,
    })
}

/// Whether the person holds a role in the Project; one that is gone is not readable.
async fn reads_project(
    conn: &mut PgConnection,
    actor: Uuid,
    project: Uuid,
) -> Result<bool, CoreError> {
    match crate::project_role::project_role(conn, project, actor).await {
        Ok((_, role)) => Ok(role.is_some()),
        Err(CoreError::NotFound) => Ok(false),
        Err(error) => Err(error),
    }
}

fn uuid_at(value: &Value, key: &str) -> Option<Uuid> {
    value[key].as_str().and_then(|id| Uuid::parse_str(id).ok())
}

/// The `data` of the Activity rows as this person may see it. An entry names other Tickets and Projects as they were
/// stored; what the person cannot read is left out of the answer, and the stored row stays as it is.
///
/// - A dependency on an unreadable predecessor keeps neither its id and key nor its State category and the free text of
///   a waiver, which can name the Ticket (the dependency list hides the whole edge).
/// - A copy does not name an unreadable source.
/// - A move does not name an unreadable Project or its State, nor unreadable Tickets of the moved set. The keys the
///   Ticket itself had stay: every old key leads to it.
async fn readable_data(
    conn: &mut PgConnection,
    actor: Uuid,
    rows: &[sqlx::postgres::PgRow],
) -> Result<Vec<Value>, CoreError> {
    let mut data = rows
        .iter()
        .map(|row| row.try_get::<Value, _>("data"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut tickets: Vec<Uuid> = Vec::new();
    let mut projects: HashMap<Uuid, bool> = HashMap::new();
    for data in &data {
        tickets.extend(uuid_at(data, "predecessorId"));
        tickets.extend(uuid_at(data, "copiedFromTicketId"));
        for id in data["subtreeIds"].as_array().into_iter().flatten() {
            tickets.extend(id.as_str().and_then(|id| Uuid::parse_str(id).ok()));
        }
        for key in ["fromProjectId", "toProjectId"] {
            if let Some(id) = uuid_at(data, key) {
                projects.insert(id, false);
            }
        }
    }
    let tickets = crate::visibility::tickets_in_any_state(conn, actor, &tickets).await?;
    for (project, readable) in &mut projects {
        *readable = reads_project(conn, actor, *project).await?;
    }
    for data in &mut data {
        let predecessor = uuid_at(data, "predecessorId");
        let source = uuid_at(data, "copiedFromTicketId");
        let moved = [
            (
                "fromProjectId",
                "fromStatusId",
                uuid_at(data, "fromProjectId"),
            ),
            ("toProjectId", "toStatusId", uuid_at(data, "toProjectId")),
        ];
        let Some(data) = data.as_object_mut() else {
            continue;
        };
        if predecessor.is_some_and(|id| !tickets.contains(&id)) {
            for key in [
                "predecessorId",
                "predecessorKey",
                "predecessorCategory",
                "reason",
            ] {
                data.remove(key);
            }
        }
        if source.is_some_and(|id| !tickets.contains(&id)) {
            data.remove("copiedFromTicketId");
        }
        for (project_key, state_key, project) in moved {
            if project.is_some_and(|id| !projects[&id]) {
                data.remove(project_key);
                data.remove(state_key);
            }
        }
        if let Some(Value::Array(ids)) = data.get_mut("subtreeIds") {
            ids.retain(|id| {
                id.as_str()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .is_some_and(|id| tickets.contains(&id))
            });
        }
    }
    Ok(data)
}

/// The revision before each of `revisions` in the Ticket's history: the greatest number below it, which is not always one
/// less (see [`history_row`]). The first revision has none.
async fn previous_revisions(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    revisions: &[i64],
) -> Result<HashMap<i64, i64>, CoreError> {
    if revisions.is_empty() {
        return Ok(HashMap::new());
    }
    let pairs: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT n, previous.revision_no FROM unnest($2::bigint[]) AS asked(n)
         CROSS JOIN LATERAL (SELECT r.revision_no FROM penfii.ticket_revisions r WHERE r.ticket_id=$1 AND r.revision_no<n
                             ORDER BY r.revision_no DESC LIMIT 1) previous",
    )
    .bind(ticket_id)
    .bind(revisions)
    .fetch_all(conn)
    .await?;
    Ok(pairs.into_iter().collect())
}

/// Activity: what happened to this Ticket, newest first. Field changes are derived from the
/// revision the event produced, so Activity and History cannot disagree.
/// Activity kinds that do not edit Ticket fields, so they carry no field diff.
pub(super) fn is_link_activity(kind: &str) -> bool {
    matches!(
        kind,
        "ticket.created"
            | "ticket.commented"
            | "ticket.dependency_added"
            | "ticket.dependency_removed"
            | "ticket.dependency_waived"
            | "ticket.dependency_restored"
            | "ticket.related_added"
            | "ticket.related_removed"
            | "ticket.sprint_changed"
            | "ticket.milestones_changed"
    )
}

/// The name of the AI app behind each of these commands that was an MCP call, while its call is still logged: the
/// command id of an event made inside a call is the call's id (`origin::command_id`).
pub(crate) async fn client_names(
    conn: &mut PgConnection,
    commands: &[Uuid],
) -> Result<HashMap<Uuid, String>, CoreError> {
    if commands.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(sqlx::query_as::<_, (Uuid, String)>(
        "SELECT l.id, c.client_name
         FROM penfii.mcp_call_log l JOIN penfii.oauth_clients c ON c.id = l.client_pk
         WHERE l.id = ANY($1)",
    )
    .bind(commands)
    .fetch_all(conn)
    .await?
    .into_iter()
    .collect())
}

/// The names behind the history rows that do not hold one themselves (`via`, PFI-356). The Activity row or revision is the
/// person's own; what names the app is the MCP call that wrote it ([`crate::origin`]), found by the row's command id
/// alone. Migration 0013 filled `via` for everything older, so this finds only what a v0.8.0 server that is still
/// running beside the upgrade writes. A row without a name was not made through an app, or it can no longer be told.
async fn unnamed(
    conn: &mut PgConnection,
    rows: &[sqlx::postgres::PgRow],
) -> Result<HashMap<Uuid, String>, CoreError> {
    let mut commands = Vec::new();
    for row in rows {
        if row.try_get::<Option<String>, _>("via")?.is_none() {
            commands.push(row.try_get("command_id")?);
        }
    }
    client_names(conn, &commands).await
}

/// The app's name of one history row: its own, or the one [`unnamed`] found.
fn row_via(
    names: &HashMap<Uuid, String>,
    row: &sqlx::postgres::PgRow,
) -> Result<Option<String>, sqlx::Error> {
    if let Some(stored) = row.try_get("via")? {
        return Ok(Some(stored));
    }
    Ok(names.get(&row.try_get::<Uuid, _>("command_id")?).cloned())
}

pub async fn ticket_activity(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    limit: Option<i64>,
    before: Option<&str>,
) -> Result<ActivityPage, CoreError> {
    let limit = paging::clamp_limit(limit, PAGE_DEFAULT, PAGE_MAX);
    let cursor = before.map(paging::decode_cursor).transpose()?;
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let access = read_access(&mut tx, actor_id, ticket_id).await?;
    let mut rows = sqlx::query(
        "SELECT a.id,a.ticket_id,a.ticket_revision_no,a.actor_user_id,u.display_name AS actor_name,a.activity_kind,a.data,a.command_id,a.via,a.occurred_at
         FROM penfii.activity_entries a LEFT JOIN penfii.users u ON u.id=a.actor_user_id
         WHERE a.ticket_id=$1 AND ($2::timestamptz IS NULL OR (a.occurred_at,a.id) < ($2::timestamptz,$3::uuid))
         ORDER BY a.occurred_at DESC,a.id DESC LIMIT $4",
    )
    .bind(ticket_id)
    .bind(cursor.map(|c| c.0))
    .bind(cursor.map(|c| c.1))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let mut with_revision = Vec::new();
    for row in &rows {
        if !is_link_activity(&row.try_get::<String, _>("activity_kind")?)
            && let Some(no) = row.try_get::<Option<i64>, _>("ticket_revision_no")?
        {
            with_revision.push(no);
        }
    }
    let previous = previous_revisions(&mut tx, ticket_id, &with_revision).await?;
    with_revision.extend(previous.values());
    let names = status_names(&mut tx, access.project_id).await?;
    let views = revision_views(&mut tx, actor_id, ticket_id, &with_revision, &names).await?;
    let clients = unnamed(&mut tx, &rows).await?;
    let data = readable_data(&mut tx, actor_id, &rows).await?;
    tx.commit().await?;
    let next_cursor = if more {
        match rows.last() {
            Some(row) => Some(paging::encode_cursor(
                row.try_get("occurred_at")?,
                row.try_get("id")?,
            )),
            None => None,
        }
    } else {
        None
    };
    let items = rows
        .into_iter()
        .zip(data)
        .map(|(row, data)| -> Result<_, sqlx::Error> {
            Ok({
                let kind: String = row.try_get("activity_kind")?;
                let revision_no: Option<i64> = row.try_get("ticket_revision_no")?;
                let changes = match (kind.as_str(), revision_no) {
                    (kind, _) if is_link_activity(kind) => Vec::new(),
                    (_, None) => Vec::new(),
                    (_, Some(n)) => match (
                        previous.get(&n).and_then(|before| views.get(before)),
                        views.get(&n),
                    ) {
                        (Some(from), Some(to)) => work_history::diff(from, to),
                        _ => Vec::new(),
                    },
                };
                let via = row_via(&clients, &row)?;
                TicketActivity {
                    id: row.try_get("id")?,
                    ticket_id: row.try_get("ticket_id")?,
                    revision_no,
                    activity_kind: kind,
                    actor_user_id: row.try_get("actor_user_id")?,
                    actor_name: row.try_get("actor_name")?,
                    data,
                    via,
                    changes,
                    occurred_at: row.try_get("occurred_at")?,
                }
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    Ok(ActivityPage { items, next_cursor })
}

/// Project-wide recent Activity. It carries no field changes; open a Ticket for those.
pub async fn activity(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<TicketActivity>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let _ = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let rows=sqlx::query("SELECT a.id,a.ticket_id,a.origin_channel_id,a.ticket_revision_no,a.actor_user_id,u.display_name AS actor_name,a.activity_kind,a.data,a.command_id,a.via,a.occurred_at FROM penfii.activity_entries a JOIN penfii.tickets t ON t.id=a.ticket_id AND t.trashed_at IS NULL AND t.purged_at IS NULL LEFT JOIN penfii.users u ON u.id=a.actor_user_id WHERE a.origin_project_id=$1 AND (t.project_id=a.origin_project_id OR a.activity_kind='ticket.moved_out') ORDER BY a.occurred_at DESC,a.id DESC LIMIT 100").bind(project_id).fetch_all(&mut *tx).await?;
    let clients = unnamed(&mut tx, &rows).await?;
    let data = readable_data(&mut tx, actor_id, &rows).await?;
    let mut out = Vec::new();
    for (row, data) in rows.into_iter().zip(data) {
        let channel: Option<Uuid> = row.try_get("origin_channel_id")?;
        if !channel_allowed(&mut tx, channel, actor_id).await? {
            continue;
        }
        let kind: String = row.try_get("activity_kind")?;
        let revision_no: Option<i64> = row.try_get("ticket_revision_no")?;
        let via = row_via(&clients, &row)?;
        out.push(TicketActivity {
            id: row.try_get("id")?,
            ticket_id: row.try_get("ticket_id")?,
            revision_no,
            activity_kind: kind,
            actor_user_id: row.try_get("actor_user_id")?,
            actor_name: row.try_get("actor_name")?,
            data,
            via,
            changes: Vec::new(),
            occurred_at: row.try_get("occurred_at")?,
        });
    }
    tx.commit().await?;
    Ok(out)
}

/// History: the revision list. Only revision metadata and the changed field names are
/// returned; a revision's values are opened one at a time with `revision_detail`.
pub async fn revisions(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    limit: Option<i64>,
    before: Option<i64>,
) -> Result<RevisionPage, CoreError> {
    let limit = paging::clamp_limit(limit, PAGE_DEFAULT, PAGE_MAX);
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let access = read_access(&mut tx, actor_id, ticket_id).await?;
    let mut rows = sqlx::query(
        "SELECT r.revision_no,r.actor_user_id,u.display_name AS actor_name,r.recorded_at,r.restore_source_revision_no,r.command_id,r.via
         FROM penfii.ticket_revisions r LEFT JOIN penfii.users u ON u.id=r.actor_user_id
         WHERE r.ticket_id=$1 AND ($2::bigint IS NULL OR r.revision_no < $2)
         ORDER BY r.revision_no DESC LIMIT $3",
    )
    .bind(ticket_id)
    .bind(before)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let mut listed = Vec::new();
    for row in &rows {
        listed.push(row.try_get::<i64, _>("revision_no")?);
    }
    let previous = previous_revisions(&mut tx, ticket_id, &listed).await?;
    listed.extend(previous.values());
    let names = status_names(&mut tx, access.project_id).await?;
    let views = revision_views(&mut tx, actor_id, ticket_id, &listed, &names).await?;
    let clients = unnamed(&mut tx, &rows).await?;
    tx.commit().await?;
    let next_before = if more {
        match rows.last() {
            Some(row) => Some(row.try_get::<i64, _>("revision_no")?),
            None => None,
        }
    } else {
        None
    };
    let items = rows
        .into_iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok({
                let revision_no: i64 = row.try_get("revision_no")?;
                let before = previous.get(&revision_no).and_then(|no| views.get(no));
                let changed_fields = match (before, views.get(&revision_no)) {
                    (Some(from), Some(to)) => work_history::diff(from, to)
                        .into_iter()
                        .map(|change| change.field)
                        .collect(),
                    _ => Vec::new(),
                };
                RevisionSummary {
                    revision_no,
                    actor_user_id: row.try_get("actor_user_id")?,
                    actor_name: row.try_get("actor_name")?,
                    recorded_at: row.try_get("recorded_at")?,
                    changed_fields,
                    restore_source_revision_no: row.try_get("restore_source_revision_no")?,
                    via: row_via(&clients, &row)?,
                }
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    Ok(RevisionPage { items, next_before })
}

/// One revision opened on demand: what changed in it, and how it differs from the current
/// Ticket, with the fields that could be restored. The answer names the history row it shows (see [`history_row`]).
pub async fn revision_detail(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    revision_no: i64,
    include_snapshot: bool,
) -> Result<RevisionDetail, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let access = read_access(&mut tx, actor_id, ticket_id).await?;
    let revision_no = history_row(&mut tx, ticket_id, revision_no)
        .await?
        .ok_or(CoreError::NotFound)?;
    let row = sqlx::query(
        "SELECT r.snapshot,r.actor_user_id,u.display_name AS actor_name,r.recorded_at,r.restore_source_revision_no,r.command_id,r.via
         FROM penfii.ticket_revisions r LEFT JOIN penfii.users u ON u.id=r.actor_user_id
         WHERE r.ticket_id=$1 AND r.revision_no=$2",
    )
    .bind(ticket_id)
    .bind(revision_no)
    .fetch_one(&mut *tx)
    .await?;
    let snapshot: Value = row.try_get("snapshot")?;
    let names = status_names(&mut tx, access.project_id).await?;
    let before = previous_revisions(&mut tx, ticket_id, &[revision_no]).await?;
    let before: Vec<i64> = before.into_values().collect();
    let previous = revision_views(&mut tx, actor_id, ticket_id, &before, &names).await?;
    let at_revision =
        revision_view(&mut tx, actor_id, ticket_id, revision_no, &snapshot, &names).await?;
    let changes_from_previous = match previous.values().next() {
        Some(before) => work_history::diff(before, &at_revision),
        None => Vec::new(),
    };
    let current = live_ticket(&mut tx, ticket_id, actor_id).await?;
    let current_snapshot = snapshot_value(&mut tx, &current).await?;
    let current_view = revision_view(
        &mut tx,
        actor_id,
        ticket_id,
        current.revision_no,
        &current_snapshot,
        &names,
    )
    .await?;
    let changes_to_current = work_history::diff(&at_revision, &current_view);
    let mut restorable = Vec::new();
    for change in &changes_to_current {
        if !RESTORABLE_FIELDS.contains(&change.field.as_str()) {
            continue;
        }
        let reason = restore_blocker(&mut tx, &current, &snapshot, &change.field).await?;
        restorable.push(RestorableField {
            field: change.field.clone(),
            applicable: reason.is_none(),
            reason: reason.map(str::to_owned),
        });
    }
    let clients = unnamed(&mut tx, std::slice::from_ref(&row)).await?;
    let via = row_via(&clients, &row)?;
    let snapshot = match include_snapshot {
        true => Some(
            snapshot_as_read(
                &mut tx,
                actor_id,
                ticket_id,
                access.project_id,
                revision_no,
                &snapshot,
                &names,
            )
            .await?,
        ),
        false => None,
    };
    tx.commit().await?;
    Ok(RevisionDetail {
        via,
        snapshot,
        revision_no,
        current_revision_no: current.revision_no,
        actor_user_id: row.try_get("actor_user_id")?,
        actor_name: row.try_get("actor_name")?,
        recorded_at: row.try_get("recorded_at")?,
        restore_source_revision_no: row.try_get("restore_source_revision_no")?,
        changes_from_previous,
        changes_to_current,
        restorable,
    })
}
