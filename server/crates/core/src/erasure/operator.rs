//! What an operator does about erased content (`admin-cli`).
//!
//! * [`export`]: the list of what has been erased for good, as ids only, to keep apart from the backups.
//! * [`apply`]: erases the listed things again in a database restored from a backup that still had them.
//! * [`scrub`]: removes copies that earlier releases left behind.
//!
//! [`apply`] and [`scrub`] change rows only when asked to. Otherwise they do the same work in transactions that are
//! rolled back, so what they report is what they would do. Both need the schema owner's connection, because old audit
//! entries are changed and the runtime role may not do that.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::{
    Counts, Reapplied, add, allow_closed_project, erase_copies, erase_events, erase_sent_copies,
};
use crate::error::CoreError;
use crate::platform::ChangeOf;
use crate::space_lifecycle::Kind;

/// The kinds of the list, in the order [`apply`] takes them: a comment before its Ticket or page, a Ticket or page
/// before the Project it may be in, a channel last (Tickets bound to a private channel have to be gone first).
const KINDS: [&str; 8] = [
    "ticketComment",
    "docComment",
    "docRecord",
    "docTemplate",
    "ticket",
    "doc",
    "project",
    "channel",
];

/// Everything erased for good in this database, one JSON object per line:
/// `{"kind":"ticket","id":"…","workspaceId":"…","at":"2026-01-01T00:00:00.000000Z"}`. No titles, names, keys or
/// people. The same database gives the same text, in the order of the time, and lists can be concatenated. A Project
/// or channel has no row left, so it is read from the audit log. Every Ticket, page and channel that went with a
/// Project is listed on its own, from the events of that deletion: it may have been somewhere else when an older
/// backup was made, and only what the list names is erased.
pub async fn export(pool: &PgPool) -> Result<String, CoreError> {
    let rows = sqlx::query(
        "SELECT kind, id, workspace_id, min(at) AS at FROM (
             SELECT 'ticket' AS kind, id, workspace_id, purged_at AS at
               FROM penfii.tickets WHERE purged_at IS NOT NULL
             UNION ALL SELECT 'doc', id, workspace_id, purged_at FROM penfii.doc_pages WHERE purged_at IS NOT NULL
             UNION ALL SELECT lower(target_kind), target_id, workspace_id, occurred_at FROM penfii.audit_entries
               WHERE action_code IN ('ticket.purged', 'doc.purged', 'channel.purged', 'project.purged')
                 AND workspace_id IS NOT NULL AND target_id IS NOT NULL
             UNION ALL SELECT lower(e.target_kind), e.target_id, e.workspace_id, e.occurred_at
               FROM penfii.domain_events e
               WHERE e.target_kind IN ('TICKET', 'DOC', 'CHANNEL')
                 AND e.event_kind IN ('ticket.purged', 'doc.deleted', 'channel.purged')
                 -- A page in the trash is `doc.deleted` too, and keeps its row.
                 AND (e.event_kind <> 'doc.deleted'
                      OR NOT EXISTS (SELECT 1 FROM penfii.doc_pages p WHERE p.id = e.target_id))
             UNION ALL SELECT 'ticketComment', c.id, t.workspace_id, c.deleted_at
               FROM penfii.ticket_comments c JOIN penfii.tickets t ON t.id = c.ticket_id
               WHERE c.deleted_at IS NOT NULL AND t.purged_at IS NULL
             UNION ALL SELECT 'docComment', c.id, p.workspace_id, c.deleted_at
               FROM penfii.doc_comments c JOIN penfii.doc_pages p ON p.id = c.page_id
               WHERE c.deleted_at IS NOT NULL
             UNION ALL SELECT 'docTemplate', id, workspace_id, deleted_at
               FROM penfii.doc_templates WHERE deleted_at IS NOT NULL
             -- A deleted record of a page that is still there; an erased page's records went with it.
             UNION ALL SELECT 'docRecord', r.id, p.workspace_id, r.deleted_at
               FROM penfii.doc_records r JOIN penfii.doc_pages p ON p.id = r.page_id
               WHERE r.deleted_at IS NOT NULL
         ) AS erased
         GROUP BY kind, id, workspace_id
         ORDER BY at, kind, id",
    )
    .fetch_all(pool)
    .await?;
    let mut text = String::new();
    for row in rows {
        // Written by hand so that the order of the fields is part of the format.
        let kind: String = row.try_get("kind")?;
        let id: Uuid = row.try_get("id")?;
        let workspace: Uuid = row.try_get("workspace_id")?;
        let at: DateTime<Utc> = row.try_get("at")?;
        let at = at.to_rfc3339_opts(SecondsFormat::Micros, true);
        text.push_str(&format!(
            "{{\"kind\":\"{kind}\",\"id\":\"{id}\",\"workspaceId\":\"{workspace}\",\"at\":\"{at}\"}}\n"
        ));
    }
    Ok(text)
}

