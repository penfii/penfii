//! Team and Workspace scopes: the same Tickets a Project Board shows, gathered across the Projects
//! the viewer can read, and bulk changes that go through the single-Ticket commands.
//!
//! Nothing here owns data. A scope is a place to look from; the Ticket rows, their permissions and
//! their rules stay where they were.

use penfii_contracts::{
    BulkItemResult, BulkResult, ChildSummary, ScopeDataset, ScopeProject, ScopedTicket, Ticket,
};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use crate::error::CoreError;
use crate::planning;
use crate::platform::{self, ChangeNotice};
use crate::project_role::{channel_allowed, project_role};
use crate::work::ticket_query::{
    decode_cursor, encode_cursor, list_name, readable_position, ticket_channel_readable,
    tickets_in_order,
};
use crate::work::{self, TICKET_COLUMNS, TICKET_FROM, TicketRow, TicketUpdate};
use chrono::{DateTime, Utc};

/// A scope never returns more than this many Tickets; `truncated` says so.
pub const SCOPE_TICKET_LIMIT: i64 = 1000;
/// A bulk change touches at most this many Tickets.
pub const BULK_LIMIT: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeTarget {
    Team { workspace_id: Uuid, team_id: Uuid },
    Workspace(Uuid),
}

/// Which of the viewer's Tickets a Workspace scope starts from (My Work). `All` applies no lens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lens {
    All,
    Assigned,
    Created,
    Watching,
}

impl Lens {
    /// What the lens adds to a condition on `penfii.tickets t`; `$2` is the person.
    fn condition(self) -> &'static str {
        match self {
            Lens::All => "",
            Lens::Assigned => " AND t.assignee_id=$2",
            Lens::Created => " AND t.created_by=$2",
            Lens::Watching => {
                " AND EXISTS(SELECT 1 FROM penfii.subscriptions s WHERE s.user_id=$2 AND s.target_kind='TICKET' AND s.target_id=t.id AND s.mode IN ('AUTO','EXPLICIT'))"
            }
        }
    }
}

/// The Projects of a scope that the person can read, and the ids of those whose Tickets are asked for.
async fn scope_projects(
    tx: &mut PgConnection,
    actor_id: Uuid,
    target: ScopeTarget,
    only_projects: &[Uuid],
) -> Result<(Vec<ScopeProject>, Vec<Uuid>), CoreError> {
    let workspace_id = match target {
        ScopeTarget::Team { workspace_id, .. } | ScopeTarget::Workspace(workspace_id) => {
            workspace_id
        }
    };
    crate::access::require_member(&mut *tx, workspace_id, actor_id).await?;
    let project_rows = match target {
        ScopeTarget::Team { team_id, .. } => {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM penfii.teams WHERE id=$1 AND workspace_id=$2)",
            )
            .bind(team_id)
            .bind(workspace_id)
            .fetch_one(&mut *tx)
            .await?;
            if !exists {
                return Err(CoreError::NotFound);
            }
            sqlx::query(
                "SELECT p.id,p.name FROM penfii.projects p
                 JOIN penfii.project_teams pt ON pt.project_id=p.id AND pt.team_id=$2
                 WHERE p.workspace_id=$1 AND p.archived_at IS NULL AND p.trashed_at IS NULL ORDER BY p.name,p.id",
            )
            .bind(workspace_id)
            .bind(team_id)
            .fetch_all(&mut *tx)
            .await?
        }
        ScopeTarget::Workspace(_) => {
            sqlx::query(
                "SELECT id,name FROM penfii.projects WHERE workspace_id=$1 AND archived_at IS NULL AND trashed_at IS NULL ORDER BY name,id",
            )
            .bind(workspace_id)
            .fetch_all(&mut *tx)
            .await?
        }
    };
    let mut projects = Vec::new();
    for row in project_rows {
        let id: Uuid = row.try_get("id")?;
        // A Project the viewer cannot read is not part of the scope, and leaves no trace in it.
        let (_, role) = project_role(&mut *tx, id, actor_id).await?;
        if let Some(role) = role {
            projects.push(ScopeProject {
                id,
                name: row.try_get("name")?,
                can_edit: crate::project_role::can_collaborate(&role)
                    && crate::project_role::project_takes_writes(tx, id).await?,
            });
        }
    }
    // Asking for some Projects narrows the Tickets before the cap, so a big Project cannot crowd out a
    // small one. The list of Projects stays whole so the person can widen the scope again.
    let project_ids: Vec<Uuid> = projects
        .iter()
        .map(|p| p.id)
        .filter(|id| only_projects.is_empty() || only_projects.contains(id))
        .collect();
    Ok((projects, project_ids))
}

