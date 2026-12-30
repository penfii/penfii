//! The pages of the Ticket archive and trash, of a Project and of the Workspace.

use super::ticket_lifecycle::{purge_at, trash_retention_days};
use crate::error::CoreError;
use crate::project_role;
use chrono::{DateTime, Utc};
use penfii_contracts::{ArchivePage, ArchivedTicket, TrashPage, TrashedTicket};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

/// What a page of the archive or the trash is asked for. Every field is optional; empty text counts as none.
#[derive(Debug, Clone, Default)]
pub struct TicketListQuery {
    /// Part of the key or title, ignoring case.
    pub text: Option<String>,
    /// Archive only: `EPIC`, `TASK` or `SUBTASK`.
    pub kind: Option<String>,
    /// Trash only: `true` for the Tickets that were also archived, `false` for the others.
    pub archived: Option<bool>,
    /// Archive: `recent` (default), `oldest` or `key`. Trash: `recent` (default), `purge` or `key`.
    pub sort: Option<String>,
    /// From the `nextCursor` of the previous page with the same sort.
    pub cursor: Option<String>,
    /// 1 to [`LIST_PAGE_MAX`]; [`LIST_PAGE_MAX`] when left out, so a call without parameters gets what it got
    /// before (the newest 500) and can go on with `nextCursor`.
    pub limit: Option<i64>,
    /// The Workspace lists only: read this one Project (one the person administers; any other reads nothing).
    pub project_id: Option<Uuid>,
}

/// The largest page of the archive or the trash.
pub const LIST_PAGE_MAX: i64 = 500;

/// Where a page ends, by the sort it was read in. `Key` holds the key's prefix and its number as text.
enum Position {
    At(DateTime<Utc>, Uuid),
    Key(String, String, Uuid),
}

/// A cursor is the sort and the position of the page's last row, as hex-encoded JSON. It is opaque to clients;
/// a cursor that does not decode, or that was made for another sort, is a validation error and never an empty page.
fn encode_list_cursor(sort: &str, position: &Position) -> String {
    let value = match position {
        Position::At(at, id) => json!([
            sort,
            at.to_rfc3339_opts(chrono::SecondsFormat::Micros, true),
            id
        ]),
        Position::Key(prefix, number, id) => json!([sort, prefix, number, id]),
    };
    hex::encode(value.to_string())
}

fn decode_list_cursor(sort: &str, cursor: &str) -> Result<Position, CoreError> {
    let invalid = || CoreError::validation("invalid cursor");
    let bytes = hex::decode(cursor).map_err(|_| invalid())?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let parts = value.as_array().ok_or_else(invalid)?;
    let text = |index: usize| parts.get(index).and_then(Value::as_str).ok_or_else(invalid);
    if text(0)? != sort {
        return Err(invalid());
    }
    let id = |index: usize| Uuid::parse_str(text(index)?).map_err(|_| invalid());
    match (sort, parts.len()) {
        ("key", 4) => {
            let number = text(2)?;
            if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid());
            }
            Ok(Position::Key(
                text(1)?.to_owned(),
                number.to_owned(),
                id(3)?,
            ))
        }
        (_, 3) if sort != "key" => {
            let at = DateTime::parse_from_rfc3339(text(1)?)
                .map_err(|_| invalid())?
                .with_timezone(&Utc);
            Ok(Position::At(at, id(2)?))
        }
        _ => Err(invalid()),
    }
}

/// `%text%` for ILIKE with `\`, `%` and `_` taken literally; none for empty text.
fn contains_pattern(text: Option<&str>) -> Option<String> {
    let text = text.map(str::trim).filter(|text| !text.is_empty())?;
    let mut pattern = String::with_capacity(text.len() + 2);
    pattern.push('%');
    for c in text.chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    Some(pattern)
}

/// A Key as `PREFIX-123`: the prefix (compared byte by byte) and the number (compared as a number), so `PEN-12`
/// comes after `PEN-9`. A key without a number sorts by its whole text with the number 0.
const KEY_PREFIX: &str =
    "(COALESCE(substring(t.public_key from '^(.*)-[0-9]+$'), t.public_key) COLLATE \"C\")";
const KEY_NUMBER: &str = "COALESCE(substring(t.public_key from '-([0-9]+)$')::numeric, 0)";

/// The Ticket's origin channel, if any, is one the person (`$2`) may read: the rule of
/// `project_role::channel_allowed`, as a condition on `penfii.tickets t`, so a list filters in SQL.
pub(crate) fn ticket_channel_readable() -> String {
    format!(
        "(t.channel_id IS NULL OR EXISTS (
            SELECT 1 FROM penfii.channels ch
            JOIN penfii.conversations c ON c.id = ch.id AND c.kind = 'CHANNEL'
            JOIN penfii.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
            LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
            WHERE ch.id = t.channel_id AND COALESCE({}, false)))",
        crate::access::CHANNEL_ACCESS
    )
}

