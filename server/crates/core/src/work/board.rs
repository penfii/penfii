//! The project Board and the Labels, members and Ticket types it is built from.

use penfii_contracts::{
    BoardCard, BoardCards, BoardColumn, ChildSummary, ProjectBoard, ProjectMember, Ticket,
    TicketLabel, TicketType, WorkflowState,
};
use serde::Serialize;
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use super::states::{StateRow, state};
use super::{TICKET_COLUMNS, TICKET_FROM, TicketRow, attach_labels_batch, ticket};
use crate::error::CoreError;
use crate::planning;
use crate::project_role::{
    can_collaborate, can_manage, channel_allowed, channels_allowed, require_project_role,
    workspace_project_roles,
};

/// The Board with whole Tickets, description included, for the readers that hand Tickets out in full (the
/// Project's Ticket list and the MCP Board). It serializes like `ProjectBoard` with `Ticket` in place of
/// `BoardTicket`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullBoard {
    pub project_id: Uuid,
    pub change_seq: i64,
    pub workflow_version: i64,
    pub estimate_unit: String,
    pub can_edit: bool,
    pub can_manage_workflow: bool,
    pub states: Vec<WorkflowState>,
    pub columns: Vec<FullBoardColumn>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullBoardColumn {
    pub id: Uuid,
    pub name: String,
    pub category: String,
    pub position: i32,
    pub state_id: Uuid,
    pub state_ids: Vec<Uuid>,
    pub ticket_count: i64,
    pub wip_limit: Option<i32>,
    pub tickets: Vec<Ticket>,
    /// Mirror placements the viewer may see. Not tickets: no count, limit or total above includes them.
    pub mirror_count: i64,
    pub mirrors: Vec<penfii_contracts::MirrorCard>,
}

impl FullBoard {
    /// Every Ticket the viewer can see, column by column, in Board order.
    pub fn into_tickets(self) -> Vec<Ticket> {
        self.columns
            .into_iter()
            .flat_map(|column| column.tickets)
            .collect()
    }
}

/// The Board as the web app lists it: the same columns, Tickets and counts as `full_board`, without the
/// Ticket descriptions, which are not even read.
pub async fn board(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
) -> Result<ProjectBoard, CoreError> {
    let full = load(pool, project_id, actor_id, false, None).await?;
    Ok(ProjectBoard {
        project_id: full.project_id,
        change_seq: full.change_seq,
        workflow_version: full.workflow_version,
        estimate_unit: full.estimate_unit,
        can_edit: full.can_edit,
        can_manage_workflow: full.can_manage_workflow,
        states: full.states,
        columns: full
            .columns
            .into_iter()
            .map(|column| BoardColumn {
                id: column.id,
                name: column.name,
                category: column.category,
                position: column.position,
                state_id: column.state_id,
                state_ids: column.state_ids,
                ticket_count: column.ticket_count,
                wip_limit: column.wip_limit,
                tickets: column.tickets.into_iter().map(Into::into).collect(),
                mirror_count: column.mirror_count,
                mirrors: column.mirrors,
            })
            .collect(),
    })
}

/// The Board with whole Tickets (see `FullBoard`).
pub async fn full_board(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
) -> Result<FullBoard, CoreError> {
    load(pool, project_id, actor_id, true, None).await
}

/// `full_board` with only the first `per_column` Tickets of each column, and only those read; `ticket_count` still
/// says how many the column holds. With `state_id`, only that column is answered.
pub async fn board_top(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
    per_column: i64,
    state_id: Option<Uuid>,
) -> Result<FullBoard, CoreError> {
    let cut = Cut {
        per_column,
        state_id,
    };
    load(pool, project_id, actor_id, true, Some(cut)).await
}

/// Which part of the Board is read, when it is not all of it.
#[derive(Clone, Copy)]
struct Cut {
    per_column: i64,
    state_id: Option<Uuid>,
}

