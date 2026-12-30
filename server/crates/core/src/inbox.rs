//! The Inbox read model and its commands.
//!
//! An item stores a kind, parameters and references. What is shown (titles, excerpts) is read now,
//! after asking the visibility service whether the person may still see the subject. An item whose
//! subject they cannot see is neither listed nor counted.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::paging;
use crate::visibility;

/// The kinds one Filter type stands for. `watching` is no longer shown as a type; it is kept so an
/// old `?filter=watching` call still works, and `thread.reply` belongs to `replies` only.
fn kinds_of_type(name: &str) -> Result<&'static [&'static str], CoreError> {
    Ok(match name {
        "mentions" => &["mention.user"],
        "replies" => &["reply.direct", "thread.reply"],
        "watching" => &[
            "ticket.commented",
            "ticket.status_changed",
            "ticket.field_changed",
            "sprint.started",
            "sprint.closed",
        ],
        "reminders" => &["reminder.due"],
        "invitations" => &["channel.invited"],
        "assignments" => &["ticket.assigned"],
        _ => return Err(CoreError::validation("unknown Inbox filter")),
    })
}

/// `filter` is one type or several separated by commas. Several types are a union of their kinds
/// (OR; one notification has one kind, so it appears once). No type, or `all`, is every kind,
/// including the kinds that belong to no type (`dependency.released`, ...).
pub fn kinds_for_filter(filter: &str) -> Result<Option<Vec<&'static str>>, CoreError> {
    let mut kinds: Vec<&'static str> = Vec::new();
    let mut any_type = false;
    for name in filter.split(',').map(str::trim).filter(|n| !n.is_empty()) {
        if name == "all" {
            continue;
        }
        any_type = true;
        for kind in kinds_of_type(name)? {
            if !kinds.contains(kind) {
                kinds.push(kind);
            }
        }
    }
    Ok(any_type.then_some(kinds))
}

/// Which list is read: the Inbox (not archived) or the archive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum View {
    Inbox,
    Archived,
}

impl View {
    pub fn parse(value: Option<&str>) -> Result<Self, CoreError> {
        match value {
            None | Some("") | Some("inbox") => Ok(Self::Inbox),
            Some("archived") => Ok(Self::Archived),
            Some(_) => Err(CoreError::validation("unknown Inbox view")),
        }
    }
}

/// What `list` is asked for. The read axis is `unread_only` (the `state` parameter); the archive
/// has no read or snooze axis, so both are ignored there.
#[derive(Debug, Clone, Copy)]
pub struct ListOptions<'a> {
    pub view: View,
    pub filter: &'a str,
    pub unread_only: bool,
    pub include_snoozed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: Uuid,
    pub kind: String,
    pub state: String,
    pub snoozed_until: Option<DateTime<Utc>>,
    /// When it was archived; only archived items have it. Items archived before the column existed
    /// report `created_at`.
    pub archived_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub version: i64,
    pub actor: Option<Value>,
    pub subject: Value,
    pub params: Value,
    pub link: Value,
    /// For a message or a file shared in one: where it was written (L23).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<penfii_contracts::MessagePlace>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxPage {
    pub items: Vec<InboxItem>,
    pub next_cursor: Option<String>,
    pub unread_count: i64,
    /// True when more than `unread_count` unread items may exist (the count stops at 100).
    pub unread_capped: bool,
}

struct Row_ {
    id: Uuid,
    kind: String,
    state: String,
    snoozed_until: Option<DateTime<Utc>>,
    /// The position the list is ordered and paged by: `created_at`, or for the archive when it was
    /// archived (`created_at` for rows archived before that was recorded).
    sort_at: DateTime<Utc>,
    archived_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    version: i64,
    decision: Value,
}

impl Row_ {
    /// When it was archived, falling back to creation for rows archived before it was recorded.
    fn sort_at_or_archived(&self) -> DateTime<Utc> {
        self.archived_at.unwrap_or(self.created_at)
    }
}

fn subject_of(decision: &Value) -> Option<(String, Uuid)> {
    let s = decision.get("subject")?;
    Some((
        s.get("kind")?.as_str()?.to_owned(),
        Uuid::parse_str(s.get("id")?.as_str()?).ok()?,
    ))
}