pub async fn scope_dataset(
    pool: &PgPool,
    actor_id: Uuid,
    target: ScopeTarget,
    lens: Lens,
    only_projects: &[Uuid],
) -> Result<ScopeDataset, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (projects, project_ids) = scope_projects(&mut tx, actor_id, target, only_projects).await?;
    let lens_sql = lens.condition();
    // When a scope holds more than the cap, the most recently updated Tickets are the ones kept;
    // among those the order is the Project's shared order.
    let rows = sqlx::query_as::<_, TicketRow>(&format!(
        "WITH picked AS (
            SELECT t.id FROM penfii.tickets t
            WHERE t.project_id=ANY($1){lens_sql}
              AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
            ORDER BY t.updated_at DESC, t.id LIMIT {limit}
         )
         SELECT {TICKET_COLUMNS} FROM {TICKET_FROM}
         LEFT JOIN penfii.project_ticket_order o ON o.ticket_id=t.id
         WHERE t.id IN (SELECT id FROM picked)
         ORDER BY t.project_id, o.sort_key NULLS LAST, t.created_at, t.id",
        limit = SCOPE_TICKET_LIMIT + 1
    ))
    .bind(&project_ids)
    .bind(actor_id)
    .fetch_all(&mut *tx)
    .await?;
    let truncated = rows.len() as i64 > SCOPE_TICKET_LIMIT;
    let mut tickets: Vec<Ticket> = rows.into_iter().map(work::ticket).collect();
    if truncated
        && let Some(oldest) = tickets
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| {
                a.updated_at
                    .cmp(&b.updated_at)
                    .then_with(|| b.id.cmp(&a.id))
            })
            .map(|(index, _)| index)
    {
        // The extra row only proved there was more; the least recently updated one is dropped.
        tickets.remove(oldest);
    }
    let mut access: HashMap<Uuid, bool> = HashMap::new();
    for item in &tickets {
        if let Some(channel_id) = item.channel_id
            && let std::collections::hash_map::Entry::Vacant(entry) = access.entry(channel_id)
        {
            entry.insert(channel_allowed(&mut tx, Some(channel_id), actor_id).await?);
        }
    }
    tickets.retain(|item| {
        item.channel_id
            .is_none_or(|channel| access.get(&channel).copied().unwrap_or(false))
    });
    // From here on nothing decides who may see what: `projects` holds only Projects the viewer can
    // read and `tickets` only Tickets whose channel they may open. What follows describes them.
    let channel_ids: Vec<Uuid> = access.keys().copied().collect();
    work::attach_planned_ends(&mut tx, &mut tickets).await?;
    let tickets =
        describe_tickets(&mut tx, actor_id, &projects, tickets, &channel_ids, None).await?;
    tx.commit().await?;
    Ok(ScopeDataset {
        projects,
        tickets,
        truncated,
    })
}

/// One page of the dataset [`scope_dataset`] answers with.
pub struct ScopePage {
    pub projects: Vec<ScopeProject>,
    pub tickets: Vec<ScopedTicket>,
    /// The Tickets of the whole dataset that the person may see.
    pub total: i64,
    pub truncated: bool,
    pub next_cursor: Option<String>,
}

/// The Project, then the card's place in the Project's shared order.
type ScopePosition = (Uuid, bool, String, DateTime<Utc>, Uuid);