/// The Tickets on a Project's Board, in the order their cards stand (`$1`: the Project). The Board and the read of single
/// cards share it, so that both say the same about what is there and where.
const ON_BOARD: &str = "LEFT JOIN penfii.project_ticket_order o ON o.ticket_id=t.id
         WHERE t.project_id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL";
const BOARD_ORDER: &str = "ORDER BY o.sort_key NULLS LAST,t.created_at,t.id";

async fn board_states(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<(i64, Vec<WorkflowState>), CoreError> {
    let version: i64 =
        sqlx::query_scalar("SELECT version FROM penfii.workflows WHERE project_id=$1")
            .bind(project_id)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or(CoreError::NotFound)?;
    let states = sqlx::query_as::<_, StateRow>("SELECT id,project_id,name,category,position,is_initial,wip_limit FROM penfii.workflow_statuses WHERE project_id=$1 AND retired_at IS NULL ORDER BY position,id").bind(project_id).fetch_all(&mut *conn).await?.into_iter().map(state).collect();
    Ok((version, states))
}

/// Which of these channels the viewer can read; a Ticket in any other is not on their Board.
async fn readable_channels(
    conn: &mut PgConnection,
    channels: impl Iterator<Item = Option<Uuid>>,
    actor_id: Uuid,
) -> Result<HashSet<Uuid>, CoreError> {
    let asked: Vec<Uuid> = channels
        .flatten()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    channels_allowed(conn, &asked, actor_id).await
}

/// Child counts per parent, from `(parent, status)` of the Tickets this viewer can see.
fn child_summaries(
    states: &[WorkflowState],
    children: impl Iterator<Item = (Option<Uuid>, Uuid)>,
) -> HashMap<Uuid, ChildSummary> {
    let categories: HashMap<Uuid, &str> =
        states.iter().map(|s| (s.id, s.category.as_str())).collect();
    let mut summaries: HashMap<Uuid, ChildSummary> = HashMap::new();
    for (parent_id, status_id) in children {
        let Some(parent_id) = parent_id else {
            continue;
        };
        let summary = summaries.entry(parent_id).or_default();
        summary.total += 1;
        match categories.get(&status_id).copied() {
            Some("DONE") => summary.done += 1,
            Some("CANCELED") => summary.canceled += 1,
            _ => {}
        }
    }
    summaries
}

/// What the cards of a part of the Board show: the card fields, and the child counts over every Ticket of the
/// Project the person sees, on the page or not.
pub(super) async fn describe_cards(
    conn: &mut PgConnection,
    project_id: Uuid,
    actor_id: Uuid,
    tickets: &mut [Ticket],
) -> Result<(), CoreError> {
    attach_card_fields(conn, tickets, actor_id).await?;
    let parents: Vec<Uuid> = tickets.iter().map(|t| t.id).collect();
    if parents.is_empty() {
        return Ok(());
    }
    // Counted in the database: a parent's children are not bounded by the page. As `child_summaries` counts them, a
    // child in a retired State is one of the total and neither done nor canceled.
    let counts: Vec<(Uuid, i64, i64, i64)> = sqlx::query_as(&format!(
        "SELECT t.parent_id, count(*),
                count(*) FILTER (WHERE s.category='DONE' AND s.retired_at IS NULL),
                count(*) FILTER (WHERE s.category='CANCELED' AND s.retired_at IS NULL)
         FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id
         WHERE {} AND t.parent_id=ANY($3) GROUP BY t.parent_id",
        super::ticket_query::seen_on_board()
    ))
    .bind(project_id)
    .bind(actor_id)
    .bind(&parents)
    .fetch_all(&mut *conn)
    .await?;
    for (parent, total, done, canceled) in counts {
        if let Some(item) = tickets.iter_mut().find(|t| t.id == parent) {
            item.child_summary = ChildSummary {
                total,
                done,
                canceled,
            };
        }
    }
    Ok(())
}

/// What a card shows beyond the Ticket's own row.
async fn attach_card_fields(
    conn: &mut PgConnection,
    tickets: &mut [Ticket],
    actor_id: Uuid,
) -> Result<(), CoreError> {
    attach_labels_batch(conn, tickets).await?;
    planning::attach_planning(conn, tickets, actor_id).await?;
    super::attach_planned_ends(conn, tickets).await
}

/// Without the description, an empty document stands in for it so the row type stays the same; it is dropped before
/// anything is returned.
pub(super) fn card_columns() -> String {
    TICKET_COLUMNS.replacen("t.description_md,", "''::text AS description_md,", 1)
}

/// The most Tickets `board_cards` answers about; past that the Board is read as a whole.
pub const MAX_BOARD_CARDS: usize = 50;

#[derive(sqlx::FromRow)]
struct Placed {
    id: Uuid,
    channel_id: Option<Uuid>,
    status_id: Uuid,
    parent_id: Option<Uuid>,
}

/// The cards of these Tickets as the Board lists them now, and of those whose card a change of them can change too:
/// their parents (child counts), their children (the parent they name, and a Sprint they take from it) and the Tickets
/// they block or are blocked by (the dependency counts). A Ticket asked for that the viewer's Board does not hold comes
/// back without a card; the others it does not hold are not named. Mirrors are not Tickets and are not answered.
pub async fn board_cards(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
    ids: &[Uuid],
) -> Result<BoardCards, CoreError> {
    let asked: HashSet<Uuid> = ids.iter().copied().collect();
    if asked.is_empty() || asked.len() > MAX_BOARD_CARDS {
        return Err(CoreError::validation("ids must be 1..50 Tickets"));
    }
    let mut tx = pool.begin().await?;
    // One picture: a card and the place it is given in are read at the same moment.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    require_project_role(&mut tx, project_id, actor_id, false).await?;
    let (workflow_version, states) = board_states(&mut tx, project_id).await?;
    let mut placed = sqlx::query_as::<_, Placed>(&format!(
        "SELECT t.id,t.channel_id,t.status_id,t.parent_id FROM penfii.tickets t {ON_BOARD} {BOARD_ORDER}"
    ))
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    let readable =
        readable_channels(&mut tx, placed.iter().map(|p| p.channel_id), actor_id).await?;
    placed.retain(|p| p.channel_id.is_none_or(|id| readable.contains(&id)));

    let asked_list: Vec<Uuid> = asked.iter().copied().collect();
    let mut wanted = asked.clone();
    for ticket in &placed {
        if asked.contains(&ticket.id) {
            wanted.extend(ticket.parent_id);
        }
        if ticket
            .parent_id
            .is_some_and(|parent| asked.contains(&parent))
        {
            wanted.insert(ticket.id);
        }
    }
    let linked: Vec<Uuid> = sqlx::query_scalar(
        "SELECT successor_id FROM penfii.ticket_dependencies WHERE kind='BLOCKS' AND predecessor_id=ANY($1)
         UNION SELECT predecessor_id FROM penfii.ticket_dependencies WHERE kind='BLOCKS' AND successor_id=ANY($1)",
    )
    .bind(&asked_list)
    .fetch_all(&mut *tx)
    .await?;
    wanted.extend(linked);

    // The card above each wanted one in its column, over every card the viewer's Board holds.
    let mut last_in: HashMap<Uuid, Uuid> = HashMap::new();
    let mut places: Vec<(Uuid, Option<Uuid>)> = Vec::new();
    for ticket in &placed {
        let above = last_in.insert(ticket.status_id, ticket.id);
        // A Ticket in a retired state is in no column.
        if wanted.contains(&ticket.id) && states.iter().any(|s| s.id == ticket.status_id) {
            places.push((ticket.id, above));
        }
    }
    let shown: Vec<Uuid> = places.iter().map(|(id, _)| *id).collect();
    let rows = sqlx::query_as::<_, TicketRow>(&format!(
        "SELECT {} FROM {TICKET_FROM} WHERE t.project_id=$1 AND t.id=ANY($2)",
        card_columns()
    ))
    .bind(project_id)
    .bind(&shown)
    .fetch_all(&mut *tx)
    .await?;
    let mut tickets = rows.into_iter().map(ticket).collect::<Vec<_>>();
    attach_card_fields(&mut tx, &mut tickets, actor_id).await?;
    let mut summaries = child_summaries(&states, placed.iter().map(|p| (p.parent_id, p.status_id)));
    let mut by_id: HashMap<Uuid, Ticket> = tickets
        .into_iter()
        .map(|mut item| {
            if let Some(summary) = summaries.remove(&item.id) {
                item.child_summary = summary;
            }
            (item.id, item)
        })
        .collect();
    tx.commit().await?;
    let mut cards: Vec<BoardCard> = places
        .into_iter()
        .filter_map(|(id, after_id)| {
            by_id.remove(&id).map(|item| BoardCard {
                id,
                ticket: Some(item.into()),
                after_id,
            })
        })
        .collect();
    let held: HashSet<Uuid> = cards.iter().map(|card| card.id).collect();
    cards.extend(
        asked_list
            .into_iter()
            .filter(|id| !held.contains(id))
            .map(|id| BoardCard {
                id,
                ticket: None,
                after_id: None,
            }),
    );
    Ok(BoardCards {
        project_id,
        workflow_version,
        cards,
    })
}

async fn load(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
    with_description: bool,
    cut: Option<Cut>,
) -> Result<FullBoard, CoreError> {
    let mut conn = pool.acquire().await?;
    // Only descriptions hide links behind the instance key; the card board needs none.
    if with_description {
        crate::db::make_instance_key(&mut conn).await;
    }
    // One picture: whoever goes on from `change_seq` gets every change that the cards do not show yet.
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (_, role) = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let (workflow_version, states) = board_states(&mut tx, project_id).await?;
    let columns = if with_description {
        TICKET_COLUMNS.to_owned()
    } else {
        card_columns()
    };
    // How many Tickets each column holds, when only some of them are read.
    let mut counts: HashMap<Uuid, i64> = HashMap::new();
    let mut tickets = match cut {
        None => {
            let rows = sqlx::query_as::<_, TicketRow>(&format!(
                "SELECT {columns} FROM {TICKET_FROM} {ON_BOARD} {BOARD_ORDER}"
            ))
            .bind(project_id)
            .fetch_all(&mut *tx)
            .await?;
            let mut tickets = rows.into_iter().map(ticket).collect::<Vec<_>>();
            let readable =
                readable_channels(&mut tx, tickets.iter().map(|t| t.channel_id), actor_id).await?;
            tickets.retain(|item| item.channel_id.is_none_or(|id| readable.contains(&id)));
            tickets
        }
        Some(cut) => {
            let rows: Vec<(Uuid, Uuid, i64)> = sqlx::query_as(&format!(
                "SELECT id, status_id, total FROM (
                     SELECT t.id, t.status_id, t.created_at, o.sort_key,
                            count(*) OVER (PARTITION BY t.status_id) AS total,
                            row_number() OVER (PARTITION BY t.status_id
                                               ORDER BY o.sort_key NULLS LAST,t.created_at,t.id) AS place
                     FROM penfii.tickets t
                     JOIN penfii.workflow_statuses s ON s.id=t.status_id AND s.retired_at IS NULL
                     LEFT JOIN penfii.project_ticket_order o ON o.ticket_id=t.id
                     WHERE {seen} AND ($3::uuid IS NULL OR t.status_id=$3)
                 ) x WHERE place <= $4
                 ORDER BY sort_key NULLS LAST, created_at, id",
                seen = super::ticket_query::seen_on_board(),
            ))
            .bind(project_id)
            .bind(actor_id)
            .bind(cut.state_id)
            .bind(cut.per_column)
            .fetch_all(&mut *tx)
            .await?;
            counts.extend(rows.iter().map(|&(_, status, total)| (status, total)));
            let ids: Vec<Uuid> = rows.iter().map(|row| row.0).collect();
            super::ticket_query::tickets_in_order(&mut tx, &columns, &ids).await?
        }
    };
    // Whole Tickets are read as a single Ticket is: each description masked for this reader (CONTRACT section 4).
    if with_description {
        for item in &mut tickets {
            super::tickets::project_ticket(&mut tx, actor_id, item).await?;
        }
    }
    if cut.is_some() {
        describe_cards(&mut tx, project_id, actor_id, &mut tickets).await?;
    } else {
        attach_card_fields(&mut tx, &mut tickets, actor_id).await?;
        // Child counts come from the tickets this viewer can already see.
        let mut summaries =
            child_summaries(&states, tickets.iter().map(|t| (t.parent_id, t.status_id)));
        for item in &mut tickets {
            if let Some(summary) = summaries.remove(&item.id) {
                item.child_summary = summary;
            }
        }
    }
    let only = cut.and_then(|cut| cut.state_id);
    let mut mirror_cards =
        super::mirror::board_cards(&mut tx, actor_id, project_id, &role, with_description, only)
            .await?;
    let columns = states
        .iter()
        .filter(|s| only.is_none_or(|id| s.id == id))
        .map(|s| {
            let mirrors = mirror_cards.remove(&s.id).unwrap_or_default();
            let in_column: Vec<Ticket> = tickets
                .iter()
                .filter(|t| t.status_id == s.id)
                .cloned()
                .collect();
            FullBoardColumn {
                id: s.id,
                name: s.name.clone(),
                category: s.category.clone(),
                position: s.position,
                state_id: s.id,
                state_ids: vec![s.id],
                ticket_count: match cut {
                    Some(_) => counts.get(&s.id).copied().unwrap_or(0),
                    None => in_column.len() as i64,
                },
                wip_limit: s.wip_limit,
                tickets: in_column,
                mirror_count: mirrors.len() as i64,
                mirrors,
            }
        })
        .collect();
    let estimate_unit: String =
        sqlx::query_scalar("SELECT estimate_unit FROM penfii.projects WHERE id=$1")
            .bind(project_id)
            .fetch_one(&mut *tx)
            .await?;
    // An archived Project is read-only for everyone: the Board says so, whatever the person's role is.
    let writable = crate::project_role::project_takes_writes(&mut tx, project_id).await?;
    let change_seq = super::project_feed_head(&mut *tx, project_id).await?;
    tx.commit().await?;
    Ok(FullBoard {
        project_id,
        change_seq,
        workflow_version,
        estimate_unit,
        can_edit: writable && can_collaborate(&role),
        can_manage_workflow: writable && can_manage(&role),
        states,
        columns,
    })
}

