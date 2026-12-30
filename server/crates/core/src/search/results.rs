//! What of the hits the person may be shown, and how each is shown.

use super::docs;
use super::korean;
use super::{Candidate, MARK_CLOSE, MARK_OPEN, SearchError, SearchResult, Segment};
use crate::visibility::{self, ArchivedKind};
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn segments(fragment: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut hit = false;
    let mut current = String::new();
    for ch in fragment.chars() {
        if ch == MARK_OPEN || ch == MARK_CLOSE {
            if !current.is_empty() {
                out.push(Segment {
                    text: std::mem::take(&mut current),
                    hit,
                });
            }
            hit = ch == MARK_OPEN;
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        out.push(Segment { text: current, hit });
    }
    out
}

fn excerpt(text: &str, limit: usize) -> Vec<Segment> {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = flat.chars().take(limit).collect();
    if cut.is_empty() {
        return Vec::new();
    }
    vec![Segment {
        text: if flat.chars().count() > limit {
            format!("{cut}…")
        } else {
            cut
        },
        hit: false,
    }]
}

/// The source a file result opens: the first one the person can read, a message before a Ticket and
/// a Ticket before a Doc page (its body before its comments). Only one is set.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct FileLink {
    /// (message, conversation, thread root of a reply)
    message: Option<(Uuid, Uuid, Option<Uuid>)>,
    /// (Ticket, Project)
    ticket: Option<(Uuid, Uuid)>,
    /// (page, comment)
    doc: Option<(Uuid, Option<Uuid>)>,
}

/// What the person may be shown of one round of candidates, and where each file of it opens.
#[derive(Default)]
pub(super) struct Visible {
    pub(super) ids: HashSet<(String, Uuid)>,
    /// The ones of `ids` that sit in an archived place (only when archived places were asked for; else none are shown).
    pub(super) archived: HashSet<Uuid>,
    pub(super) file_links: HashMap<Uuid, FileLink>,
}

/// The shared visibility service decides, per kind, which candidates may be shown.
pub(super) async fn visible_candidates(
    conn: &mut PgConnection,
    actor: Uuid,
    batch: &[&Candidate],
    include_archived: bool,
) -> Result<Visible, SearchError> {
    let ids_of = |kind: &str, space: Option<&str>| -> Vec<Uuid> {
        batch
            .iter()
            .filter(|c| c.kind == kind && (space.is_none() || c.space_kind.as_deref() == space))
            .map(|c| c.id)
            .collect()
    };
    let mut visible = Visible::default();
    let found = visibility::messages(&mut *conn, actor, &ids_of("message", None)).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::Message,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("message".into(), id));
    }
    let found = visibility::tickets(&mut *conn, actor, &ids_of("ticket", None)).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::Ticket,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("ticket".into(), id));
    }
    visible.file_links =
        readable_files(&mut *conn, actor, &ids_of("file", None), include_archived).await?;
    for id in visible.file_links.keys() {
        visible.ids.insert(("file".into(), *id));
    }
    let found = visibility::views(&mut *conn, actor, &ids_of("view", None)).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::View,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("view".into(), id));
    }
    let found = visibility::docs(&mut *conn, actor, &ids_of("doc", None)).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::Doc,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("doc".into(), id));
    }
    let found = visibility::channels(&mut *conn, actor, &ids_of("space", Some("CHANNEL"))).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::Channel,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("space".into(), id));
    }
    let found = visibility::projects(&mut *conn, actor, &ids_of("space", Some("PROJECT"))).await?;
    for id in archived_filter(
        &mut *conn,
        include_archived,
        ArchivedKind::Project,
        found,
        &mut visible.archived,
    )
    .await?
    {
        visible.ids.insert(("space".into(), id));
    }
    for id in visibility::teams(&mut *conn, actor, &ids_of("space", Some("TEAM"))).await? {
        visible.ids.insert(("space".into(), id));
    }
    Ok(visible)
}