/// [`scope_dataset`] a page at a time, in the same order, with the same cap and the same child counts, reading only
/// the Tickets of the page.
pub async fn scope_page(
    pool: &PgPool,
    actor_id: Uuid,
    target: ScopeTarget,
    lens: Lens,
    only_projects: &[Uuid],
    limit: i64,
    cursor: Option<&str>,
) -> Result<ScopePage, CoreError> {
    let (scope, workspace_id) = match target {
        ScopeTarget::Team {
            workspace_id,
            team_id,
        } => (Some(team_id), workspace_id),
        ScopeTarget::Workspace(workspace_id) => (None, workspace_id),
    };
    let mut only = only_projects.to_vec();
    only.sort();
    let list = list_name(&("work", workspace_id, scope, format!("{lens:?}"), only));
    let after: Option<ScopePosition> = decode_cursor(&list, cursor, |p: &ScopePosition| {
        readable_position(&p.2, p.3)
    })?;
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (projects, project_ids) = scope_projects(&mut tx, actor_id, target, only_projects).await?;
    // The cap is taken before the channel rule, as the whole dataset takes it: the most recently updated Tickets.
    let rows = sqlx::query(&format!(
        "WITH picked AS MATERIALIZED (
             SELECT t.id, t.project_id, t.channel_id, t.parent_id, t.status_id, t.created_at, t.updated_at
             FROM penfii.tickets t
             WHERE t.project_id=ANY($1){lens}
               AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
             ORDER BY t.updated_at DESC, t.id LIMIT {cap}+1
         ), found AS MATERIALIZED (
             SELECT t.id, t.parent_id, t.status_id, t.project_id AS p1, (o.sort_key IS NULL) AS p2,
                    COALESCE(o.sort_key,0) AS p3, t.created_at AS p4
             FROM (SELECT * FROM picked ORDER BY updated_at DESC, id LIMIT {cap}) t
             LEFT JOIN penfii.project_ticket_order o ON o.ticket_id=t.id
             WHERE {readable}
         ), page AS (
             SELECT * FROM found
             WHERE $3::uuid IS NULL OR (p1,p2,p3,p4,id) > ($3,$4,$5::numeric,$6,$7)
             ORDER BY p1,p2,p3,p4,id LIMIT $8
         )
         SELECT c.total, c.truncated, page.id, page.p1, page.p2, page.p3::text AS p3, page.p4,
                kids.total AS kids_total, kids.done AS kids_done, kids.canceled AS kids_canceled
         FROM (SELECT (SELECT count(*) FROM found) AS total, (SELECT count(*) FROM picked) > {cap} AS truncated) c
         LEFT JOIN page ON true
         LEFT JOIN LATERAL (
             SELECT count(*) AS total, count(*) FILTER (WHERE ws.category='DONE') AS done,
                    count(*) FILTER (WHERE ws.category='CANCELED') AS canceled
             FROM found f JOIN penfii.workflow_statuses ws ON ws.id=f.status_id
             WHERE f.parent_id=page.id
         ) kids ON true
         ORDER BY page.p1,page.p2,page.p3,page.p4,page.id",
        lens = lens.condition(),
        cap = SCOPE_TICKET_LIMIT,
        readable = ticket_channel_readable(),
    ))
    .bind(&project_ids)
    .bind(actor_id)
    .bind(after.as_ref().map(|p| p.0))
    .bind(after.as_ref().map(|p| p.1))
    .bind(after.as_ref().map(|p| p.2.as_str()))
    .bind(after.as_ref().map(|p| p.3))
    .bind(after.as_ref().map(|p| p.4))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let mut total = 0;
    let mut truncated = false;
    let mut positions: Vec<ScopePosition> = Vec::new();
    let mut children: HashMap<Uuid, ChildSummary> = HashMap::new();
    for row in &rows {
        total = row.try_get("total")?;
        truncated = row.try_get("truncated")?;
        let Some(id) = row.try_get::<Option<Uuid>, _>("id")? else {
            continue;
        };
        positions.push((
            row.try_get("p1")?,
            row.try_get("p2")?,
            row.try_get("p3")?,
            row.try_get("p4")?,
            id,
        ));
        let count = |name: &str| row.try_get::<i64, _>(name);
        if count("kids_total")? > 0 {
            children.insert(
                id,
                ChildSummary {
                    total: count("kids_total")?,
                    done: count("kids_done")?,
                    canceled: count("kids_canceled")?,
                },
            );
        }
    }
    let more = positions.len() as i64 > limit;
    positions.truncate(limit as usize);
    let ids: Vec<Uuid> = positions.iter().map(|p| p.4).collect();
    let next_cursor = more
        .then(|| positions.pop())
        .flatten()
        .map(|last| encode_cursor(&list, last));
    let mut tickets = tickets_in_order(&mut tx, TICKET_COLUMNS, &ids).await?;
    let channel_ids: Vec<Uuid> = tickets.iter().filter_map(|t| t.channel_id).collect();
    work::attach_planned_ends(&mut tx, &mut tickets).await?;
    let tickets = describe_tickets(
        &mut tx,
        actor_id,
        &projects,
        tickets,
        &channel_ids,
        Some(children),
    )
    .await?;
    tx.commit().await?;
    Ok(ScopePage {
        projects,
        tickets,
        total,
        truncated,
        next_cursor,
    })
}