/// Which of `changes` (a Ticket and the kind of its change) `actor` may be told about on the Project's Board, in their
/// order: they take part in the Project (otherwise `NotFound`: the socket closes) and can read the Ticket's channel, if it
/// has one. The Ticket's own state does not matter, so a Ticket that was just archived, trashed or purged is still
/// announced to the people who could see it. A few small statements however many changes there are; it never loads the
/// Board.
/// A Ticket that is no longer in this Project: its own `ticket.moved_out` row is told to everyone who reads the
/// Project (the card leaves their Board). Any other row about it (a Mirror placed back here) is told only to who may
/// read the Ticket where it is now: a role in its Project and its channel gate.
/// Unknown Ticket: not visible.
pub async fn ticket_changes_visible(
    pool: &PgPool,
    project_id: Uuid,
    changes: &[(Uuid, &str)],
    actor_id: Uuid,
) -> Result<Vec<bool>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    ticket_changes_visible_in(&mut conn, project_id, changes, actor_id).await
}

/// [`ticket_changes_visible`] inside the caller's snapshot.
pub(crate) async fn ticket_changes_visible_in(
    conn: &mut PgConnection,
    project_id: Uuid,
    changes: &[(Uuid, &str)],
    actor_id: Uuid,
) -> Result<Vec<bool>, CoreError> {
    let (workspace_id, _) = require_project_role(conn, project_id, actor_id, false).await?;
    let asked: HashSet<Uuid> = changes.iter().map(|(ticket_id, _)| *ticket_id).collect();
    let asked: Vec<Uuid> = asked.into_iter().collect();
    let tickets: Vec<(Uuid, Uuid, Option<Uuid>)> =
        sqlx::query_as("SELECT id, project_id, channel_id FROM penfii.tickets WHERE id=ANY($1)")
            .bind(&asked)
            .fetch_all(&mut *conn)
            .await?;
    let channels: HashSet<Uuid> = tickets.iter().filter_map(|t| t.2).collect();
    let channels = if channels.is_empty() {
        channels
    } else {
        let channels: Vec<Uuid> = channels.into_iter().collect();
        channels_allowed(conn, &channels, actor_id).await?
    };
    let elsewhere: Vec<Uuid> = tickets
        .iter()
        .filter(|(_, home, _)| *home != project_id)
        .map(|(id, _, _)| *id)
        .collect();
    let (roles, left) = if elsewhere.is_empty() {
        (HashMap::new(), HashSet::new())
    } else {
        // A Ticket never leaves its Workspace, and neither does a Mirror of it.
        let left: Vec<Uuid> = sqlx::query_scalar(
            "SELECT DISTINCT ticket_id FROM penfii.project_ticket_changes
             WHERE project_id=$1 AND ticket_id=ANY($2) AND change_kind='ticket.moved_out'",
        )
        .bind(project_id)
        .bind(&elsewhere)
        .fetch_all(&mut *conn)
        .await?;
        // Who may see a Ticket that left does not depend on where it is now.
        let elsewhere: HashSet<Uuid> = elsewhere.into_iter().collect();
        let asks_there = changes
            .iter()
            .any(|(id, kind)| *kind != "ticket.moved_out" && elsewhere.contains(id));
        let roles = if asks_there {
            workspace_project_roles(conn, workspace_id, actor_id).await?
        } else {
            HashMap::new()
        };
        (roles, left.into_iter().collect())
    };
    let tickets: HashMap<Uuid, (Uuid, Option<Uuid>)> = tickets
        .into_iter()
        .map(|(id, home, channel_id)| (id, (home, channel_id)))
        .collect();
    Ok(changes
        .iter()
        .map(|(ticket_id, change_kind)| {
            let Some((home, channel_id)) = tickets.get(ticket_id) else {
                return false;
            };
            if *home != project_id && *change_kind == "ticket.moved_out" {
                return left.contains(ticket_id);
            }
            (*home == project_id || roles.contains_key(home))
                && channel_id.is_none_or(|id| channels.contains(&id))
        })
        .collect())
}