/// The candidates of one kind left after archived places are dropped. When archived places are asked for, all of them
/// are left and the ones that are in an archived place are added to `marked` (their result says so).
async fn archived_filter(
    conn: &mut PgConnection,
    include_archived: bool,
    kind: ArchivedKind,
    found: HashSet<Uuid>,
    marked: &mut HashSet<Uuid>,
) -> Result<Vec<Uuid>, SearchError> {
    let found: Vec<Uuid> = found.into_iter().collect();
    let archived = visibility::in_archived_places(conn, kind, &found).await?;
    if include_archived {
        marked.extend(archived);
        return Ok(found);
    }
    Ok(found
        .into_iter()
        .filter(|id| !archived.contains(id))
        .collect())
}

/// Files the person may find: available, and in at least one place they can open now (the rule the
/// index is built with, [`docs::file_sources`]). Being allowed to download a file is wider (a Doc
/// keeps files of its Versions, and a file may sit where this person cannot look); a result never
/// names a place the person cannot open.
async fn readable_files(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
    include_archived: bool,
) -> Result<HashMap<Uuid, FileLink>, SearchError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let available: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.files WHERE id = ANY($1) AND state = 'AVAILABLE' AND deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let sources = docs::file_sources(conn, &available).await?;
    let mut messages = Vec::new();
    let mut tickets = Vec::new();
    let mut pages = Vec::new();
    for found in sources.values() {
        messages.extend(found.messages.iter().map(|(message, _, _)| *message));
        tickets.extend(found.tickets.iter().map(|(ticket, _)| *ticket));
        pages.extend(found.doc_bodies.iter().copied());
        pages.extend(found.doc_comments.iter().map(|(_, page)| *page));
    }
    let mut messages = visibility::messages(conn, actor, &messages).await?;
    let mut tickets = visibility::tickets(conn, actor, &tickets).await?;
    let mut pages = visibility::docs(conn, actor, &pages).await?;
    if !include_archived {
        // A file in an archived place is found only when archived places are asked for.
        for (kind, set) in [
            (ArchivedKind::Message, &mut messages),
            (ArchivedKind::Ticket, &mut tickets),
            (ArchivedKind::Doc, &mut pages),
        ] {
            let found: Vec<Uuid> = set.iter().copied().collect();
            for id in visibility::in_archived_places(conn, kind, &found).await? {
                set.remove(&id);
            }
        }
    }
    let mut out = HashMap::new();
    for (file, found) in sources {
        let link =
            if let Some(message) = found.messages.iter().find(|(m, _, _)| messages.contains(m)) {
                FileLink {
                    message: Some(*message),
                    ..FileLink::default()
                }
            } else if let Some(ticket) = found.tickets.iter().find(|(t, _)| tickets.contains(t)) {
                FileLink {
                    ticket: Some(*ticket),
                    ..FileLink::default()
                }
            } else if let Some(page) = found.doc_bodies.iter().find(|p| pages.contains(p)) {
                FileLink {
                    doc: Some((*page, None)),
                    ..FileLink::default()
                }
            } else if let Some((comment, page)) =
                found.doc_comments.iter().find(|(_, p)| pages.contains(p))
            {
                FileLink {
                    doc: Some((*page, Some(*comment))),
                    ..FileLink::default()
                }
            } else {
                continue;
            };
        out.insert(file, link);
    }
    Ok(out)
}

/// Rows of one kind by id, read with one statement.
async fn rows_by_id(
    conn: &mut PgConnection,
    sql: &str,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, PgRow>, SearchError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut out = HashMap::new();
    for row in sqlx::query(sql).bind(ids).fetch_all(&mut *conn).await? {
        out.insert(row.try_get("id")?, row);
    }
    Ok(out)
}

/// The names of the others in each of these conversations that is a DM.
async fn dm_names(
    conn: &mut PgConnection,
    actor: Uuid,
    conversations: &[Uuid],
) -> Result<HashMap<Uuid, Vec<String>>, SearchError> {
    let mut out: HashMap<Uuid, Vec<String>> = HashMap::new();
    if conversations.is_empty() {
        return Ok(out);
    }
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT dm.conversation_id, u.display_name FROM penfii.dm_members dm
         JOIN penfii.users u ON u.id = dm.user_id
         WHERE dm.conversation_id = ANY($1) AND dm.user_id <> $2
         ORDER BY u.display_name, u.id",
    )
    .bind(conversations)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    for (conversation, name) in rows {
        out.entry(conversation).or_default().push(name);
    }
    Ok(out)
}