/// Adds what a scope row shows beside the Ticket: labels, planning fields, State and channel names,
/// the viewer's watch flag and the children counts. Reads only; `tickets` has already been cut down
/// to what the viewer may see, and a child count counts only those.
async fn describe_tickets(
    tx: &mut PgConnection,
    actor_id: Uuid,
    projects: &[ScopeProject],
    mut tickets: Vec<Ticket>,
    channel_ids: &[Uuid],
    // The child counts, when `tickets` is only a part of the scope; else they are counted over `tickets`.
    children: Option<HashMap<Uuid, ChildSummary>>,
) -> Result<Vec<ScopedTicket>, CoreError> {
    // Labels in one query.
    crate::work::attach_labels_batch(&mut *tx, &mut tickets).await?;
    let ids: Vec<Uuid> = tickets.iter().map(|t| t.id).collect();
    planning::attach_planning(tx, &mut tickets, actor_id).await?;
    // State names and categories, channel names.
    let status_ids: Vec<Uuid> = tickets.iter().map(|t| t.status_id).collect();
    let state_rows =
        sqlx::query("SELECT id,name,category FROM penfii.workflow_statuses WHERE id=ANY($1)")
            .bind(&status_ids)
            .fetch_all(&mut *tx)
            .await?;
    let mut states: HashMap<Uuid, (String, String)> = HashMap::new();
    for row in state_rows {
        states.insert(
            row.try_get("id")?,
            (row.try_get("name")?, row.try_get("category")?),
        );
    }
    let watched: std::collections::HashSet<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM penfii.subscriptions WHERE user_id=$1 AND target_kind='TICKET' AND mode IN ('AUTO','EXPLICIT') AND target_id=ANY($2)",
    )
    .bind(actor_id)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    let channel_rows = sqlx::query("SELECT id,name FROM penfii.channels WHERE id=ANY($1)")
        .bind(channel_ids)
        .fetch_all(&mut *tx)
        .await?;
    let mut channels: HashMap<Uuid, String> = HashMap::new();
    for row in channel_rows {
        channels.insert(row.try_get("id")?, row.try_get("name")?);
    }
    // Child counts come from the Tickets the viewer can see in this scope.
    let counted: &[Ticket] = if children.is_some() { &[] } else { &tickets };
    let mut summaries = children.unwrap_or_default();
    for item in counted {
        let Some(parent) = item.parent_id else {
            continue;
        };
        let summary = summaries.entry(parent).or_default();
        summary.total += 1;
        match states.get(&item.status_id).map(|s| s.1.as_str()) {
            Some("DONE") => summary.done += 1,
            Some("CANCELED") => summary.canceled += 1,
            _ => {}
        }
    }
    let names: HashMap<Uuid, &str> = projects.iter().map(|p| (p.id, p.name.as_str())).collect();
    let tickets = tickets
        .into_iter()
        .map(|mut ticket| {
            if let Some(summary) = summaries.remove(&ticket.id) {
                ticket.child_summary = summary;
            }
            let (state_name, state_category) =
                states.get(&ticket.status_id).cloned().unwrap_or_default();
            ScopedTicket {
                watching: watched.contains(&ticket.id),
                project_name: names
                    .get(&ticket.project_id)
                    .copied()
                    .unwrap_or_default()
                    .to_owned(),
                channel_name: ticket.channel_id.and_then(|c| channels.get(&c).cloned()),
                state_name,
                state_category,
                ticket,
            }
        })
        .collect();
    Ok(tickets)
}

// ---------------------------------------------------------------------------------------------
// Bulk changes
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum BulkChange {
    Status(Uuid),
    Assignee(Option<Uuid>),
    Priority(Option<String>),
    AddLabels(Vec<Uuid>),
    RemoveLabels(Vec<Uuid>),
    Sprint(Option<Uuid>),
    AddMilestones(Vec<Uuid>),
    RemoveMilestones(Vec<Uuid>),
    /// Archive or trash: Project admin only, through the single-Ticket lifecycle commands. `only_finished` asks the archive to
    /// refuse (per Ticket, as `not_finished`) one that is not Completed or Canceled when it is processed.
    Archive {
        only_finished: bool,
    },
    Trash,
}