/// [`ticket_changes_visible`] for one change.
pub async fn ticket_change_visible(
    pool: &PgPool,
    project_id: Uuid,
    ticket_id: Uuid,
    change_kind: &str,
    actor_id: Uuid,
) -> Result<bool, CoreError> {
    let visible =
        ticket_changes_visible(pool, project_id, &[(ticket_id, change_kind)], actor_id).await?;
    Ok(visible == [true])
}

/// The Project a Ticket is in, when `actor` may read it: the Project role and the Ticket's channel gate, as
/// `get_ticket` checks them. `live_only` leaves a trashed or purged Ticket out (what a read answers); without it
/// the Ticket's own state does not matter (what a notice about it may be told to, as `ticket_change_visible`).
/// `None` is "not visible": no such Ticket, no role, or a channel the person cannot read.
async fn readable_home(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    actor_id: Uuid,
    live_only: bool,
) -> Result<Option<Uuid>, CoreError> {
    let sql = if live_only {
        "SELECT project_id, channel_id FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL"
    } else {
        "SELECT project_id, channel_id FROM penfii.tickets WHERE id=$1"
    };
    let row: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(sql)
        .bind(ticket_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((home, channel_id)) = row else {
        return Ok(None);
    };
    match require_project_role(conn, home, actor_id, false).await {
        Ok(_) => {}
        Err(CoreError::NotFound | CoreError::Forbidden(_)) => return Ok(None),
        Err(other) => return Err(other),
    }
    Ok(channel_allowed(conn, channel_id, actor_id)
        .await?
        .then_some(home))
}

/// The Project of a live Ticket that `actor` may read (`NotFound` otherwise): the check `get_ticket` makes, without
/// loading the Ticket.
pub async fn ticket_readable(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Uuid, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    readable_home(&mut conn, ticket_id, actor_id, true)
        .await?
        .ok_or(CoreError::NotFound)
}

/// Whether a change of one Ticket may be told to `actor` (see `readable_home`), whatever the Ticket's state:
/// a trashed Ticket is still announced to who could see it. The Project the Ticket is in now, or `None`.
pub async fn ticket_announceable(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Option<Uuid>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    readable_home(&mut conn, ticket_id, actor_id, false).await
}

/// Whether `actor` still takes part in the Project (`NotFound` otherwise), for a notice about the Project as a
/// whole. Reads one or two rows.
pub async fn project_readable(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    require_project_role(&mut conn, project_id, actor_id, false).await?;
    Ok(())
}

pub async fn project_labels(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<TicketLabel>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let _ = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let rows = sqlx::query("SELECT id,name,color,group_id FROM penfii.labels WHERE project_id=$1 AND retired_at IS NULL ORDER BY name,id")
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await?;
    let labels = rows
        .into_iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(TicketLabel {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                color: row.try_get("color")?,
                group_id: row.try_get("group_id")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    tx.commit().await?;
    Ok(labels)
}

pub async fn create_project_label(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    name: &str,
    color: Option<String>,
) -> Result<TicketLabel, CoreError> {
    create_project_label_keyed(pool, actor_id, project_id, name, color, None).await
}

/// [`create_project_label`] with an optional idempotency key: a retry returns the label that was made, the same key
/// with another request is `idempotency_conflict`; the receipt is written in the label's transaction.
pub async fn create_project_label_keyed(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    name: &str,
    color: Option<String>,
    idempotency_key: Option<&str>,
) -> Result<TicketLabel, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 50 {
        return Err(CoreError::validation("label name must be 1..50 characters"));
    }
    let mut tx = pool.begin().await?;
    let (workspace, _) = require_project_role(&mut tx, project_id, actor_id, true).await?;
    if let Some(key) = idempotency_key
        && let Some(done) = crate::platform::replay::<TicketLabel>(
            &mut tx,
            workspace,
            actor_id,
            key,
            "label.create",
            &serde_json::json!({"projectId": project_id, "name": name, "color": color}),
        )
        .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    let id = Uuid::new_v4();
    let row = sqlx::query("INSERT INTO penfii.labels(id,project_id,name,color) VALUES($1,$2,$3,$4) RETURNING id,name,color")
        .bind(id).bind(project_id).bind(name).bind(color)
        .fetch_one(&mut *tx).await?;
    let label = TicketLabel {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        color: row.try_get("color")?,
        group_id: None,
    };
    crate::audit::audit(
        &mut tx,
        workspace,
        Some(actor_id),
        "label.created",
        "PROJECT",
        project_id,
        serde_json::json!({"labelId": label.id}),
    )
    .await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace, actor_id, key, 201, &label).await?;
    }
    tx.commit().await?;
    Ok(label)
}

pub async fn project_members(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<ProjectMember>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (workspace, _) = require_project_role(&mut tx, project_id, actor_id, false).await?;
    // The people work can be given to: the Project's participants.
    let rows = sqlx::query("SELECT u.id,u.display_name FROM penfii.workspace_members wm JOIN penfii.users u ON u.id=wm.user_id WHERE wm.workspace_id=$1 AND wm.state='ACTIVE' AND penfii.in_share_scope($2,NULL,u.id) ORDER BY u.display_name,u.id")
        .bind(workspace)
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(rows
        .into_iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(ProjectMember {
                user_id: row.try_get("id")?,
                display_name: row.try_get("display_name")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?)
}

pub async fn project_ticket_types(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<TicketType>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let _ = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let rows = sqlx::query("SELECT id,name,color FROM penfii.ticket_types WHERE project_id=$1 AND retired_at IS NULL ORDER BY name,id")
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(rows
        .into_iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(TicketType {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                color: row.try_get("color")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?)
}