async fn visible_subjects(
    conn: &mut PgConnection,
    actor: Uuid,
    rows: &[Row_],
) -> Result<HashSet<(String, Uuid)>, CoreError> {
    let mut by_kind: HashMap<String, Vec<Uuid>> = HashMap::new();
    for row in rows {
        if let Some((kind, id)) = subject_of(&row.decision) {
            by_kind.entry(kind).or_default().push(id);
        }
    }
    let mut visible = HashSet::new();
    for (kind, ids) in by_kind {
        let found = match kind.as_str() {
            "TICKET" => visibility::tickets(conn, actor, &ids).await?,
            "MESSAGE" => visibility::messages(conn, actor, &ids).await?,
            "PROJECT" => visibility::projects(conn, actor, &ids).await?,
            "FILE" => visibility::files(conn, actor, &ids).await?,
            "DOC" => visibility::docs(conn, actor, &ids).await?,
            _ => HashSet::new(),
        };
        visible.extend(found.into_iter().map(|id| (kind.clone(), id)));
    }
    Ok(visible)
}

struct RowQuery<'a> {
    view: View,
    kinds: Option<&'a [&'a str]>,
    unread_only: bool,
    include_snoozed: bool,
    after: Option<(DateTime<Utc>, Uuid)>,
    limit: i64,
}

async fn load_rows(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    q: &RowQuery<'_>,
) -> Result<Vec<Row_>, CoreError> {
    let kinds: Option<Vec<String>> = q.kinds.map(|k| k.iter().map(|s| (*s).to_owned()).collect());
    let archived = q.view == View::Archived;
    // The archive is ordered by when it was archived. The inbox is ordered by creation, so its
    // `sort_at` is `created_at`.
    let rows = sqlx::query(
        "SELECT i.id, i.notification_kind, i.state, i.snoozed_until, i.created_at, i.version, r.decision,
                i.archived_at,
                CASE WHEN $8 THEN COALESCE(i.archived_at, i.created_at) ELSE i.created_at END AS sort_at
         FROM penfii.inbox_items i
         JOIN penfii.event_recipients r ON r.event_id=i.event_id AND r.recipient_id=i.recipient_id AND r.notification_kind=i.notification_kind
         WHERE i.recipient_id=$1 AND i.workspace_id=$2
           AND (CASE WHEN $8 THEN i.state = 'ARCHIVED' ELSE i.state <> 'ARCHIVED' END)
           AND ($8 OR $9 OR i.snoozed_until IS NULL OR i.snoozed_until <= now())
           AND ($3::text[] IS NULL OR i.notification_kind = ANY($3))
           AND ($8 OR NOT $4 OR i.state = 'UNREAD')
           AND ($5::timestamptz IS NULL
                OR (CASE WHEN $8 THEN COALESCE(i.archived_at, i.created_at) ELSE i.created_at END, i.id) < ($5, $6))
         ORDER BY sort_at DESC, i.id DESC
         LIMIT $7",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(kinds)
    .bind(q.unread_only)
    .bind(q.after.map(|a| a.0))
    .bind(q.after.map(|a| a.1).unwrap_or(Uuid::nil()))
    .bind(q.limit)
    .bind(archived)
    .bind(q.include_snoozed)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Row_ {
                id: row.try_get("id")?,
                kind: row.try_get("notification_kind")?,
                state: row.try_get("state")?,
                snoozed_until: row.try_get("snoozed_until")?,
                sort_at: row.try_get("sort_at")?,
                archived_at: row.try_get("archived_at")?,
                created_at: row.try_get("created_at")?,
                version: row.try_get("version")?,
                decision: row.try_get("decision")?,
            })
        })
        .collect()
}

pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    options: ListOptions<'_>,
    cursor: Option<&str>,
    limit: Option<i64>,
) -> Result<InboxPage, CoreError> {
    let limit = paging::require_limit(limit, 30, 100, "limit is 1 to 100")?;
    let kinds = kinds_for_filter(options.filter)?;
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    let mut after = cursor.map(paging::decode_cursor_hex).transpose()?;
    let mut collected: Vec<Row_> = Vec::new();
    let mut next_cursor = None;
    let mut exhausted = false;
    for _ in 0..4 {
        let rows = load_rows(
            &mut tx,
            actor,
            workspace_id,
            &RowQuery {
                view: options.view,
                kinds: kinds.as_deref(),
                unread_only: options.unread_only,
                include_snoozed: options.include_snoozed,
                after,
                limit: limit * 2,
            },
        )
        .await?;
        if rows.is_empty() {
            exhausted = true;
            break;
        }
        let full = rows.len() as i64 >= limit * 2;
        let visible = visible_subjects(&mut tx, actor, &rows).await?;
        let last = rows.last().map(|r| (r.sort_at, r.id));
        let mut stopped = false;
        for row in rows {
            let keep = subject_of(&row.decision).is_some_and(|s| visible.contains(&s));
            if !keep {
                continue;
            }
            let position = (row.sort_at, row.id);
            collected.push(row);
            if collected.len() as i64 == limit {
                next_cursor = Some(paging::encode_cursor_hex(position.0, position.1));
                stopped = true;
                break;
            }
        }
        if stopped {
            break;
        }
        after = last;
        if !full {
            exhausted = true;
            break;
        }
    }
    if next_cursor.is_none()
        && !exhausted
        && let Some((at, id)) = after
    {
        next_cursor = Some(paging::encode_cursor_hex(at, id));
    }
    let items = decorate(&mut tx, actor, workspace_id, collected).await?;
    let (unread_count, unread_capped) = unread(&mut tx, actor, workspace_id).await?;
    Ok(InboxPage {
        items,
        next_cursor,
        unread_count,
        unread_capped,
    })
}