impl BulkChange {
    fn to_json(&self) -> Value {
        match self {
            Self::Status(id) => json!({"type":"STATUS","statusId":id}),
            Self::Assignee(id) => json!({"type":"ASSIGNEE","assigneeId":id}),
            Self::Priority(p) => json!({"type":"PRIORITY","priority":p}),
            Self::AddLabels(ids) => json!({"type":"ADD_LABELS","labelIds":ids}),
            Self::RemoveLabels(ids) => json!({"type":"REMOVE_LABELS","labelIds":ids}),
            Self::Sprint(id) => json!({"type":"SPRINT","sprintId":id}),
            Self::AddMilestones(ids) => json!({"type":"ADD_MILESTONES","milestoneIds":ids}),
            Self::RemoveMilestones(ids) => json!({"type":"REMOVE_MILESTONES","milestoneIds":ids}),
            // Written only when asked for, so a request without it keeps the fingerprint (and receipts) it always had.
            Self::Archive {
                only_finished: true,
            } => json!({"type":"ARCHIVE","onlyFinished":true}),
            Self::Archive {
                only_finished: false,
            } => json!({"type":"ARCHIVE"}),
            Self::Trash => json!({"type":"TRASH"}),
        }
    }
}

fn failure(error: CoreError) -> (String, String) {
    match error {
        CoreError::NotFound => ("not_found".into(), "the Ticket is not available".into()),
        CoreError::Unauthenticated => ("unauthenticated".into(), "sign in again".into()),
        CoreError::Validation(message) => ("validation".into(), message),
        CoreError::Forbidden(message) => ("forbidden".into(), message),
        CoreError::Conflict { code, message, .. }
        | CoreError::Rule { code, message, .. }
        | CoreError::Denied { code, message, .. } => (code.into(), message),
        CoreError::ReauthRequired { .. } => {
            ("reauth_required".into(), "sign in again to continue".into())
        }
        CoreError::MfaRequired => ("mfa_required".into(), "sign in again".into()),
        CoreError::MfaCodeInvalid => ("mfa_code_invalid".into(), "the code is not valid".into()),
        CoreError::RateLimited { .. } => ("rate_limited".into(), "too many attempts".into()),
        CoreError::StorageUnavailable(cause) => {
            tracing::warn!(%cause, "bulk change item: object storage unavailable");
            (
                "storage_unavailable".into(),
                "file storage is temporarily unavailable".into(),
            )
        }
        CoreError::StorageFull(cause) | CoreError::DatabaseFull(cause) => {
            tracing::error!(%cause, "bulk change item: no space left");
            (
                "storage_full".into(),
                "there is no space left to save this".into(),
            )
        }
        CoreError::DbUnavailable(cause) => {
            tracing::warn!(cause, "bulk change item: database unavailable");
            (
                "db_unavailable".into(),
                "the database is temporarily unavailable".into(),
            )
        }
        CoreError::Internal(message) => {
            // What the driver said (it can name a table or a constraint) stays in the log.
            tracing::error!("{message}");
            ("internal".into(), "internal error".into())
        }
    }
}

/// Whether the same request would be refused the same way again. Only such a failure is recorded with the key: what
/// failed for a passing reason is tried again by the next send (PFI-329).
fn lasting(error: &CoreError) -> bool {
    match error {
        CoreError::NotFound
        | CoreError::Validation(_)
        | CoreError::Forbidden(_)
        | CoreError::Rule { .. }
        | CoreError::Denied { .. } => true,
        CoreError::Conflict { code, .. } => *code != "version_conflict",
        _ => false,
    }
}

fn done(ticket_id: Uuid, ticket: &Ticket) -> BulkItemResult {
    BulkItemResult {
        ticket_id,
        key: Some(ticket.key.clone()),
        ok: true,
        code: None,
        message: None,
    }
}

/// The receipt of one item's result.
struct ItemReceipt {
    key: String,
    digest: Vec<u8>,
}

