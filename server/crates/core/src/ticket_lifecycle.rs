//! Ticket trash and purge.
//!
//! Trash is the ordinary way a Ticket leaves the lists: a Project admin moves it to the trash, it
//! disappears from boards, lists, search and reports, and the same admin can restore it. Purge is the
//! administrative, irreversible step for a Ticket already in the trash and belongs to the Project's admin
//! (the Workspace role opens no Project): it erases the content (title, description, revisions, comments, activity, event facts and
//! everyone's personal references) and keeps only a marker row (the key and who purged it, when) so
//! links and counters do not dangle. Attached files are erased with it. A Ticket that still has children or dependencies cannot be purged;
//! the admin resolves those first.

use chrono::{DateTime, Utc};
use penfii_contracts::{ArchivePage, ArchivedTicket, TrashPage, TrashedTicket};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::admin;
use crate::error::CoreError;
use crate::events;
use crate::files::ObjectStore;
use crate::platform::ChangeNotice;
use crate::project_role;
use crate::ticket_files;

pub(crate) struct TicketState {
    workspace_id: Uuid,
    project_id: Uuid,
    key: String,
    trashed_at: Option<DateTime<Utc>>,
    purged_at: Option<DateTime<Utc>>,
    archived_at: Option<DateTime<Utc>>,
}

/// Writes the change record of a lifecycle step into the Project's change feed (inside the caller's
/// transaction) and returns the notice that makes open boards and Ticket panels look again. Like every
/// other Ticket command, the caller publishes the notice after the commit.
async fn lifecycle_notice(
    conn: &mut PgConnection,
    ticket: &TicketState,
    ticket_id: Uuid,
    kind: &str,
) -> Result<ChangeNotice, CoreError> {
    crate::work::comment_change(conn, ticket.project_id, ticket_id, kind).await
}

/// The Ticket row with a lock; a Ticket the caller cannot see at all is "not found".
pub(crate) async fn locked_ticket(
    conn: &mut PgConnection,
    ticket_id: Uuid,
) -> Result<TicketState, CoreError> {
    let row = sqlx::query(
        "SELECT workspace_id, project_id, public_key, trashed_at, purged_at, archived_at
         FROM penfii.tickets WHERE id = $1 FOR UPDATE",
    )
    .bind(ticket_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(TicketState {
        workspace_id: row.try_get("workspace_id")?,
        project_id: row.try_get("project_id")?,
        key: row.try_get("public_key")?,
        trashed_at: row.try_get("trashed_at")?,
        purged_at: row.try_get("purged_at")?,
        archived_at: row.try_get("archived_at")?,
    })
}

/// Project admin, for a command on one Ticket. A person who is not an admin and may not read the Ticket (it belongs to
/// a private channel they are not in) gets `not_found`, as a read of it does: the refusal must not tell them the Ticket
/// exists. An admin keeps the Project-level power whatever the channel (see `archive_ticket`).
async fn require_ticket_admin(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    project_id: Uuid,
    actor: Uuid,
) -> Result<(), CoreError> {
    match project_role::require_project_admin(conn, project_id, actor).await {
        Err(CoreError::Forbidden(message)) => {
            let channel: Option<Uuid> =
                sqlx::query_scalar("SELECT channel_id FROM penfii.tickets WHERE id = $1")
                    .bind(ticket_id)
                    .fetch_one(&mut *conn)
                    .await?;
            if project_role::channel_allowed(conn, channel, actor).await? {
                Err(CoreError::Forbidden(message))
            } else {
                Err(CoreError::NotFound)
            }
        }
        other => other,
    }
}

/// Moves a live Ticket to the trash. Project admin only. Children and other Tickets are not touched.
/// The notice tells open boards of the Project to look again; publish it after this returns.
pub async fn trash_ticket(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<ChangeNotice, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_change_gate(&mut tx, crate::platform::ChangeOf::Ticket(ticket_id))
        .await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket = locked_ticket(&mut tx, ticket_id).await?;
    require_ticket_admin(&mut tx, ticket_id, ticket.project_id, actor).await?;
    if ticket.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if ticket.trashed_at.is_some() {
        return Err(CoreError::conflict(
            "already_trashed",
            "the ticket is already in the trash",
        ));
    }
    sqlx::query("UPDATE penfii.tickets SET trashed_at = now(), trashed_by = $2 WHERE id = $1")
        .bind(ticket_id)
        .bind(actor)
        .execute(&mut *tx)
        .await?;
    admin::audit(
        &mut tx,
        ticket.workspace_id,
        Some(actor),
        "ticket.trashed",
        "TICKET",
        ticket_id,
        json!({"key": ticket.key, "projectId": ticket.project_id}),
    )
    .await?;
    events::emit_simple(
        &mut tx,
        ticket.workspace_id,
        "TICKET",
        ticket_id,
        "ticket.trashed",
        Some(actor),
        json!({}),
    )
    .await?;
    let notice = lifecycle_notice(&mut tx, &ticket, ticket_id, "ticket.trashed").await?;
    tx.commit().await?;
    Ok(notice)
}

/// Brings a trashed Ticket back. Project admin only.
pub async fn restore_from_trash(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<ChangeNotice, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_change_gate(&mut tx, crate::platform::ChangeOf::Ticket(ticket_id))
        .await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket = locked_ticket(&mut tx, ticket_id).await?;
    require_ticket_admin(&mut tx, ticket_id, ticket.project_id, actor).await?;
    if ticket.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if ticket.trashed_at.is_none() {
        return Err(CoreError::conflict(
            "not_trashed",
            "the ticket is not in the trash",
        ));
    }
    sqlx::query("UPDATE penfii.tickets SET trashed_at = NULL, trashed_by = NULL WHERE id = $1")
        .bind(ticket_id)
        .execute(&mut *tx)
        .await?;
    admin::audit(
        &mut tx,
        ticket.workspace_id,
        Some(actor),
        "ticket.restored_from_trash",
        "TICKET",
        ticket_id,
        json!({"key": ticket.key, "projectId": ticket.project_id}),
    )
    .await?;
    events::emit_simple(
        &mut tx,
        ticket.workspace_id,
        "TICKET",
        ticket_id,
        "ticket.restored_from_trash",
        Some(actor),
        json!({}),
    )
    .await?;
    let notice =
        lifecycle_notice(&mut tx, &ticket, ticket_id, "ticket.restored_from_trash").await?;
    tx.commit().await?;
    Ok(notice)
}

/// What an archive did: a Ticket that was already archived is left as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveOutcome {
    Archived,
    AlreadyArchived,
}