/// Unread items the person can still see, counted over the newest 100.
pub async fn unread(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<(i64, bool), CoreError> {
    let rows = load_rows(
        conn,
        actor,
        workspace_id,
        &RowQuery {
            view: View::Inbox,
            kinds: None,
            unread_only: true,
            include_snoozed: false,
            after: None,
            limit: 101,
        },
    )
    .await?;
    let capped = rows.len() > 100;
    let rows: Vec<Row_> = rows.into_iter().take(100).collect();
    let visible = visible_subjects(conn, actor, &rows).await?;
    let count = rows
        .iter()
        .filter(|r| subject_of(&r.decision).is_some_and(|s| visible.contains(&s)))
        .count() as i64;
    Ok((count, capped))
}

pub async fn unread_count(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<(i64, bool), CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    unread(&mut conn, actor, workspace_id).await
}

async fn decorate(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    rows: Vec<Row_>,
) -> Result<Vec<InboxItem>, CoreError> {
    let mut out = Vec::new();
    // L23: message bodies by item, made into named excerpts once the whole page is known.
    let mut bodies: Vec<(usize, String)> = Vec::new();
    let mut message_body: Option<String> = None;
    for row in rows {
        let Some((kind, id)) = subject_of(&row.decision) else {
            continue;
        };
        let title: Option<String> = match kind.as_str() {
            "TICKET" => sqlx::query("SELECT public_key, title FROM penfii.tickets WHERE id=$1")
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?
                .map(|r| -> Result<_, sqlx::Error> {
                    Ok({
                        format!(
                            "{} {}",
                            r.try_get::<String, _>("public_key")?,
                            r.try_get::<String, _>("title")?
                        )
                    })
                })
                .transpose()?,
            "MESSAGE" => {
                let row = sqlx::query("SELECT body_md, version FROM penfii.messages WHERE id=$1 AND deleted_at IS NULL")
                    .bind(id).fetch_optional(&mut *conn).await?;
                if let Some(row) = row {
                    let body = crate::restricted::viewer_text(
                        conn,
                        actor,
                        crate::restricted::Body::new("message", id, row.try_get("version")?),
                        &row.try_get::<String, _>("body_md")?,
                    )
                    .await?;
                    message_body = Some(body);
                    Some(String::new())
                } else {
                    None
                }
            }
            "PROJECT" => {
                sqlx::query_scalar("SELECT name FROM penfii.projects WHERE id=$1")
                    .bind(id)
                    .fetch_optional(&mut *conn)
                    .await?
            }
            "FILE" => {
                sqlx::query_scalar(
                    "SELECT filename FROM penfii.files WHERE id=$1 AND deleted_at IS NULL",
                )
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?
            }
            "DOC" => {
                sqlx::query_scalar(
                    "SELECT title FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
                )
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?
            }
            _ => None,
        };
        // Skipped where the subject is gone since the visibility check.
        let Some(title) = title else { continue };
        let actor_value = match row.decision.get("actorId").and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()) {
            // `kind` is `INTEGRATION` for a webhook, whose name is chosen by whoever made it (M50).
            Some(user) => sqlx::query("SELECT id, display_name, kind FROM penfii.users WHERE id=$1")
                .bind(user)
                .fetch_optional(&mut *conn)
                .await?
                .map(|r| -> Result<_, sqlx::Error> {
                    Ok(json!({"id": r.try_get::<Uuid, _>("id")?, "name": r.try_get::<String, _>("display_name")?, "kind": r.try_get::<String, _>("kind")?}))
                })
                .transpose()?,
            None => None,
        };
        let link = match kind.as_str() {
            "TICKET" => {
                // Not every notification kind recorded the Project when it was made (a comment does not);
                // the Ticket knows it, and a link without it opens nothing.
                let recorded = row
                    .decision
                    .get("projectId")
                    .filter(|v| !v.is_null())
                    .cloned();
                let project = match recorded {
                    Some(value) => value,
                    None => sqlx::query_scalar::<_, Uuid>(
                        "SELECT project_id FROM penfii.tickets WHERE id=$1",
                    )
                    .bind(id)
                    .fetch_optional(&mut *conn)
                    .await?
                    .map_or(Value::Null, |p| json!(p)),
                };
                let mut link = json!({"type": "ticket", "ticketId": id, "projectId": project});
                // A mention is read where it was written. Older clients open the Ticket.
                if row.kind == "mention.user"
                    && let Some(comment) = row.decision.get("commentId").filter(|v| !v.is_null())
                {
                    link["commentId"] = comment.clone();
                }
                link
            }
            "MESSAGE" => json!({
                "type": "message", "messageId": id,
                "conversationId": row.decision.get("conversationId"),
                "threadRootId": row.decision.get("threadRootId"),
            }),
            "FILE" => {
                json!({"type": "message", "conversationId": row.decision.get("conversationId"), "messageId": row.decision.get("messageId"), "threadRootId": row.decision.get("threadRootId")})
            }
            "DOC" => {
                json!({"type": "doc", "docId": id, "commentId": row.decision.get("commentId")})
            }
            _ => json!({"type": "project", "projectId": id}),
        };
        let mut params = row.decision.clone();
        if let Some(map) = params.as_object_mut() {
            map.remove("subject");
            map.remove("actorId");
        }
        let archived_at = (row.state == "ARCHIVED").then(|| row.sort_at_or_archived());
        if let Some(body) = message_body.take() {
            bodies.push((out.len(), body));
        }
        out.push(InboxItem {
            id: row.id,
            kind: row.kind,
            state: row.state,
            snoozed_until: row.snoozed_until,
            archived_at,
            created_at: row.created_at,
            version: row.version,
            actor: actor_value,
            subject: json!({"kind": kind, "id": id, "title": title}),
            params,
            link,
            place: None,
        });
    }
    let texts: Vec<&str> = bodies.iter().map(|(_, b)| b.as_str()).collect();
    let labels = crate::message_view::Labels::for_bodies(conn, actor, workspace_id, &texts).await?;
    for (index, body) in &bodies {
        out[*index].subject["title"] = json!(labels.excerpt(body, 120));
    }
    let conversation_of = |item: &InboxItem| {
        item.link
            .get("conversationId")
            .and_then(Value::as_str)
            .and_then(|c| Uuid::parse_str(c).ok())
    };
    let conversations: Vec<Uuid> = out.iter().filter_map(conversation_of).collect();
    let places = crate::message_view::conversation_places(conn, actor, &conversations).await?;
    for item in &mut out {
        if let Some(conversation) = conversation_of(item) {
            let thread = item.link.get("threadRootId").is_some_and(|t| !t.is_null());
            item.place = crate::message_view::place(&places, conversation, thread);
            if item.place.is_none() {
                // A conversation the person may not read (left since): the row neither names it nor leads into it.
                // A message link without a conversation opens nothing; reading the row still works.
                for value in [&mut item.link, &mut item.params] {
                    if let Some(map) = value.as_object_mut() {
                        for key in ["conversationId", "messageId", "threadRootId"] {
                            if map.contains_key(key) {
                                map.insert(key.into(), Value::Null);
                            }
                        }
                    }
                }
            }
        }
    }
    // A rule that a closed channel stopped names the channel (PFI-178), but only to a person who may read it now: the name
    // was kept when the item was made, and reading access can change after that. The channel may have another name by now
    // (PFI-360): the row says the present one, never one from a time in which the reader could not read it.
    let named_channels: Vec<Uuid> = out
        .iter()
        .filter_map(|item| {
            item.params.get("targetName").filter(|n| !n.is_null())?;
            item.params
                .get("targetId")
                .and_then(Value::as_str)
                .and_then(|c| Uuid::parse_str(c).ok())
        })
        .collect();
    if !named_channels.is_empty() {
        let readable: Vec<Uuid> = crate::visibility::channels(conn, actor, &named_channels)
            .await?
            .into_iter()
            .collect();
        let names: HashMap<Uuid, String> =
            sqlx::query_as("SELECT id, name FROM penfii.channels WHERE id = ANY($1)")
                .bind(&readable)
                .fetch_all(&mut *conn)
                .await?
                .into_iter()
                .collect();
        for item in &mut out {
            let name = item
                .params
                .get("targetId")
                .and_then(Value::as_str)
                .and_then(|c| Uuid::parse_str(c).ok())
                .and_then(|c| names.get(&c));
            if let Some(map) = item.params.as_object_mut() {
                match name {
                    Some(name) if map.get("targetName").is_some_and(|n| !n.is_null()) => {
                        map.insert("targetName".into(), json!(name));
                    }
                    Some(_) => {}
                    None => {
                        map.remove("targetName");
                    }
                }
            }
        }
    }
    // A released dependency names the finished predecessor, which its recipient, who sees the freed Ticket, may not.
    let predecessor = |item: &InboxItem| {
        item.params
            .get("predecessorId")
            .and_then(Value::as_str)
            .and_then(|id| Uuid::parse_str(id).ok())
    };
    let predecessors: Vec<Uuid> = out.iter().filter_map(predecessor).collect();
    if !predecessors.is_empty() {
        let readable = crate::visibility::tickets_in_any_state(conn, actor, &predecessors).await?;
        for item in &mut out {
            if predecessor(item).is_some_and(|id| !readable.contains(&id))
                && let Some(map) = item.params.as_object_mut()
            {
                map.remove("predecessorId");
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Command {
    Read,
    Unread,
    Archive,
    Unarchive,
    Snooze(DateTime<Utc>),
}

pub async fn command(
    pool: &PgPool,
    actor: Uuid,
    item_id: Uuid,
    expected_version: i64,
    command: Command,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "SELECT state, snoozed_until, archived_at, version FROM penfii.inbox_items WHERE id=$1 AND recipient_id=$2 FOR UPDATE",
    )
    .bind(item_id)
    .bind(actor)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let (state, snoozed, archived_at, version): (
        String,
        Option<DateTime<Utc>>,
        Option<DateTime<Utc>>,
        i64,
    ) = (
        row.try_get("state")?,
        row.try_get("snoozed_until")?,
        row.try_get("archived_at")?,
        row.try_get("version")?,
    );
    if version != expected_version {
        let mut extra = serde_json::Map::new();
        extra.insert("currentVersion".into(), json!(version));
        return Err(CoreError::conflict_extra(
            "version_conflict",
            "this item changed",
            extra,
        ));
    }
    let (next_state, next_snooze) = match command {
        Command::Read => ("READ", None),
        Command::Unread => ("UNREAD", None),
        Command::Archive => ("ARCHIVED", None),
        Command::Unarchive => ("READ", None),
        Command::Snooze(until) => {
            // An archived item comes back by hand (`unarchive`), not by a timer.
            if state == "ARCHIVED" {
                return Err(CoreError::validation("an archived item cannot be snoozed"));
            }
            if until <= Utc::now() {
                return Err(CoreError::validation("snooze until a time in the future"));
            }
            // Coming back, it is unread again.
            ("UNREAD", Some(until))
        }
    };
    // Recorded when it is archived, kept while it stays archived, cleared when it leaves the archive.
    let next_archived = if next_state == "ARCHIVED" {
        Some(match archived_at {
            Some(at) => at,
            // Stored, so it is the database's clock.
            None => {
                sqlx::query_scalar::<_, DateTime<Utc>>("SELECT now()")
                    .fetch_one(&mut *tx)
                    .await?
            }
        })
    } else {
        None
    };
    let (version, state_out, snooze_out, archived_out) = if next_state == state
        && next_snooze == snoozed
    {
        (version, state, snoozed, archived_at)
    } else {
        sqlx::query("UPDATE penfii.inbox_items SET state=$2, snoozed_until=$3, archived_at=$4, version=version+1 WHERE id=$1")
                .bind(item_id)
                .bind(next_state)
                .bind(next_snooze)
                .bind(next_archived)
                .execute(&mut *tx)
                .await?;
        (
            version + 1,
            next_state.to_owned(),
            next_snooze,
            next_archived,
        )
    };
    tx.commit().await?;
    Ok(
        json!({"id": item_id, "state": state_out, "snoozedUntil": snooze_out, "archivedAt": archived_out, "version": version}),
    )
}

pub async fn read_all(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    filter: &str,
) -> Result<i64, CoreError> {
    let kinds: Option<Vec<String>> =
        kinds_for_filter(filter)?.map(|k| k.iter().map(|s| (*s).to_owned()).collect());
    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let done = sqlx::query(
        "UPDATE penfii.inbox_items SET state='READ', version=version+1
         WHERE recipient_id=$1 AND workspace_id=$2 AND state='UNREAD'
           AND (snoozed_until IS NULL OR snoozed_until <= now())
           AND ($3::text[] IS NULL OR notification_kind = ANY($3))",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(kinds)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected() as i64)
}