/// One thing of the list.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Entry {
    order: usize,
    workspace_id: Uuid,
    id: Uuid,
}

/// Reads a list, or several put together. A line that cannot be read stops everything: a list that is only partly
/// understood must not look applied.
fn parse(list: &str) -> Result<BTreeSet<Entry>, CoreError> {
    let mut entries = BTreeSet::new();
    for (index, line) in list.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let entry = serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|value| {
                let id = |key: &str| value.get(key)?.as_str()?.parse::<Uuid>().ok();
                let kind = value.get("kind")?.as_str()?;
                Some(Entry {
                    order: KINDS.iter().position(|known| *known == kind)?,
                    workspace_id: id("workspaceId")?,
                    id: id("id")?,
                })
            })
            .ok_or_else(|| {
                CoreError::validation(format!(
                    "line {} is not an entry of an erasure list; nothing was done",
                    index + 1
                ))
            })?;
        entries.insert(entry);
    }
    Ok(entries)
}

/// Something a Project still holds that the list does not name, so the Project is not erased.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holding {
    pub project_id: Uuid,
    /// `ticket`, `doc` or `channel`.
    pub kind: String,
    pub id: Uuid,
    /// A Ticket's key.
    pub key: Option<String>,
}

/// What would go with the Project although nothing on the list says that it was erased: it was moved out of the
/// Project after the backup, before the Project was deleted.
async fn unlisted_in_project(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    listed: &[Uuid],
) -> Result<Vec<Holding>, CoreError> {
    let rows = sqlx::query(
        "SELECT kind, id, key FROM (
             SELECT 'ticket' AS kind, id, public_key AS key FROM penfii.tickets
               WHERE project_id = $1 AND workspace_id = $3 AND purged_at IS NULL
             UNION ALL SELECT 'doc', id, NULL FROM penfii.doc_pages
               WHERE scope_project_id = $1 AND workspace_id = $3 AND purged_at IS NULL
             UNION ALL SELECT 'channel', ch.id, NULL
               FROM penfii.channels ch JOIN penfii.conversations c ON c.id = ch.id
               WHERE ch.project_id = $1 AND c.workspace_id = $3
         ) AS held WHERE NOT (id = ANY($2))
         ORDER BY kind, id",
    )
    .bind(project_id)
    .bind(listed)
    .bind(workspace_id)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Holding {
                project_id,
                kind: row.try_get("kind")?,
                id: row.try_get("id")?,
                key: row.try_get("key")?,
            })
        })
        .collect()
}

/// What [`apply`] did or would do, by kind of the list: `erased`, `alreadyErased`, `notFound`, `held`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Applied {
    pub applied: bool,
    pub kinds: BTreeMap<&'static str, Counts>,
    /// The ids that could not be erased (see [`Reapplied::Held`]).
    pub held: Vec<Uuid>,
    /// Why a Project of `held` is held.
    pub holding: Vec<Holding>,
}