/// Archives a live Ticket inside the caller's transaction. The caller has checked who may do it.
/// `scheduled` marks an archive a Sprint schedule ran rather than a person's own click.
pub(crate) async fn archive_in_tx(
    tx: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    scheduled: bool,
) -> Result<ArchiveOutcome, CoreError> {
    let ticket = locked_ticket(tx, ticket_id).await?;
    archive_locked(tx, actor, ticket_id, &ticket, scheduled).await
}

/// The archive itself, for a Ticket already locked by the caller. A Ticket with an open (live, not
/// DONE/CANCELED) child is refused: the parent stays while work remains.
pub(crate) async fn archive_locked(
    tx: &mut PgConnection,
    actor: Uuid,
    ticket_id: Uuid,
    ticket: &TicketState,
    scheduled: bool,
) -> Result<ArchiveOutcome, CoreError> {
    if ticket.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if ticket.trashed_at.is_some() {
        return Err(CoreError::conflict(
            "ticket_trashed",
            "restore the ticket from the trash before archiving it",
        ));
    }
    if ticket.archived_at.is_some() {
        return Ok(ArchiveOutcome::AlreadyArchived);
    }
    let open_children: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets c
         JOIN penfii.workflow_statuses s ON s.id = c.status_id
         WHERE c.parent_id = $1 AND c.archived_at IS NULL AND c.trashed_at IS NULL
           AND c.purged_at IS NULL AND s.category NOT IN ('DONE', 'CANCELED')",
    )
    .bind(ticket_id)
    .fetch_one(&mut *tx)
    .await?;
    if open_children > 0 {
        // The count is what the confirmation and the disabled menu entry say ("N unfinished child tickets").
        let mut extra = serde_json::Map::new();
        extra.insert("openChildren".into(), json!(open_children));
        return Err(CoreError::conflict_extra(
            "open_children",
            "the ticket has unfinished child tickets",
            extra,
        ));
    }
    sqlx::query("UPDATE penfii.tickets SET archived_at = now(), archived_by = $2 WHERE id = $1")
        .bind(ticket_id)
        .bind(actor)
        .execute(&mut *tx)
        .await?;
    admin::audit(
        &mut *tx,
        ticket.workspace_id,
        Some(actor),
        "ticket.archived",
        "TICKET",
        ticket_id,
        json!({"key": ticket.key, "projectId": ticket.project_id, "scheduled": scheduled}),
    )
    .await?;
    events::emit_simple(
        &mut *tx,
        ticket.workspace_id,
        "TICKET",
        ticket_id,
        "ticket.archived",
        Some(actor),
        json!({"scheduled": scheduled}),
    )
    .await?;
    Ok(ArchiveOutcome::Archived)
}