/// Reads what is shown from PostgreSQL. Nothing shown comes from the index except the highlight,
/// and the highlight is dropped when the index is behind the current version. It is one snapshot, and each hit is
/// checked again in it: a name, title or text is never read in a state in which the person could not see the hit.
/// A hit that is no longer theirs is left out, and a file opens where this check says. Each kind is read with
/// one statement for the whole page, whatever its length; the results keep the order they were found in,
/// and one that is gone by now is left out.
pub(super) async fn display(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    collected: Vec<(Candidate, Option<String>, Option<FileLink>)>,
    matched: &HashMap<Uuid, String>,
    include_archived: bool,
) -> Result<Vec<SearchResult>, SearchError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let found: Vec<&Candidate> = collected.iter().map(|(c, _, _)| c).collect();
    let visible = visible_candidates(&mut tx, actor, &found, include_archived).await?;
    let collected: Vec<(Candidate, Option<String>, Option<FileLink>)> = collected
        .into_iter()
        .filter(|(c, _, _)| visible.ids.contains(&(c.kind.clone(), c.id)))
        .map(|(c, highlight, _)| {
            let link = visible.file_links.get(&c.id).copied();
            (c, highlight, link)
        })
        .collect();
    let ids_of = |kind: &str, space: Option<&str>| -> Vec<Uuid> {
        collected
            .iter()
            .filter(|(c, _, _)| {
                c.kind == kind && (space.is_none() || c.space_kind.as_deref() == space)
            })
            .map(|(c, _, _)| c.id)
            .collect()
    };
    let messages = rows_by_id(
        &mut tx,
        "SELECT m.id, m.conversation_id, m.thread_root_id, m.version, m.body_md, m.created_at,
                COALESCE(m.edited_at, m.created_at) AS updated_at, u.display_name, u.kind AS author_kind,
                ch.name AS channel_name, c.kind AS conv_kind
         FROM penfii.messages m JOIN penfii.users u ON u.id=m.author_id
         JOIN penfii.conversations c ON c.id=m.conversation_id
         LEFT JOIN penfii.channels ch ON ch.id=c.id WHERE m.id = ANY($1)",
        &ids_of("message", None),
    )
    .await?;
    let tickets = rows_by_id(
        &mut tx,
        "SELECT t.id, t.public_key, t.title, t.description_md, t.revision_no, t.project_id, t.created_at, t.updated_at, p.name AS project_name,
                ws.name AS status_name, ws.category, au.display_name AS assignee_name
         FROM penfii.tickets t JOIN penfii.projects p ON p.id=t.project_id
         JOIN penfii.workflow_statuses ws ON ws.id=t.status_id
         LEFT JOIN penfii.users au ON au.id=t.assignee_id WHERE t.id = ANY($1)",
        &ids_of("ticket", None),
    )
    .await?;
    let mut spaces = rows_by_id(
        &mut tx,
        "SELECT id, name, NULL::text AS description, id AS project_id, NULL::uuid AS team_id FROM penfii.projects WHERE id = ANY($1)",
        &ids_of("space", Some("PROJECT")),
    )
    .await?;
    spaces.extend(
        rows_by_id(
            &mut tx,
            "SELECT id, name, NULL::text AS description, NULL::uuid AS project_id, id AS team_id FROM penfii.teams WHERE id = ANY($1)",
            &ids_of("space", Some("TEAM")),
        )
        .await?,
    );
    // A Space without a kind was a channel before kinds were written down.
    let channel_ids: Vec<Uuid> = collected
        .iter()
        .filter(|(c, _, _)| {
            c.kind == "space" && !matches!(c.space_kind.as_deref(), Some("PROJECT" | "TEAM"))
        })
        .map(|(c, _, _)| c.id)
        .collect();
    let channels = rows_by_id(
        &mut tx,
        "SELECT id, name, description, project_id, team_id FROM penfii.channels WHERE id = ANY($1)",
        &channel_ids,
    )
    .await?;
    let files = rows_by_id(
        &mut tx,
        "SELECT f.id, f.filename, f.byte_size, f.detected_mime, f.created_at, u.display_name
         FROM penfii.files f JOIN penfii.users u ON u.id=f.created_by WHERE f.id = ANY($1)",
        &ids_of("file", None),
    )
    .await?;
    let pages = rows_by_id(
        &mut tx,
        "SELECT d.id, d.title, d.content_md, d.revision_no, d.project_id, d.parent_id, d.created_at, d.updated_at, u.display_name
         FROM penfii.doc_pages d JOIN penfii.users u ON u.id = d.created_by
         WHERE d.id = ANY($1) AND d.deleted_at IS NULL",
        &ids_of("doc", None),
    )
    .await?;
    let views = rows_by_id(
        &mut tx,
        "SELECT id, name, scope, target_kind, project_id, team_id, created_at FROM penfii.project_views WHERE id = ANY($1) AND deleted_at IS NULL",
        &ids_of("view", None),
    )
    .await?;
    // Where each file result opens, by name: only that place, the one the person was found able to open.
    let links: Vec<FileLink> = collected.iter().filter_map(|(_, _, link)| *link).collect();
    let linked_conversations: Vec<Uuid> = links
        .iter()
        .filter_map(|link| link.message.map(|m| m.1))
        .collect();
    let linked_channels = rows_by_id(
        &mut tx,
        "SELECT id, name FROM penfii.channels WHERE id = ANY($1)",
        &linked_conversations,
    )
    .await?;
    let linked_tickets = rows_by_id(
        &mut tx,
        "SELECT id, public_key || ' ' || title AS name FROM penfii.tickets WHERE id = ANY($1)",
        &links
            .iter()
            .filter_map(|link| link.ticket.map(|t| t.0))
            .collect::<Vec<_>>(),
    )
    .await?;
    let linked_pages = rows_by_id(
        &mut tx,
        "SELECT id, title AS name FROM penfii.doc_pages WHERE id = ANY($1) AND deleted_at IS NULL",
        &links
            .iter()
            .filter_map(|link| link.doc.map(|d| d.0))
            .collect::<Vec<_>>(),
    )
    .await?;
    // Who else is in each DM of the page: the messages found, and the files that open in one.
    let conversations: Vec<Uuid> = messages
        .values()
        .map(|row| row.try_get("conversation_id"))
        .collect::<Result<Vec<Uuid>, _>>()?
        .into_iter()
        .chain(linked_conversations.iter().copied())
        .collect();
    let dm_names = dm_names(&mut tx, actor, &conversations).await?;
    // L23: the text of each message, Ticket and Doc as this person may read it, and the names of
    // the people, Tickets and Docs it refers to, looked up once for the whole page.
    let mut bodies: std::collections::HashMap<Uuid, String> = std::collections::HashMap::new();
    for (candidate, _, _) in &collected {
        let (row, body_kind, version_column, text_column) = match candidate.kind.as_str() {
            "message" => (messages.get(&candidate.id), "message", "version", "body_md"),
            "ticket" => (
                tickets.get(&candidate.id),
                "ticket",
                "revision_no",
                "description_md",
            ),
            "doc" => (pages.get(&candidate.id), "doc", "revision_no", "content_md"),
            _ => continue,
        };
        let Some(row) = row else { continue };
        let body = crate::restricted::viewer_text(
            &mut tx,
            actor,
            crate::restricted::Body::new(body_kind, candidate.id, row.try_get(version_column)?),
            &row.try_get::<String, _>(text_column)?,
        )
        .await?;
        bodies.insert(candidate.id, body);
    }
    let texts: Vec<&str> = bodies.values().map(String::as_str).collect();
    let labels =
        crate::message_view::Labels::for_bodies(&mut tx, actor, workspace_id, &texts).await?;
    // Everything is read. What follows only works on the texts, which takes a while when they are long.
    tx.commit().await?;
    let named = |id: Uuid| labels.index_text(bodies.get(&id).map_or("", String::as_str), 4096);
    let mut out = Vec::new();
    for (candidate, highlight, file_link) in collected {
        let snippet_of = |current_version: i64, text: &str, title: &str| -> Vec<Segment> {
            match &highlight {
                Some(fragment) if candidate.source_version >= current_version => {
                    // L4: a mark in Hangul covers the whole word ("온보딩", not "보딩").
                    let parts = segments(&korean::widen_marks(fragment, MARK_OPEN, MARK_CLOSE));
                    let plain: String = parts.iter().map(|part| part.text.as_str()).collect();
                    if text.contains(&plain) || title.contains(&plain) {
                        parts
                    } else {
                        excerpt(text, 160)
                    }
                }
                _ => excerpt(text, 160),
            }
        };
        let result = match candidate.kind.as_str() {
            "message" => {
                let Some(row) = messages.get(&candidate.id) else {
                    continue;
                };
                let version: i64 = row.try_get("version")?;
                let text = named(candidate.id);
                let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
                SearchResult {
                    kind: "message".into(),
                    id: candidate.id,
                    title: row.try_get("display_name")?,
                    subtitle: row.try_get::<Option<String>, _>("channel_name")?,
                    snippet: snippet_of(version, &text, ""),
                    created_at: Some(created.to_rfc3339()),
                    archived: false,
                    fields: json!({
                        "dmWith": dm_names.get(&row.try_get::<Uuid, _>("conversation_id")?),
                        "updatedAt": row
                            .try_get::<chrono::DateTime<chrono::Utc>, _>("updated_at")?
                            .to_rfc3339(),
                        "conversationId": row.try_get::<Uuid, _>("conversation_id")?,
                        "threadRootId": row.try_get::<Option<Uuid>, _>("thread_root_id")?,
                        "conversationKind": row.try_get::<String, _>("conv_kind")?,
                        // `INTEGRATION` for a webhook's message: its name is chosen by whoever made the webhook (M50).
                        "authorKind": row.try_get::<String, _>("author_kind")?,
                    }),
                }
            }
            "ticket" => {
                let Some(row) = tickets.get(&candidate.id) else {
                    continue;
                };
                let version: i64 = row.try_get("revision_no")?;
                let description = named(candidate.id);
                let title: String = row.try_get("title")?;
                let snippet = snippet_of(version, &description, &title);
                let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
                let key: String = row.try_get("public_key")?;
                // Only when the Ticket was found by a Key it no longer has.
                let matched_key = matched
                    .get(&candidate.id)
                    .filter(|typed| !typed.eq_ignore_ascii_case(&key));
                SearchResult {
                    kind: "ticket".into(),
                    id: candidate.id,
                    title,
                    subtitle: Some(format!(
                        "{} · {}",
                        row.try_get::<String, _>("public_key")?,
                        row.try_get::<String, _>("project_name")?
                    )),
                    snippet,
                    created_at: Some(created.to_rfc3339()),
                    archived: false,
                    fields: {
                        let mut fields = json!({
                            "key": key,
                            "updatedAt": row
                                .try_get::<chrono::DateTime<chrono::Utc>, _>("updated_at")?
                                .to_rfc3339(),
                            "projectId": row.try_get::<Uuid, _>("project_id")?,
                            "statusName": row.try_get::<String, _>("status_name")?,
                            "statusCategory": row.try_get::<String, _>("category")?,
                            "assigneeName": row.try_get::<Option<String>, _>("assignee_name")?,
                        });
                        if let Some(previous) = matched_key {
                            fields["matchedKey"] = json!(previous);
                        }
                        fields
                    },
                }
            }
            "space" => {
                let kind = candidate.space_kind.clone().unwrap_or_default();
                let row = match kind.as_str() {
                    "PROJECT" | "TEAM" => spaces.get(&candidate.id),
                    _ => channels.get(&candidate.id),
                };
                let Some(row) = row else { continue };
                let description: Option<String> = row.try_get("description")?;
                SearchResult {
                    kind: "space".into(),
                    id: candidate.id,
                    title: row.try_get("name")?,
                    subtitle: Some(kind.to_lowercase()),
                    snippet: excerpt(description.as_deref().unwrap_or(""), 160),
                    created_at: None,
                    archived: false,
                    fields: json!({
                        "spaceKind": kind,
                        "projectId": row.try_get::<Option<Uuid>, _>("project_id")?,
                        "teamId": row.try_get::<Option<Uuid>, _>("team_id")?,
                    }),
                }
            }
            "file" => {
                let Some(row) = files.get(&candidate.id) else {
                    continue;
                };
                // Where it opens was found when the candidate was checked, among the places this
                // person can open; a file with none was not collected.
                let link = file_link.unwrap_or_default();
                let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
                let conversation = link.message.map(|l| l.1);
                let channel = conversation.and_then(|id| linked_channels.get(&id));
                let place = channel
                    .or_else(|| link.ticket.and_then(|t| linked_tickets.get(&t.0)))
                    .or_else(|| link.doc.and_then(|d| linked_pages.get(&d.0)));
                SearchResult {
                    kind: "file".into(),
                    id: candidate.id,
                    title: row.try_get("filename")?,
                    subtitle: Some(row.try_get::<String, _>("display_name")?),
                    snippet: Vec::new(),
                    created_at: Some(created.to_rfc3339()),
                    archived: false,
                    fields: json!({
                        "byteSize": row.try_get::<i64, _>("byte_size")?,
                        "mime": row.try_get::<Option<String>, _>("detected_mime")?,
                        "placeName": place
                            .map(|row| row.try_get::<String, _>("name"))
                            .transpose()?,
                        "conversationKind": conversation
                            .map(|_| if channel.is_some() { "CHANNEL" } else { "DM" }),
                        "dmWith": conversation.and_then(|id| dm_names.get(&id)),
                        "messageId": link.message.map(|l| l.0),
                        "conversationId": link.message.map(|l| l.1),
                        "threadRootId": link.message.and_then(|l| l.2),
                        "ticketId": link.ticket.map(|t| t.0),
                        "projectId": link.ticket.map(|t| t.1),
                        "docId": link.doc.map(|d| d.0),
                        "commentId": link.doc.and_then(|d| d.1),
                    }),
                }
            }
            "doc" => {
                let Some(row) = pages.get(&candidate.id) else {
                    continue;
                };
                let version: i64 = row.try_get("revision_no")?;
                let body = named(candidate.id);
                let title: String = row.try_get("title")?;
                let snippet = snippet_of(version, &body, &title);
                let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
                let updated: chrono::DateTime<chrono::Utc> = row.try_get("updated_at")?;
                SearchResult {
                    kind: "doc".into(),
                    id: candidate.id,
                    title,
                    subtitle: Some(row.try_get::<String, _>("display_name")?),
                    snippet,
                    created_at: Some(created.to_rfc3339()),
                    archived: false,
                    fields: json!({
                        "projectId": row.try_get::<Option<Uuid>, _>("project_id")?,
                        "parentId": row.try_get::<Option<Uuid>, _>("parent_id")?,
                        "updatedAt": updated.to_rfc3339(),
                        "authorName": row.try_get::<String, _>("display_name")?,
                    }),
                }
            }
            "view" => {
                let Some(row) = views.get(&candidate.id) else {
                    continue;
                };
                let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
                SearchResult {
                    kind: "view".into(),
                    id: candidate.id,
                    title: row.try_get("name")?,
                    subtitle: Some(row.try_get::<String, _>("scope")?),
                    snippet: Vec::new(),
                    created_at: Some(created.to_rfc3339()),
                    archived: false,
                    fields: json!({
                        "targetKind": row.try_get::<String, _>("target_kind")?,
                        "projectId": row.try_get::<Option<Uuid>, _>("project_id")?,
                        "teamId": row.try_get::<Option<Uuid>, _>("team_id")?,
                    }),
                }
            }
            _ => continue,
        };
        out.push(SearchResult {
            archived: visible.archived.contains(&result.id),
            ..result
        });
    }
    Ok(out)
}