impl Applied {
    pub fn to_json(&self) -> String {
        let holding: Vec<Value> = self
            .holding
            .iter()
            .map(|held| {
                json!({"projectId": held.project_id, "kind": held.kind, "id": held.id, "key": held.key})
            })
            .collect();
        json!({"applied": self.applied, "kinds": self.kinds, "held": self.held, "holding": holding})
            .to_string()
    }
}

/// Erases again what the list names and this database still has. Nothing else is touched, and a second run finds
/// everything already erased. One transaction: it is all done or nothing is. Run it before the service is opened.
pub async fn apply(pool: &PgPool, list: &str, commit: bool) -> Result<Applied, CoreError> {
    let entries = parse(list)?;
    let mut done = Applied {
        applied: commit,
        ..Default::default()
    };
    let mut per_workspace: BTreeMap<Uuid, Counts> = BTreeMap::new();
    let mut pages: Vec<Uuid> = Vec::new();
    let listed: Vec<Uuid> = entries.iter().map(|entry| entry.id).collect();
    let mut tx = pool.begin().await?;
    // The gate of every Workspace named, before any row is locked: erasing a Project or channel asks for it, and by
    // then this transaction holds the rows of whatever was erased before (the lock order, `locks`).
    let workspaces: BTreeSet<Uuid> = entries.iter().map(|entry| entry.workspace_id).collect();
    for workspace_id in workspaces {
        crate::platform::permission_change_lock(&mut tx, ChangeOf::Workspace(workspace_id)).await?;
    }
    // Sub-tickets first, so that none of them is turned into a task only to be erased right after.
    let mut ordered: Vec<(i32, Entry)> = Vec::with_capacity(entries.len());
    for entry in entries {
        let rank: Option<i32> = if KINDS[entry.order] == "ticket" {
            sqlx::query_scalar(
                "SELECT CASE hierarchy_kind WHEN 'SUBTASK' THEN 0 WHEN 'TASK' THEN 1 ELSE 2 END
                 FROM penfii.tickets WHERE id = $1",
            )
            .bind(entry.id)
            .fetch_optional(&mut *tx)
            .await?
        } else {
            None
        };
        ordered.push((rank.unwrap_or(0), entry));
    }
    ordered.sort_by(|a, b| (a.1.order, a.0, &a.1).cmp(&(b.1.order, b.0, &b.1)));

    for (_, entry) in ordered {
        let Entry {
            order,
            workspace_id,
            id,
        } = entry;
        let kind = KINDS[order];
        let outcome = match kind {
            "ticketComment" => ticket_comment(&mut tx, workspace_id, id).await?,
            "docComment" => doc_comment(&mut tx, workspace_id, id).await?,
            "docTemplate" => doc_template(&mut tx, workspace_id, id).await?,
            "docRecord" => doc_record(&mut tx, workspace_id, id).await?,
            "ticket" => {
                crate::work::ticket_lifecycle::erase_restored(&mut tx, workspace_id, id).await?
            }
            "doc" => {
                pages.push(id);
                crate::docs::trash::erase_restored(&mut tx, workspace_id, id).await?
            }
            "project" => {
                let holding = unlisted_in_project(&mut tx, workspace_id, id, &listed).await?;
                if holding.is_empty() {
                    crate::space_purge::erase_restored(&mut tx, workspace_id, Kind::Project, id)
                        .await?
                } else {
                    done.holding.extend(holding);
                    Reapplied::Held
                }
            }
            _ => {
                crate::space_purge::erase_restored(&mut tx, workspace_id, Kind::Channel, id).await?
            }
        };
        let word = match outcome {
            Reapplied::Erased => "erased",
            Reapplied::AlreadyErased => "alreadyErased",
            Reapplied::NotFound => "notFound",
            Reapplied::Held => "held",
        };
        add(done.kinds.entry(kind).or_default(), word, 1);
        match outcome {
            Reapplied::Erased => add(per_workspace.entry(workspace_id).or_default(), kind, 1),
            Reapplied::Held => done.held.push(id),
            Reapplied::AlreadyErased | Reapplied::NotFound => {}
        }
    }
    // Audit entries of earlier releases named a page's title; the restored database still has them.
    sqlx::query(DROP_DOC_TITLES)
        .bind(&pages)
        .execute(&mut *tx)
        .await?;
    for (workspace_id, counts) in per_workspace {
        crate::audit::audit(
            &mut tx,
            workspace_id,
            None,
            "records.erasures_applied",
            "WORKSPACE",
            workspace_id,
            json!({"counts": counts}),
        )
        .await?;
    }
    if commit {
        tx.commit().await?;
    } else {
        tx.rollback().await?;
    }
    Ok(done)
}