/// Archives a Ticket: it leaves the default lists and search, stays readable and becomes read-only.
/// Project admin only, like the trash. This is a Project-level lifecycle power, not a read: it does not depend on
/// the Ticket's channel and changes nothing about who can see the Ticket.
pub async fn archive_ticket(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<(ArchiveOutcome, Option<ChangeNotice>), CoreError> {
    archive_ticket_checked(pool, actor, ticket_id, false).await
}

/// `archive_ticket`, optionally only for a Ticket that is Completed or Canceled *now*. The State is read under the same row
/// lock the archive then writes under, and every State change takes that lock too, so a Ticket reopened a moment before cannot be
/// archived by a request that was decided on older data: it is refused as `not_finished`. A Ticket that is already archived stays
/// a success whatever its State, like the plain archive. Only the bulk archive asks for the condition; the single archive and the
/// Sprint schedule do not.
pub async fn archive_ticket_checked(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
    only_finished: bool,
) -> Result<(ArchiveOutcome, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket = locked_ticket(&mut tx, ticket_id).await?;
    require_ticket_admin(&mut tx, ticket_id, ticket.project_id, actor).await?;
    if only_finished
        && ticket.purged_at.is_none()
        && ticket.trashed_at.is_none()
        && ticket.archived_at.is_none()
    {
        let category: String = sqlx::query_scalar(
            "SELECT s.category FROM penfii.tickets t
             JOIN penfii.workflow_statuses s ON s.id = t.status_id WHERE t.id = $1",
        )
        .bind(ticket_id)
        .fetch_one(&mut *tx)
        .await?;
        if category != "DONE" && category != "CANCELED" {
            return Err(CoreError::conflict(
                "not_finished",
                "the ticket is no longer Completed or Canceled",
            ));
        }
    }
    let outcome = archive_locked(&mut tx, actor, ticket_id, &ticket, false).await?;
    // A Ticket that was already archived did not change: nothing to tell.
    let notice = if outcome == ArchiveOutcome::Archived {
        Some(lifecycle_notice(&mut tx, &ticket, ticket_id, "ticket.archived").await?)
    } else {
        None
    };
    tx.commit().await?;
    Ok((outcome, notice))
}

/// Brings an archived Ticket back to the live lists. Project admin only. A Ticket that is also in
/// the trash is restored from the trash first; the archive is not lifted behind its back.
pub async fn unarchive_ticket(
    pool: &PgPool,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<ChangeNotice, CoreError> {
    let mut tx = pool.begin().await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket = locked_ticket(&mut tx, ticket_id).await?;
    require_ticket_admin(&mut tx, ticket_id, ticket.project_id, actor).await?;
    if ticket.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if ticket.archived_at.is_none() {
        return Err(CoreError::conflict(
            "not_archived",
            "the ticket is not archived",
        ));
    }
    if ticket.trashed_at.is_some() {
        return Err(CoreError::conflict(
            "ticket_trashed",
            "restore the ticket from the trash before unarchiving it",
        ));
    }
    sqlx::query("UPDATE penfii.tickets SET archived_at = NULL, archived_by = NULL WHERE id = $1")
        .bind(ticket_id)
        .execute(&mut *tx)
        .await?;
    admin::audit(
        &mut tx,
        ticket.workspace_id,
        Some(actor),
        "ticket.unarchived",
        "TICKET",
        ticket_id,
        json!({"key": ticket.key, "projectId": ticket.project_id}),
    )
    .await?;
    events::emit_simple(
        &mut tx,
        ticket.workspace_id,
        "TICKET",
        ticket_id,
        "ticket.unarchived",
        Some(actor),
        json!({}),
    )
    .await?;
    let notice = lifecycle_notice(&mut tx, &ticket, ticket_id, "ticket.unarchived").await?;
    tx.commit().await?;
    Ok(notice)
}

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
fn ticket_channel_readable() -> String {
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

/// Why a trashed Ticket cannot be purged yet: it still has children or dependencies.
async fn purge_blocker(
    conn: &mut PgConnection,
    ticket_id: Uuid,
) -> Result<Option<CoreError>, CoreError> {
    let children: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets WHERE parent_id = $1 AND purged_at IS NULL",
    )
    .bind(ticket_id)
    .fetch_one(&mut *conn)
    .await?;
    if children > 0 {
        return Ok(Some(CoreError::conflict(
            "ticket_has_children",
            "purge or move the child tickets first",
        )));
    }
    let dependencies: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_dependencies d
         WHERE (d.predecessor_id = $1 OR d.successor_id = $1)
           AND EXISTS (SELECT 1 FROM penfii.tickets o
                       WHERE o.id = CASE WHEN d.predecessor_id = $1 THEN d.successor_id ELSE d.predecessor_id END
                         AND o.purged_at IS NULL)",
    )
    .bind(ticket_id)
    .fetch_one(&mut *conn)
    .await?;
    if dependencies > 0 {
        return Ok(Some(CoreError::conflict(
            "ticket_has_dependencies",
            "remove the ticket's dependencies first",
        )));
    }
    Ok(None)
}

/// The purge itself, inside the caller's transaction, for a Ticket already checked to be in the trash
/// and free of children and dependencies. `actor` is `None` for the automatic sweep: the audit entry and
/// event then carry no person, and `automatic: true`; `purged_by` stays empty.
async fn purge_in_tx(
    tx: &mut PgConnection,
    store: Option<&ObjectStore>,
    actor: Option<Uuid>,
    ticket_id: Uuid,
    ticket: &TicketState,
) -> Result<(), CoreError> {
    // Placements on other Projects' Boards go with the Ticket (a Mirror is never kept for erased work).
    let revision: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket_id)
        .fetch_one(&mut *tx)
        .await?;
    let channel: Option<Uuid> =
        sqlx::query_scalar("SELECT channel_id FROM penfii.tickets WHERE id=$1")
            .bind(ticket_id)
            .fetch_one(&mut *tx)
            .await?;
    crate::work::mirror::delete_for_purged(
        tx,
        actor,
        &crate::work::mirror::SourceRef {
            id: ticket_id,
            workspace_id: ticket.workspace_id,
            project_id: ticket.project_id,
            channel_id: channel,
            revision_no: revision,
        },
    )
    .await?;
    scrub(tx, ticket_id, &ticket.key).await?;
    // Files are retired in this transaction. Their objects are removed after the commit, by the
    // storage consumer, so a slow store does not hold this transaction.
    let _keys = ticket_files::retire_all(tx, ticket_id, ticket.workspace_id, actor).await?;
    let _ = store;
    admin::audit(
        tx,
        ticket.workspace_id,
        actor,
        "ticket.purged",
        "TICKET",
        ticket_id,
        json!({"key": ticket.key, "projectId": ticket.project_id, "automatic": actor.is_none(),
               "archived": ticket.archived_at.is_some()}),
    )
    .await?;
    events::emit_simple(
        tx,
        ticket.workspace_id,
        "TICKET",
        ticket_id,
        "ticket.purged",
        actor,
        json!({}),
    )
    .await?;
    if let Some(actor) = actor {
        sqlx::query("UPDATE penfii.tickets SET purged_by = $2 WHERE id = $1")
            .bind(ticket_id)
            .bind(actor)
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}

/// Erases a trashed Ticket's content for good. Project admin only, like the trash it comes from.
pub async fn purge_ticket(
    pool: &PgPool,
    store: Option<&ObjectStore>,
    actor: Uuid,
    ticket_id: Uuid,
) -> Result<ChangeNotice, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_change_gate(&mut tx, crate::platform::ChangeOf::Ticket(ticket_id))
        .await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket = locked_ticket(&mut tx, ticket_id).await?;
    // Erasing is Project management: the Workspace role opens no Project, so a Workspace admin who is not
    // the Project's admin is refused (or, outside it, told it does not exist).
    require_ticket_admin(&mut tx, ticket_id, ticket.project_id, actor).await?;
    if ticket.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if ticket.trashed_at.is_none() {
        return Err(CoreError::conflict(
            "not_trashed",
            "only a ticket in the trash can be purged",
        ));
    }
    if let Some(blocker) = purge_blocker(&mut tx, ticket_id).await? {
        return Err(blocker);
    }
    purge_in_tx(&mut tx, store, Some(actor), ticket_id, &ticket).await?;
    let notice = lifecycle_notice(&mut tx, &ticket, ticket_id, "ticket.purged").await?;
    tx.commit().await?;
    Ok(notice)
}

