//! The one way a page of a list of Tickets is read (PFI-313 K1): PostgreSQL decides in one statement who may see a
//! row, which rows match, their order, the count and where the page ends. Only the rows of the page are then read
//! and described. Nothing is kept between requests.

pub(crate) use super::ticket_lists::ticket_channel_readable;
use super::{TICKET_FROM, TicketRow, ticket};
use crate::error::CoreError;
use crate::project_role::require_project_role;
use chrono::{DateTime, Datelike, Utc};
use penfii_contracts::{BoardTicket, Ticket};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

/// The Tickets of Project `$1` that the person `$2` sees on its Board, as a condition on `penfii.tickets t`: live,
/// and made in no channel or in one the person may read. Their role in the Project is checked beside it.
pub(super) fn seen_on_board() -> String {
    format!(
        "t.project_id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL AND {}",
        ticket_channel_readable()
    )
}

/// The Tickets of these ids, in the order of the ids.
pub(crate) async fn tickets_in_order(
    conn: &mut PgConnection,
    columns: &str,
    ids: &[Uuid],
) -> Result<Vec<Ticket>, CoreError> {
    Ok(sqlx::query_as::<_, TicketRow>(&format!(
        "SELECT {columns} FROM {TICKET_FROM} WHERE t.id=ANY($1) ORDER BY array_position($1, t.id)"
    ))
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .map(ticket)
    .collect())
}

/// A cursor: what it was made for, and the sort values of the last row of its page.
#[derive(Serialize, Deserialize)]
struct Cursor<P> {
    q: String,
    p: P,
}

/// Names the list a cursor belongs to: its kind and every argument that changes which rows it holds or their order.
pub(crate) fn list_name(arguments: &impl Serialize) -> String {
    let text = serde_json::to_string(arguments).unwrap_or_default();
    hex::encode(&Sha256::digest(text.as_bytes())[..8])
}

/// Hex-encoded JSON; opaque to clients.
pub(crate) fn encode_cursor<P: Serialize>(list: &str, position: P) -> String {
    let cursor = Cursor {
        q: list.to_owned(),
        p: position,
    };
    hex::encode(serde_json::to_string(&cursor).unwrap_or_default())
}

/// Whether PostgreSQL takes the sort key and the time of a position: a finite number written without an exponent, and
/// a year of four digits.
pub(crate) fn readable_position(key: &str, at: DateTime<Utc>) -> bool {
    key.parse::<f64>().is_ok_and(f64::is_finite)
        && !key.contains(['e', 'E'])
        && (0..=9999).contains(&at.year())
}

/// A cursor that does not decode, that another list made or whose values `readable` refuses is refused: never an empty
/// page.
pub(crate) fn decode_cursor<P: DeserializeOwned>(
    list: &str,
    cursor: Option<&str>,
    readable: impl Fn(&P) -> bool,
) -> Result<Option<P>, CoreError> {
    let Some(cursor) = cursor.filter(|c| !c.is_empty()) else {
        return Ok(None);
    };
    hex::decode(cursor)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Cursor<P>>(&bytes).ok())
        .filter(|cursor| cursor.q == list && readable(&cursor.p))
        .map(|cursor| Some(cursor.p))
        .ok_or_else(|| {
            CoreError::validation("cursor is not valid for this list; start again without it")
        })
}

/// Which Tickets of a Project's Board are asked for. Empty fields do not narrow.
#[derive(Debug, Clone, Default, Serialize)]
pub struct TicketFilter {
    pub status_id: Option<Uuid>,
    pub assignee_id: Option<Uuid>,
    /// Only the direct children of this Ticket.
    pub parent_id: Option<Uuid>,
    pub label_id: Option<Uuid>,
    pub priority: Option<String>,
    pub hierarchy_kind: Option<String>,
    /// Part of the title or key, ignoring case.
    pub text: Option<String>,
}

pub struct TicketPage {
    pub tickets: Vec<BoardTicket>,
    /// Every Ticket that matches and that the person may see, not only this page.
    pub total: i64,
    pub next_cursor: Option<String>,
}

/// The sort values of a row of `ticket_page`: the State's column, then the card's place in it.
type BoardPosition = (i32, Uuid, bool, String, DateTime<Utc>, Uuid);