fn sort_of(sort: Option<&str>, allowed: [&'static str; 3]) -> Result<&'static str, CoreError> {
    match sort.map(str::trim).filter(|sort| !sort.is_empty()) {
        None => Ok(allowed[0]),
        Some(sort) => allowed
            .into_iter()
            .find(|item| *item == sort)
            .ok_or_else(|| CoreError::validation("unknown sort")),
    }
}

/// The ORDER BY and the "after the cursor" condition of one sort over the column `at` (the archive or trash time).
/// The cursor's parts are `$5` (time or key prefix), `$6` (key number) and `$7` (id).
fn order_and_after(sort: &str, at: &str) -> (String, String) {
    match sort {
        "key" => (
            format!("{KEY_PREFIX}, {KEY_NUMBER}, t.id"),
            format!(
                "({KEY_PREFIX}, {KEY_NUMBER}, t.id) > ($5::text COLLATE \"C\", $6::numeric, $7::uuid)"
            ),
        ),
        "oldest" | "purge" => (
            format!("t.{at}, t.id"),
            format!("(t.{at}, t.id) > ($5::timestamptz, $7::uuid)"),
        ),
        _ => (
            format!("t.{at} DESC, t.id DESC"),
            format!("(t.{at}, t.id) < ($5::timestamptz, $7::uuid)"),
        ),
    }
}

/// The cursor's parts as `$5`, `$6`, `$7` (all null for the first page).
type CursorBinds = (Option<String>, Option<String>, Option<Uuid>);

fn cursor_binds(sort: &str, cursor: Option<&str>) -> Result<CursorBinds, CoreError> {
    match cursor.map(str::trim).filter(|cursor| !cursor.is_empty()) {
        None => Ok((None, None, None)),
        Some(cursor) => Ok(match decode_list_cursor(sort, cursor)? {
            Position::At(at, id) => (
                Some(at.to_rfc3339_opts(chrono::SecondsFormat::Micros, true)),
                None,
                Some(id),
            ),
            Position::Key(prefix, number, id) => (Some(prefix), Some(number), Some(id)),
        }),
    }
}

/// The Project's archived Tickets, a page at a time, for anyone who can read the Project. A Ticket in a private
/// channel the reader cannot see is left out before anything is counted, sorted or paged, so it never shows in a
/// page or a count. `total` counts every archived Ticket the reader may see, `matched` those that also match the
/// text and kind.
pub async fn list_archived(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
    query: &TicketListQuery,
) -> Result<ArchivePage, CoreError> {
    archived_page(pool, actor, ListScope::Project(project_id), query).await
}

/// What a list of Tickets reads: one Project, or every Project of a Workspace that the person administers (the Workspace
/// screen of the archive and the trash, PFI-194). A Project in the trash is not read; its Tickets come back with it.
#[derive(Debug, Clone, Copy)]
pub enum ListScope {
    Project(Uuid),
    Workspace(Uuid),
}

/// The Projects a list reads, resolved inside the list's own transaction, so the rows and the roles are one snapshot.
/// `admin` is whether the list is the admin's (the trash and the Workspace lists) or a reader's (a Project's archive).
async fn scope_projects(
    conn: &mut PgConnection,
    actor: Uuid,
    scope: ListScope,
    admin: bool,
    only: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    match scope {
        ListScope::Project(project_id) => {
            if admin {
                project_role::require_project_admin(conn, project_id, actor).await?;
            } else {
                project_role::require_project_role(conn, project_id, actor, false).await?;
            }
            Ok(vec![project_id])
        }
        ListScope::Workspace(workspace_id) => {
            crate::access::require_member(conn, workspace_id, actor).await?;
            let roles = project_role::workspace_project_roles(conn, workspace_id, actor).await?;
            let mut ids: Vec<Uuid> = roles
                .into_iter()
                .filter(|(_, role)| project_role::can_manage(role))
                .map(|(id, _)| id)
                .filter(|id| only.is_none_or(|only| only == *id))
                .collect();
            ids.sort();
            Ok(ids)
        }
    }
}

async fn archived_page(
    pool: &PgPool,
    actor: Uuid,
    scope: ListScope,
    query: &TicketListQuery,
) -> Result<ArchivePage, CoreError> {
    let sort = sort_of(query.sort.as_deref(), ["recent", "oldest", "key"])?;
    let kind = match query
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
    {
        None => None,
        Some(kind @ ("EPIC" | "TASK" | "SUBTASK")) => Some(kind.to_owned()),
        Some(_) => return Err(CoreError::validation("unknown kind")),
    };
    let limit = crate::paging::require_limit(
        query.limit,
        LIST_PAGE_MAX,
        LIST_PAGE_MAX,
        "limit must be between 1 and 500",
    )?;
    let (after_a, after_b, after_id) = cursor_binds(sort, query.cursor.as_deref())?;
    let pattern = contains_pattern(query.text.as_deref());
    let base = format!(
        "FROM penfii.tickets t
         JOIN penfii.projects p ON p.id = t.project_id
         LEFT JOIN penfii.users u ON u.id = t.archived_by
         WHERE t.project_id = ANY($1) AND t.archived_at IS NOT NULL AND t.purged_at IS NULL AND {}",
        ticket_channel_readable()
    );
    let filters = "($3::text IS NULL OR t.hierarchy_kind = $3)
         AND ($4::text IS NULL OR t.public_key ILIKE $4 ESCAPE '\\' OR t.title ILIKE $4 ESCAPE '\\')";
    let (order, after) = order_and_after(sort, "archived_at");
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let project_ids = scope_projects(&mut tx, actor, scope, false, query.project_id).await?;
    let counts = sqlx::query(&format!(
        "SELECT count(*) AS total, count(*) FILTER (WHERE {filters}) AS matched {base}"
    ))
    .bind(&project_ids)
    .bind(actor)
    .bind(&kind)
    .bind(&pattern)
    .fetch_one(&mut *tx)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT t.id, t.public_key, t.title, t.hierarchy_kind, t.archived_at, t.archived_by,
                (t.trashed_at IS NOT NULL) AS trashed, u.display_name AS archived_by_name,
                p.id AS project_id, p.name AS project_name,
                {KEY_PREFIX} AS key_prefix, {KEY_NUMBER}::text AS key_number
         {base} AND {filters} AND ($7::uuid IS NULL OR {after})
         ORDER BY {order}
         LIMIT $8"
    ))
    .bind(&project_ids)
    .bind(actor)
    .bind(&kind)
    .bind(&pattern)
    .bind(&after_a)
    .bind(&after_b)
    .bind(after_id)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let more = rows.len() as i64 > limit;
    let mut items = Vec::with_capacity(rows.len().min(limit as usize));
    let mut last = None;
    for row in rows.iter().take(limit as usize) {
        let item = ArchivedTicket {
            id: row.try_get("id")?,
            key: row.try_get("public_key")?,
            title: row.try_get("title")?,
            hierarchy_kind: row.try_get("hierarchy_kind")?,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            archived_by_name: row.try_get("archived_by_name")?,
            trashed: row.try_get("trashed")?,
            project_id: row.try_get("project_id")?,
            project_name: row.try_get("project_name")?,
        };
        last = Some(if sort == "key" {
            Position::Key(
                row.try_get("key_prefix")?,
                row.try_get("key_number")?,
                item.id,
            )
        } else {
            Position::At(item.archived_at, item.id)
        });
        items.push(item);
    }
    Ok(ArchivePage {
        items,
        next_cursor: last
            .filter(|_| more)
            .map(|position| encode_list_cursor(sort, &position)),
        matched: counts.try_get("matched")?,
        total: counts.try_get("total")?,
    })
}