/// Titles leave the audit entries of the named pages that are erased for good.
const DROP_DOC_TITLES: &str = "UPDATE penfii.audit_entries SET data = data - 'title'
     WHERE target_kind = 'DOC' AND action_code IN ('doc.purged', 'doc.restored') AND data ? 'title'
       AND target_id IN (SELECT id FROM penfii.doc_pages WHERE id = ANY($1) AND purged_at IS NOT NULL)";

/// A Ticket comment that was deleted after the backup: emptied, and its files go, as when it was deleted. The stored
/// answers that held its text go as well. A comment the backup has as deleted but still with its text (made by an
/// earlier release) is emptied too.
async fn ticket_comment(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    comment_id: Uuid,
) -> Result<Reapplied, CoreError> {
    let found: Option<(Uuid, Uuid, bool)> = sqlx::query_as(
        "SELECT c.ticket_id, t.project_id, c.deleted_at IS NOT NULL AND c.body_md = ''
         FROM penfii.ticket_comments c JOIN penfii.tickets t ON t.id = c.ticket_id
         WHERE c.id = $1 AND t.workspace_id = $2 FOR UPDATE OF c",
    )
    .bind(comment_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((ticket_id, project_id, erased)) = found else {
        return Ok(Reapplied::NotFound);
    };
    erase_copies(tx, workspace_id, &[], &[comment_id]).await?;
    if erased {
        return Ok(Reapplied::AlreadyErased);
    }
    allow_closed_project(tx, project_id).await?;
    sqlx::query("UPDATE penfii.ticket_comments SET body_md = '', deleted_at = coalesce(deleted_at, now()) WHERE id = $1")
        .bind(comment_id)
        .execute(&mut *tx)
        .await?;
    crate::docs::backrefs::refresh_source(tx, "TICKET", ticket_id).await?;
    crate::work::ticket_files::retire_comment(tx, comment_id, workspace_id, None).await?;
    Ok(Reapplied::Erased)
}

async fn doc_comment(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    comment_id: Uuid,
) -> Result<Reapplied, CoreError> {
    let found: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT c.page_id, c.deleted_at IS NOT NULL AND c.body_md = ''
         FROM penfii.doc_comments c JOIN penfii.doc_pages p ON p.id = c.page_id
         WHERE c.id = $1 AND p.workspace_id = $2 FOR UPDATE OF c",
    )
    .bind(comment_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((page_id, erased)) = found else {
        return Ok(Reapplied::NotFound);
    };
    erase_copies(tx, workspace_id, &[], &[comment_id]).await?;
    if erased {
        return Ok(Reapplied::AlreadyErased);
    }
    sqlx::query(
        "UPDATE penfii.doc_comments SET body_md = '', deleted_at = coalesce(deleted_at, now()), updated_at = now() WHERE id = $1",
    )
    .bind(comment_id)
    .execute(&mut *tx)
    .await?;
    crate::docs::backrefs::refresh_source(tx, "DOC", page_id).await?;
    let files: Vec<Uuid> = sqlx::query_scalar(
        "DELETE FROM penfii.doc_comment_files WHERE comment_id = $1 RETURNING file_id",
    )
    .bind(comment_id)
    .fetch_all(&mut *tx)
    .await?;
    crate::files::retire(tx, &files).await?;
    Ok(Reapplied::Erased)
}

/// An automatic record that was deleted after the backup: emptied and its files released, as when it was deleted. The
/// page row is locked first, as for every change of its records.
async fn doc_record(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    record_id: Uuid,
) -> Result<Reapplied, CoreError> {
    let found: Option<bool> = sqlx::query_scalar(
        "SELECT r.deleted_at IS NOT NULL
         FROM penfii.doc_records r JOIN penfii.doc_pages p ON p.id = r.page_id
         WHERE r.id = $1 AND p.workspace_id = $2 FOR UPDATE OF p, r",
    )
    .bind(record_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    match found {
        None => Ok(Reapplied::NotFound),
        Some(true) => Ok(Reapplied::AlreadyErased),
        Some(false) => {
            crate::docs::records::erase(tx, record_id, None).await?;
            Ok(Reapplied::Erased)
        }
    }
}

async fn doc_template(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    template_id: Uuid,
) -> Result<Reapplied, CoreError> {
    let deleted: Option<bool> = sqlx::query_scalar(
        "SELECT deleted_at IS NOT NULL FROM penfii.doc_templates WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
    )
    .bind(template_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    match deleted {
        None => return Ok(Reapplied::NotFound),
        Some(true) => return Ok(Reapplied::AlreadyErased),
        Some(false) => {}
    }
    sqlx::query(
        "UPDATE penfii.doc_templates SET content_md = '', deleted_at = now() WHERE id = $1",
    )
    .bind(template_id)
    .execute(&mut *tx)
    .await?;
    Ok(Reapplied::Erased)
}

/// What [`scrub`] changed or would change, by what was left behind; under each, rows by kind of copy.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Scrubbed {
    pub applied: bool,
    pub left_behind: BTreeMap<&'static str, Counts>,
}

/// The classes of [`scrub`], in the order they are run and reported.
pub const SCRUBBED: [&str; 8] = [
    "erasedTickets",
    "erasedDocs",
    "deletedDocComments",
    "deletedDocTemplates",
    "retiredFileNames",
    "erasedDocAuditTitles",
    "goneTargets",
    "sentCopies",
];

impl Scrubbed {
    pub fn to_json(&self) -> String {
        json!({"applied": self.applied, "leftBehind": self.left_behind}).to_string()
    }
}

/// Removes what deletions of earlier releases left behind, and nothing of what is live, in the trash or was deleted
/// the normal way (a deleted message keeps its earlier versions). Each class is one transaction and writes a
/// `records.scrubbed` audit entry with counts per Workspace; a second run finds nothing. The service may be running.
pub async fn scrub(pool: &PgPool, commit: bool) -> Result<Scrubbed, CoreError> {
    let mut done = Scrubbed {
        applied: commit,
        ..Default::default()
    };
    for class in SCRUBBED {
        let mut tx = pool.begin().await?;
        let per_workspace = scrub_class(&mut tx, class).await?;
        let total = done.left_behind.entry(class).or_default();
        for (workspace_id, counts) in per_workspace {
            if counts.is_empty() {
                continue;
            }
            for (kind, rows) in &counts {
                add(total, kind, *rows);
            }
            crate::audit::audit(
                &mut tx,
                workspace_id,
                None,
                "records.scrubbed",
                "WORKSPACE",
                workspace_id,
                json!({"leftBehind": class, "counts": counts}),
            )
            .await?;
        }
        if commit {
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
    }
    Ok(done)
}

async fn scrub_class(
    tx: &mut PgConnection,
    class: &str,
) -> Result<BTreeMap<Uuid, Counts>, CoreError> {
    let mut per_workspace: BTreeMap<Uuid, Counts> = BTreeMap::new();
    match class {
        "erasedTickets" => {
            let rows: Vec<(Uuid, Vec<Uuid>, Vec<Uuid>)> = sqlx::query_as(
                "SELECT t.workspace_id, array_agg(DISTINCT t.id),
                        COALESCE(array_agg(c.id) FILTER (WHERE c.id IS NOT NULL), '{}')
                 FROM penfii.tickets t LEFT JOIN penfii.ticket_comments c ON c.ticket_id = t.id
                 WHERE t.purged_at IS NOT NULL GROUP BY t.workspace_id",
            )
            .fetch_all(&mut *tx)
            .await?;
            for (workspace_id, tickets, comments) in rows {
                let counts = erase_copies(tx, workspace_id, &tickets, &comments).await?;
                per_workspace.insert(workspace_id, counts);
            }
        }
        "erasedDocs" => {
            let rows: Vec<(Uuid, Vec<Uuid>)> = sqlx::query_as(
                "SELECT workspace_id, array_agg(id) FROM penfii.doc_pages
                 WHERE purged_at IS NOT NULL GROUP BY workspace_id",
            )
            .fetch_all(&mut *tx)
            .await?;
            for (workspace_id, pages) in rows {
                let counts = erase_copies(tx, workspace_id, &[], &pages).await?;
                per_workspace.insert(workspace_id, counts);
            }
        }
        "deletedDocComments" => {
            count_by_workspace(
                tx,
                &mut per_workspace,
                "docComments",
                "UPDATE penfii.doc_comments c SET body_md = '' FROM penfii.doc_pages p
                 WHERE p.id = c.page_id AND c.deleted_at IS NOT NULL AND c.body_md <> ''
                 RETURNING p.workspace_id",
            )
            .await?;
        }
        "deletedDocTemplates" => {
            count_by_workspace(
                tx,
                &mut per_workspace,
                "docTemplates",
                "UPDATE penfii.doc_templates SET content_md = ''
                 WHERE deleted_at IS NOT NULL AND content_md <> ''
                 RETURNING workspace_id",
            )
            .await?;
        }
        "retiredFileNames" => {
            count_by_workspace(
                tx,
                &mut per_workspace,
                "files",
                "UPDATE penfii.files SET filename = ''
                 WHERE deleted_at IS NOT NULL AND filename <> ''
                 RETURNING workspace_id",
            )
            .await?;
        }
        // Notifications about things that stay, with text or a name of things that are gone: the sources and channels
        // they name that are no longer there. A Ticket that was erased but keeps its row is `erasedTickets`' work, so
        // that a dry run counts what a run does.
        "sentCopies" => {
            let rows: Vec<(Uuid, Vec<Uuid>, Vec<Uuid>)> = sqlx::query_as(
                "WITH named AS (
                     SELECT e.workspace_id, source.value::uuid AS id, true AS ticket
                     FROM penfii.domain_events e
                     CROSS JOIN LATERAL jsonb_array_elements_text(e.facts -> 'sources') AS source
                     WHERE e.event_kind = 'automation.notice' AND e.facts ? 'text'
                     UNION
                     SELECT e.workspace_id, source.id, true
                     FROM penfii.domain_events e
                     JOIN penfii.automation_run_steps step ON step.idempotency_key = e.facts ->> 'key'
                     JOIN penfii.automation_runs run ON run.id = step.run_id
                     CROSS JOIN LATERAL unnest(step.source_ticket_ids
                         || ARRAY[step.target_ticket_id, run.target_ticket_id]) AS source(id)
                     WHERE e.event_kind = 'automation.notice' AND e.facts ? 'text' AND NOT e.facts ? 'sources'
                       AND source.id IS NOT NULL
                     UNION
                     SELECT e.workspace_id, (e.facts ->> 'targetChannelId')::uuid, false
                     FROM penfii.domain_events e WHERE e.facts ->> 'targetChannelName' IS NOT NULL
                 )
                 SELECT workspace_id,
                        COALESCE(array_agg(id) FILTER (WHERE ticket), '{}'),
                        COALESCE(array_agg(id) FILTER (WHERE NOT ticket), '{}')
                 FROM named
                 WHERE CASE WHEN ticket
                     THEN NOT EXISTS (SELECT 1 FROM penfii.tickets t WHERE t.id = named.id)
                     ELSE NOT EXISTS (SELECT 1 FROM penfii.conversations c WHERE c.id = named.id) END
                 GROUP BY workspace_id",
            )
            .fetch_all(&mut *tx)
            .await?;
            for (workspace_id, tickets, channels) in rows {
                let counts = erase_sent_copies(tx, workspace_id, &tickets, &channels).await?;
                per_workspace.insert(workspace_id, counts);
            }
        }
        "erasedDocAuditTitles" => {
            let pages: Vec<Uuid> =
                sqlx::query_scalar("SELECT id FROM penfii.doc_pages WHERE purged_at IS NOT NULL")
                    .fetch_all(&mut *tx)
                    .await?;
            let rows: Vec<Option<Uuid>> =
                sqlx::query_scalar(&format!("{DROP_DOC_TITLES} RETURNING workspace_id"))
                    .bind(&pages)
                    .fetch_all(&mut *tx)
                    .await?;
            for workspace_id in rows.into_iter().flatten() {
                add(
                    per_workspace.entry(workspace_id).or_default(),
                    "auditEntries",
                    1,
                );
            }
        }
        _ => {
            let rows: Vec<(Uuid, Vec<Uuid>)> = sqlx::query_as(
                "SELECT workspace_id, array_agg(DISTINCT target_id) FROM penfii.domain_events e
                 WHERE (target_kind = 'PROJECT'
                        AND NOT EXISTS (SELECT 1 FROM penfii.projects x WHERE x.id = e.target_id))
                    OR (target_kind = 'CHANNEL'
                        AND NOT EXISTS (SELECT 1 FROM penfii.conversations x WHERE x.id = e.target_id))
                    OR (target_kind = 'SPRINT'
                        AND NOT EXISTS (SELECT 1 FROM penfii.sprints x WHERE x.id = e.target_id))
                    OR (target_kind = 'AUTOMATION_RULE'
                        AND NOT EXISTS (SELECT 1 FROM penfii.automation_rules x WHERE x.id = e.target_id))
                 GROUP BY workspace_id",
            )
            .fetch_all(&mut *tx)
            .await?;
            for (workspace_id, targets) in rows {
                let mut counts = Counts::new();
                erase_events(tx, &targets, &mut counts).await?;
                per_workspace.insert(workspace_id, counts);
            }
        }
    }
    Ok(per_workspace)
}

/// Runs a change that returns the Workspace of every row it changed.
async fn count_by_workspace(
    tx: &mut PgConnection,
    per_workspace: &mut BTreeMap<Uuid, Counts>,
    kind: &'static str,
    sql: &str,
) -> Result<(), CoreError> {
    let rows: Vec<Uuid> = sqlx::query_scalar(sql).fetch_all(&mut *tx).await?;
    for workspace_id in rows {
        add(per_workspace.entry(workspace_id).or_default(), kind, 1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_concatenate_and_a_line_that_is_not_understood_stops_everything() {
        let line = |kind: &str, id: u8| {
            format!(
                "{{\"kind\":\"{kind}\",\"id\":\"00000000-0000-0000-0000-0000000000{id:02}\",\"workspaceId\":\"00000000-0000-0000-0000-000000000099\",\"at\":\"2026-01-01T00:00:00.000000Z\"}}\n"
            )
        };
        let one = line("channel", 1) + &line("ticket", 2);
        let both = format!("{one}\n{one}");
        let entries: Vec<&str> = parse(&both)
            .unwrap()
            .iter()
            .map(|e| KINDS[e.order])
            .collect();
        assert_eq!(entries, ["ticket", "channel"]);
        for bad in ["not json", "{}", &line("tickets", 3)] {
            assert!(parse(&format!("{one}{bad}")).is_err(), "{bad}");
        }
    }
}