/// A page of the Tickets on a Project's Board, column by column in the order the cards stand. Each page is one
/// snapshot; between pages a Ticket that moved can come again or be missed.
pub async fn ticket_page(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
    filter: &TicketFilter,
    limit: i64,
    cursor: Option<&str>,
) -> Result<TicketPage, CoreError> {
    let list = list_name(&("tickets", project_id, filter));
    let after: Option<BoardPosition> = decode_cursor(&list, cursor, |p: &BoardPosition| {
        readable_position(&p.3, p.4)
    })?;
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    require_project_role(&mut tx, project_id, actor_id, false).await?;
    let after_column = after.as_ref().map(|p| p.0);
    let rows = sqlx::query(&format!(
        "WITH found AS MATERIALIZED (
             SELECT t.id, s.position AS p1, s.id AS p2, (o.sort_key IS NULL) AS p3, COALESCE(o.sort_key,0) AS p4,
                    t.created_at AS p5
             FROM penfii.tickets t
             JOIN penfii.workflow_statuses s ON s.id=t.status_id AND s.project_id=$1 AND s.retired_at IS NULL
             LEFT JOIN penfii.project_ticket_order o ON o.ticket_id=t.id
             WHERE {seen}
               AND ($3::uuid IS NULL OR t.status_id=$3)
               AND ($4::uuid IS NULL OR t.assignee_id=$4)
               AND ($5::uuid IS NULL OR t.parent_id=$5)
               AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM penfii.ticket_labels tl
                    JOIN penfii.labels l ON l.id=tl.label_id AND l.retired_at IS NULL
                    WHERE tl.ticket_id=t.id AND tl.label_id=$6))
               AND ($7::text IS NULL OR t.priority=$7)
               AND ($8::text IS NULL OR t.hierarchy_kind=$8)
               AND ($9::text IS NULL OR strpos(lower(t.title), lower($9))>0 OR strpos(lower(t.public_key), lower($9))>0)
         ), page AS (
             SELECT * FROM found
             WHERE $10::int IS NULL OR (p1,p2,p3,p4,p5,id) > ($10,$11,$12,$13::numeric,$14,$15)
             ORDER BY p1,p2,p3,p4,p5,id LIMIT $16
         )
         SELECT c.total, page.id, page.p1, page.p2, page.p3, page.p4::text AS p4, page.p5
         FROM (SELECT count(*) AS total FROM found) c LEFT JOIN page ON true
         ORDER BY page.p1,page.p2,page.p3,page.p4,page.p5,page.id",
        seen = seen_on_board(),
    ))
    .bind(project_id)
    .bind(actor_id)
    .bind(filter.status_id)
    .bind(filter.assignee_id)
    .bind(filter.parent_id)
    .bind(filter.label_id)
    .bind(&filter.priority)
    .bind(&filter.hierarchy_kind)
    .bind(&filter.text)
    .bind(after_column)
    .bind(after.as_ref().map(|p| p.1))
    .bind(after.as_ref().map(|p| p.2))
    .bind(after.as_ref().map(|p| p.3.as_str()))
    .bind(after.as_ref().map(|p| p.4))
    .bind(after.as_ref().map(|p| p.5))
    // One more than the page says whether another follows.
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let total: i64 = rows.first().map_or(Ok(0), |row| row.try_get("total"))?;
    let mut positions: Vec<BoardPosition> = Vec::new();
    for row in &rows {
        let Some(id) = row.try_get::<Option<Uuid>, _>("id")? else {
            continue;
        };
        positions.push((
            row.try_get("p1")?,
            row.try_get("p2")?,
            row.try_get("p3")?,
            row.try_get("p4")?,
            row.try_get("p5")?,
            id,
        ));
    }
    let more = positions.len() as i64 > limit;
    positions.truncate(limit as usize);
    let ids: Vec<Uuid> = positions.iter().map(|p| p.5).collect();
    let next_cursor = more
        .then(|| positions.pop())
        .flatten()
        .map(|last| encode_cursor(&list, last));
    let mut tickets = tickets_in_order(&mut tx, &super::board::card_columns(), &ids).await?;
    super::board::describe_cards(&mut tx, project_id, actor_id, &mut tickets).await?;
    tx.commit().await?;
    Ok(TicketPage {
        tickets: tickets.into_iter().map(Into::into).collect(),
        total,
        next_cursor,
    })
}