/// The command of one item. Its transaction also records the item as done, so a send that stops at any point leaves
/// either both or neither.
async fn change_one(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    ticket_id: Uuid,
    change: &BulkChange,
    key: &str,
    receipt: &ItemReceipt,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    let current = work::get_ticket(pool, actor_id, ticket_id).await?;
    // The policy, scope and call log of an MCP call were decided for `workspace_id`: a Ticket of
    // another Workspace is not part of this change (and is not revealed as existing).
    if current.workspace_id != workspace_id {
        return Err(CoreError::NotFound);
    }
    let companion = platform::Companion {
        command_key: key.to_owned(),
        workspace: workspace_id,
        actor: actor_id,
        key: receipt.key.clone(),
        kind: "bulk.item",
        digest: receipt.digest.clone(),
        body: serde_json::to_value(done(ticket_id, &current))
            .map_err(|e| CoreError::Internal(e.to_string()))?,
    };
    platform::with_companion(
        companion,
        apply(pool, actor_id, ticket_id, current, change, key),
    )
    .await
}

async fn apply(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    current: Ticket,
    change: &BulkChange,
    key: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    match change {
        BulkChange::Status(status_id) => {
            work::change_status(
                pool,
                actor_id,
                ticket_id,
                current.revision_no,
                *status_id,
                key,
            )
            .await
        }
        BulkChange::Assignee(assignee) => {
            let update = TicketUpdate {
                title: None,
                description: None,
                assignee_id: Some(*assignee),
                priority: None,
                due_on: None,
                label_ids: None,
                parent_id: None,
                type_id: None,
                ..Default::default()
            };
            work::update_ticket(pool, actor_id, ticket_id, current.revision_no, update, key).await
        }
        BulkChange::Priority(priority) => {
            let update = TicketUpdate {
                title: None,
                description: None,
                assignee_id: None,
                priority: Some(priority.clone()),
                due_on: None,
                label_ids: None,
                parent_id: None,
                type_id: None,
                ..Default::default()
            };
            work::update_ticket(pool, actor_id, ticket_id, current.revision_no, update, key).await
        }
        BulkChange::AddLabels(ids) | BulkChange::RemoveLabels(ids) => {
            let mut labels: Vec<Uuid> = current.labels.iter().map(|l| l.id).collect();
            if matches!(change, BulkChange::AddLabels(_)) {
                // A label of a single-choice group takes the place of the Ticket's own label of that group (PFI-169).
                let mut conn = pool.acquire().await?;
                labels = work::label_groups::apply_additions(
                    &mut conn,
                    current.project_id,
                    &labels,
                    ids,
                )
                .await?;
            } else {
                labels.retain(|id| !ids.contains(id));
            }
            let update = TicketUpdate {
                title: None,
                description: None,
                assignee_id: None,
                priority: None,
                due_on: None,
                label_ids: Some(labels),
                parent_id: None,
                type_id: None,
                ..Default::default()
            };
            work::update_ticket(pool, actor_id, ticket_id, current.revision_no, update, key).await
        }
        BulkChange::Sprint(sprint) => {
            planning::assign_sprint(pool, actor_id, ticket_id, *sprint, key).await
        }
        BulkChange::AddMilestones(ids) | BulkChange::RemoveMilestones(ids) => {
            let mut milestones: Vec<Uuid> = current.milestones.iter().map(|m| m.id).collect();
            if matches!(change, BulkChange::AddMilestones(_)) {
                for id in ids {
                    if !milestones.contains(id) {
                        milestones.push(*id);
                    }
                }
            } else {
                milestones.retain(|id| !ids.contains(id));
            }
            planning::set_milestones(pool, actor_id, ticket_id, milestones, key).await
        }
        BulkChange::Archive { only_finished } => {
            let (_, notice) = crate::work::ticket_lifecycle::archive_ticket_checked(
                pool,
                actor_id,
                ticket_id,
                *only_finished,
            )
            .await?;
            Ok((current, notice))
        }
        BulkChange::Trash => {
            let notice =
                crate::work::ticket_lifecycle::trash_ticket(pool, actor_id, ticket_id).await?;
            Ok((current, Some(notice)))
        }
    }
}