/// How long a Ticket stays in the trash before the automatic purge takes it: `PENFII_TRASH_RETENTION_DAYS`.
/// Unset, `0`, empty or not a whole number mean **off**: a Ticket then stays until someone restores or purges
/// it, so an upgrade never deletes existing trash by itself. Only a positive value turns the sweep on.
pub fn trash_retention_days() -> i64 {
    retention_days_from(std::env::var("PENFII_TRASH_RETENTION_DAYS").ok().as_deref())
}

fn retention_days_from(raw: Option<&str>) -> i64 {
    raw.and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(0)
}

/// When the automatic purge takes a Ticket trashed at `trashed_at`; none while the sweep is off.
fn purge_at(trashed_at: DateTime<Utc>, retention_days: i64) -> Option<DateTime<Utc>> {
    (retention_days > 0).then(|| trashed_at + chrono::Duration::days(retention_days))
}

/// What one automatic purge pass did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TrashSweep {
    pub purged: usize,
    /// Expired but kept: still has children or dependencies, or the purge failed and is retried next pass.
    pub held: usize,
}

/// Purges the Tickets that have been in the trash longer than `retention_days`, at most `limit` per pass.
/// Children go before their parents (Subtasks, then Tasks, then Epics) so a parent whose children expired
/// together is not held for a pass. Each Ticket is its own transaction and is judged again under its row
/// lock, so a Ticket restored meanwhile, or purged by another instance or an admin, is left alone. A
/// Ticket that still has children or dependencies is held and tried again on the next pass. Object
/// removal happens after the commit and does not roll the purge back.
pub async fn purge_expired(
    pool: &PgPool,
    store: Option<&ObjectStore>,
    retention_days: i64,
    limit: i64,
) -> Result<TrashSweep, CoreError> {
    let mut sweep = TrashSweep::default();
    if retention_days <= 0 {
        return Ok(sweep);
    }
    let due: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.tickets
         WHERE trashed_at IS NOT NULL AND purged_at IS NULL
           AND trashed_at < now() - make_interval(days => $1::int)
           AND project_id NOT IN (SELECT id FROM penfii.projects WHERE archived_at IS NOT NULL OR trashed_at IS NOT NULL)
         ORDER BY CASE hierarchy_kind WHEN 'SUBTASK' THEN 0 WHEN 'TASK' THEN 1 ELSE 2 END, trashed_at, id
         LIMIT $2",
    )
    .bind(retention_days as i32)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for ticket_id in due {
        let mut tx = pool.begin().await?;
        crate::platform::permission_change_gate(
            &mut tx,
            crate::platform::ChangeOf::Ticket(ticket_id),
        )
        .await?;
        match crate::planning::lock_ticket_project(&mut tx, ticket_id).await {
            Ok(()) => {}
            // Gone or moved since the list was read: the next pass judges it again.
            Err(CoreError::NotFound | CoreError::Conflict { .. }) => continue,
            Err(error) => return Err(error),
        }
        let ticket = match locked_ticket(&mut tx, ticket_id).await {
            Ok(ticket) => ticket,
            Err(CoreError::NotFound) => continue,
            Err(error) => return Err(error),
        };
        let expired: bool = sqlx::query_scalar(
            "SELECT trashed_at IS NOT NULL AND purged_at IS NULL
                    AND trashed_at < now() - make_interval(days => $2::int)
             FROM penfii.tickets WHERE id = $1",
        )
        .bind(ticket_id)
        .bind(retention_days as i32)
        .fetch_one(&mut *tx)
        .await?;
        if !expired {
            continue;
        }
        if purge_blocker(&mut tx, ticket_id).await?.is_some() {
            sweep.held += 1;
            continue;
        }
        match purge_in_tx(&mut tx, store, None, ticket_id, &ticket).await {
            Ok(()) => {
                tx.commit().await?;
                sweep.purged += 1;
            }
            Err(error) => {
                tracing::warn!(?error, %ticket_id, "automatic purge failed; it is retried on the next pass");
                sweep.held += 1;
            }
        }
    }
    Ok(sweep)
}