/// The Project's trash, a page at a time. Project admin only. Each row says whether the Ticket was also archived
/// (a restore brings it back archived), when the automatic purge takes it, and why that is on hold. `total`
/// counts the whole trash, `matched` the Tickets that also match the text and the archived filter. The `purge`
/// sort puts the Tickets the automatic purge takes first (the oldest in the trash) first.
pub async fn list_trash(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
    query: &TicketListQuery,
) -> Result<TrashPage, CoreError> {
    trash_page(pool, actor, ListScope::Project(project_id), query).await
}

/// The trash of every Project of the Workspace that the person administers, in one list (PFI-194).
pub async fn list_workspace_trash(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    query: &TicketListQuery,
) -> Result<TrashPage, CoreError> {
    trash_page(pool, actor, ListScope::Workspace(workspace_id), query).await
}

/// The archive of every Project of the Workspace that the person administers, in one list (PFI-194).
pub async fn list_workspace_archived(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    query: &TicketListQuery,
) -> Result<ArchivePage, CoreError> {
    archived_page(pool, actor, ListScope::Workspace(workspace_id), query).await
}

async fn trash_page(
    pool: &PgPool,
    actor: Uuid,
    scope: ListScope,
    query: &TicketListQuery,
) -> Result<TrashPage, CoreError> {
    let sort = sort_of(query.sort.as_deref(), ["recent", "purge", "key"])?;
    let limit = crate::paging::require_limit(
        query.limit,
        LIST_PAGE_MAX,
        LIST_PAGE_MAX,
        "limit must be between 1 and 500",
    )?;
    let (after_a, after_b, after_id) = cursor_binds(sort, query.cursor.as_deref())?;
    let pattern = contains_pattern(query.text.as_deref());
    let retention = trash_retention_days();
    // `$2` (the actor) is bound as in the archive but unused: the trash has no channel gate, its admin sees every
    // key and title.
    let base = "FROM penfii.tickets t
         JOIN penfii.projects p ON p.id = t.project_id
         LEFT JOIN penfii.users u ON u.id = t.trashed_by
         WHERE t.project_id = ANY($1) AND t.trashed_at IS NOT NULL AND t.purged_at IS NULL";
    let filters = "($3::boolean IS NULL OR (t.archived_at IS NOT NULL) = $3)
         AND ($4::text IS NULL OR t.public_key ILIKE $4 ESCAPE '\\' OR t.title ILIKE $4 ESCAPE '\\')";
    let (order, after) = order_and_after(sort, "trashed_at");
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let project_ids = scope_projects(&mut tx, actor, scope, true, query.project_id).await?;
    let counts = sqlx::query(&format!(
        "SELECT count(*) AS total, count(*) FILTER (WHERE {filters}) AS matched {base}"
    ))
    .bind(&project_ids)
    .bind(actor)
    .bind(query.archived)
    .bind(&pattern)
    .fetch_one(&mut *tx)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT t.id, t.public_key, t.title, t.hierarchy_kind, t.trashed_at, t.trashed_by,
                u.display_name AS trashed_by_name, (t.archived_at IS NOT NULL) AS archived,
                p.id AS project_id, p.name AS project_name,
                -- The automatic purge waits while the Project is archived, and a purge by hand is refused by the write guard.
                (p.archived_at IS NOT NULL) AS project_archived,
                EXISTS(SELECT 1 FROM penfii.tickets c WHERE c.parent_id = t.id AND c.purged_at IS NULL) AS has_children,
                EXISTS(SELECT 1 FROM penfii.ticket_dependencies d
                       JOIN penfii.tickets o ON o.id = CASE WHEN d.predecessor_id = t.id THEN d.successor_id ELSE d.predecessor_id END
                       WHERE (d.predecessor_id = t.id OR d.successor_id = t.id) AND o.purged_at IS NULL) AS has_dependencies,
                {KEY_PREFIX} AS key_prefix, {KEY_NUMBER}::text AS key_number
         {base} AND {filters} AND ($7::uuid IS NULL OR {after})
         ORDER BY {order}
         LIMIT $8"
    ))
    .bind(&project_ids)
    .bind(actor)
    .bind(query.archived)
    .bind(&pattern)
    .bind(&after_a)
    .bind(&after_b)
    .bind(after_id)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let more = rows.len() as i64 > limit;
    let mut items = Vec::with_capacity(rows.len().min(limit as usize));
    let mut last = None;
    for row in rows.iter().take(limit as usize) {
        let trashed_at: DateTime<Utc> = row.try_get("trashed_at")?;
        let blocked = if row.try_get::<bool, _>("project_archived")? {
            Some("project_archived".to_owned())
        } else if row.try_get::<bool, _>("has_children")? {
            Some("children".to_owned())
        } else if row.try_get::<bool, _>("has_dependencies")? {
            Some("dependencies".to_owned())
        } else {
            None
        };
        let item = TrashedTicket {
            id: row.try_get("id")?,
            key: row.try_get("public_key")?,
            title: row.try_get("title")?,
            hierarchy_kind: row.try_get("hierarchy_kind")?,
            trashed_at,
            trashed_by: row.try_get("trashed_by")?,
            trashed_by_name: row.try_get("trashed_by_name")?,
            archived: row.try_get("archived")?,
            purge_at: purge_at(trashed_at, retention),
            purge_blocked: blocked,
            project_id: row.try_get("project_id")?,
            project_name: row.try_get("project_name")?,
        };
        last = Some(if sort == "key" {
            Position::Key(
                row.try_get("key_prefix")?,
                row.try_get("key_number")?,
                item.id,
            )
        } else {
            Position::At(trashed_at, item.id)
        });
        items.push(item);
    }
    Ok(TrashPage {
        items,
        next_cursor: last
            .filter(|_| more)
            .map(|position| encode_list_cursor(sort, &position)),
        matched: counts.try_get("matched")?,
        total: counts.try_get("total")?,
    })
}