/// What an earlier request with the same key recorded for one bulk item, if it has: its success, written with its
/// change, or a lasting refusal. This is not `platform::replay`/`finish`: the receipt is looked up in a transaction of
/// its own that is thrown away when fresh. A receipt for another change is refused (`idempotency_conflict`), as for
/// any command.
async fn recorded_item(
    pool: &PgPool,
    workspace_id: Uuid,
    actor_id: Uuid,
    receipt_key: &str,
    digest: &[u8],
    ticket_id: Uuid,
) -> Result<Option<BulkItemResult>, CoreError> {
    let mut tx = pool.begin().await?;
    let claimed = platform::claim(
        &mut tx,
        workspace_id,
        &platform::actor_key(actor_id),
        receipt_key,
        "bulk.item",
        digest,
    )
    .await;
    // The Ticket of this item was deleted for good since: the item stays answered, the others are not held up.
    if matches!(claimed, Err(CoreError::NotFound)) {
        return Ok(Some(BulkItemResult {
            ticket_id,
            key: None,
            ok: false,
            code: Some("not_found".into()),
            message: Some("not found".into()),
        }));
    }
    match claimed? {
        platform::Claim::Replayed { body, .. } => {
            tx.commit().await?;
            serde_json::from_value::<BulkItemResult>(body)
                .map(Some)
                .map_err(|e| CoreError::Internal(e.to_string()))
        }
        platform::Claim::Fresh => {
            tx.rollback().await?;
            Ok(None)
        }
    }
}

/// [`recorded_item`], waiting a little for a concurrent copy of the request to record it.
async fn await_recorded_item(
    pool: &PgPool,
    workspace_id: Uuid,
    actor_id: Uuid,
    receipt_key: &str,
    digest: &[u8],
    ticket_id: Uuid,
) -> Result<Option<BulkItemResult>, CoreError> {
    for _ in 0..BULK_RECEIPT_WAITS {
        tokio::time::sleep(BULK_RECEIPT_WAIT).await;
        if let Some(item) =
            recorded_item(pool, workspace_id, actor_id, receipt_key, digest, ticket_id).await?
        {
            return Ok(Some(item));
        }
    }
    Ok(None)
}

const BULK_RECEIPT_WAITS: u32 = 40;
const BULK_RECEIPT_WAIT: std::time::Duration = std::time::Duration::from_millis(50);

/// The result of an item that was refused or failed.
fn failed(ticket_id: Uuid, error: CoreError) -> BulkItemResult {
    let (code, message) = failure(error);
    BulkItemResult {
        ticket_id,
        key: None,
        ok: false,
        code: Some(code),
        message: Some(message),
    }
}

/// Records an item's result unless its change did that already, and gives what the item is to be answered with: this
/// result, or what another send of the same request recorded first (the second of two equal trash requests answers
/// `ok`).
async fn record_result(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    receipt: &ItemReceipt,
    result: BulkItemResult,
) -> Result<BulkItemResult, CoreError> {
    let actor = platform::actor_key(actor_id);
    let mut tx = pool.begin().await?;
    let claimed = platform::claim(
        &mut tx,
        workspace_id,
        &actor,
        &receipt.key,
        "bulk.item",
        &receipt.digest,
    )
    .await?;
    let item = match claimed {
        platform::Claim::Fresh => {
            let body =
                serde_json::to_value(&result).map_err(|e| CoreError::Internal(e.to_string()))?;
            platform::complete(&mut tx, workspace_id, &actor, &receipt.key, 200, &body).await?;
            result
        }
        platform::Claim::Replayed { body, .. } => {
            serde_json::from_value(body).map_err(|e| CoreError::Internal(e.to_string()))?
        }
    };
    tx.commit().await?;
    Ok(item)
}