/// Runs [`purge_expired`] and the webhook receipt sweep ([`crate::webhooks::sweep_receipts`]) shortly after
/// start (so a server that was down catches up) and then every hour. Every instance runs it; the row locks keep a
/// Ticket from being purged twice, and deleting a receipt twice deletes nothing.
pub fn spawn_trash_sweeper(
    pool: PgPool,
    store: Option<ObjectStore>,
) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("trash sweeper", async move {
        crate::lifecycle::pause(std::time::Duration::from_secs(30)).await;
        while !crate::lifecycle::stopping() {
            let days = trash_retention_days();
            match crate::lifecycle::guarded(
                "trash sweeper",
                purge_expired(&pool, store.as_ref(), days, 200),
            )
            .await
            {
                Ok(sweep) if sweep.purged > 0 || sweep.held > 0 => {
                    tracing::info!(
                        purged = sweep.purged,
                        held = sweep.held,
                        "expired trash swept"
                    );
                }
                Ok(_) => {}
                Err(error) => tracing::warn!(?error, "trash sweep failed"),
            }
            // Incoming webhook receipts are kept for a week (M30); a retry after that is a new delivery.
            match crate::lifecycle::guarded(
                "webhook receipt sweep",
                crate::webhooks::sweep_receipts(&pool, crate::webhooks::RECEIPT_RETENTION_DAYS),
            )
            .await
            {
                Ok(0) => {}
                Ok(count) => tracing::info!(count, "expired webhook receipts removed"),
                Err(error) => tracing::warn!(?error, "webhook receipt sweep failed"),
            }
            crate::lifecycle::pause(std::time::Duration::from_secs(3600)).await;
        }
    })
}

async fn scrub(conn: &mut PgConnection, ticket_id: Uuid, key: &str) -> Result<(), CoreError> {
    let marker: Value = json!({"purged": true, "key": key});
    sqlx::query(
        "UPDATE penfii.tickets
         SET title = '[purged]', description_md = '', assignee_id = NULL, priority = NULL,
             due_on = NULL, purged_at = now(), updated_at = now()
         WHERE id = $1",
    )
    .bind(ticket_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE penfii.ticket_revisions SET snapshot = $2, restore_metadata = NULL WHERE ticket_id = $1")
        .bind(ticket_id)
        .bind(&marker)
        .execute(&mut *conn)
        .await?;
    sqlx::query("UPDATE penfii.ticket_comments SET body_md = '', deleted_at = COALESCE(deleted_at, now()) WHERE ticket_id = $1")
        .bind(ticket_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("UPDATE penfii.activity_entries SET data = '{}'::jsonb WHERE ticket_id = $1")
        .bind(ticket_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "DELETE FROM penfii.inbox_items
         WHERE event_id IN (SELECT event_id FROM penfii.domain_events
                            WHERE target_kind = 'TICKET' AND target_id = $1)",
    )
    .bind(ticket_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE penfii.domain_events SET facts = '{}'::jsonb WHERE target_kind = 'TICKET' AND target_id = $1")
        .bind(ticket_id)
        .execute(&mut *conn)
        .await?;
    for statement in [
        "DELETE FROM penfii.ticket_labels WHERE ticket_id = $1",
        "DELETE FROM penfii.ticket_milestones WHERE ticket_id = $1",
        "DELETE FROM penfii.ticket_schedules WHERE ticket_id = $1",
        "DELETE FROM penfii.project_pins WHERE ticket_id = $1",
        "DELETE FROM penfii.favorites WHERE kind = 'TICKET' AND target_id = $1",
        "DELETE FROM penfii.subscriptions WHERE target_kind = 'TICKET' AND target_id = $1",
        "DELETE FROM penfii.reminders WHERE target_kind = 'TICKET' AND target_id = $1",
        "DELETE FROM penfii.later_items WHERE kind = 'TICKET' AND target_id = $1",
        "DELETE FROM penfii.doc_page_targets WHERE target_kind = 'TICKET' AND target_id = $1",
        "DELETE FROM penfii.doc_backrefs WHERE source_kind = 'TICKET' AND source_id = $1",
    ] {
        sqlx::query(statement)
            .bind(ticket_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_automatic_purge_is_off_unless_a_positive_number_of_days_is_set() {
        assert_eq!(retention_days_from(None), 0);
        for off in ["", " ", "0", "-5", "abc", "1.5", "off"] {
            assert_eq!(retention_days_from(Some(off)), 0, "{off:?}");
        }
        assert_eq!(retention_days_from(Some("30")), 30);
        assert_eq!(retention_days_from(Some(" 7 ")), 7);
    }

    #[test]
    fn a_ticket_has_a_purge_date_only_while_the_sweep_is_on() {
        let at = DateTime::parse_from_rfc3339("2026-11-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(purge_at(at, 0), None);
        assert_eq!(
            purge_at(at, 30),
            Some(
                DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z")
                    .unwrap()
                    .with_timezone(&Utc)
            )
        );
    }
}