/// Applies one change to up to [`BULK_LIMIT`] Tickets. Each Ticket goes through the same command a
/// single edit uses, in its own transaction, so permissions, Workflow transitions, dependency
/// blocks and revision checks are never bypassed; the result lists every Ticket. A failure on one
/// Ticket never hides or undoes the others: once a Ticket may have been changed, whatever goes wrong is the result of
/// its own item, and the request answers with all of them and their notices.
pub async fn bulk_change(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    ticket_ids: Vec<Uuid>,
    change: BulkChange,
    idem: &str,
) -> Result<(BulkResult, Vec<ChangeNotice>), CoreError> {
    let mut seen = std::collections::HashSet::new();
    let ticket_ids: Vec<Uuid> = ticket_ids
        .into_iter()
        .filter(|id| seen.insert(*id))
        .collect();
    if ticket_ids.is_empty() {
        return Err(CoreError::validation("select at least one Ticket"));
    }
    if ticket_ids.len() > BULK_LIMIT {
        return Err(CoreError::validation(format!(
            "a bulk change accepts at most {BULK_LIMIT} Tickets"
        )));
    }
    {
        let mut conn = pool.acquire().await?;
        crate::access::require_member(&mut conn, workspace_id, actor_id).await?;
        // Two labels of one single-choice group in one request cannot both be added: refuse it whole, before any Ticket
        // changes (PFI-169).
        if let BulkChange::AddLabels(ids) = &change
            && let Some(violation) = work::label_groups::single_violations_any(&mut conn, ids)
                .await?
                .into_iter()
                .next()
        {
            return Err(work::label_groups::single_error(&violation));
        }
    }
    let change_json = change.to_json();
    // Every record is looked at before the first change: a key that stood for another change refuses the whole request
    // while nothing has happened yet.
    let mut planned = Vec::with_capacity(ticket_ids.len());
    for ticket_id in ticket_ids {
        // The record of this item's result.
        let receipt = ItemReceipt {
            key: format!("bulk-item:{idem}:{ticket_id}"),
            digest: platform::fingerprint(
                "bulk.item",
                &json!({"ticketId":ticket_id,"change":change_json}),
            ),
        };
        // A repeated request returns what the first one recorded for this Ticket.
        let recorded = recorded_item(
            pool,
            workspace_id,
            actor_id,
            &receipt.key,
            &receipt.digest,
            ticket_id,
        )
        .await?;
        planned.push((ticket_id, receipt, recorded));
    }
    let mut items = Vec::new();
    let mut notices = Vec::new();
    for (ticket_id, receipt, recorded) in planned {
        if let Some(item) = recorded {
            items.push(item);
            continue;
        }
        // The key of the Ticket's own command.
        let item_key = format!("bulk:{idem}:{ticket_id}");
        let result = change_one(
            pool,
            actor_id,
            workspace_id,
            ticket_id,
            &change,
            &item_key,
            &receipt,
        )
        .await;
        // The same request, sent again while this one runs, changed this Ticket between this one's
        // look at the receipt and its read of the Ticket: the command key is taken with the revision
        // that copy saw, so this one is refused although the Ticket was changed once, as asked. That
        // copy records the item's result right after; this one waits for it and answers with it.
        if matches!(
            &result,
            Err(CoreError::Conflict {
                code: "idempotency_conflict",
                ..
            })
        ) {
            match await_recorded_item(
                pool,
                workspace_id,
                actor_id,
                &receipt.key,
                &receipt.digest,
                ticket_id,
            )
            .await
            {
                Ok(Some(item)) => {
                    items.push(item);
                    continue;
                }
                Ok(None) => {}
                // Another change took the key meanwhile, or it cannot be read now.
                Err(error) => {
                    items.push(failed(ticket_id, error));
                    continue;
                }
            }
        }
        let outcome = match result {
            Ok((ticket, notice)) => {
                notices.extend(notice);
                done(ticket_id, &ticket)
            }
            Err(error) if !lasting(&error) => {
                items.push(failed(ticket_id, error));
                continue;
            }
            Err(error) => failed(ticket_id, error),
        };
        // A refusal is recorded here. A success is there already, unless its command only repeated an earlier one.
        let applied = outcome.ok.then(|| outcome.clone());
        items.push(
            match record_result(pool, actor_id, workspace_id, &receipt, outcome).await {
                Ok(item) => item,
                Err(error) => match applied {
                    // The change is made, whether or not its record could be read or written again.
                    Some(item) if !matches!(error, CoreError::Conflict { .. }) => item,
                    _ => failed(ticket_id, error),
                },
            },
        );
    }
    let succeeded = items.iter().filter(|i| i.ok).count() as i64;
    Ok((
        BulkResult {
            total: items.len() as i64,
            succeeded,
            failed: items.len() as i64 - succeeded,
            items,
        },
        notices,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PFI-313 K5: only what would be answered the same way again is recorded with the key.
    #[test]
    fn only_lasting_failures_are_recorded() {
        for error in [
            CoreError::NotFound,
            CoreError::validation("no"),
            CoreError::forbidden("no"),
            CoreError::conflict("not_finished", "no"),
        ] {
            assert!(lasting(&error), "{error:?}");
        }
        for error in [
            CoreError::conflict("version_conflict", "read again"),
            CoreError::DbUnavailable("lock"),
            CoreError::Internal("x".into()),
            CoreError::StorageUnavailable("x".into()),
            CoreError::Unauthenticated,
        ] {
            assert!(!lasting(&error), "{error:?}");
        }
    }
}
