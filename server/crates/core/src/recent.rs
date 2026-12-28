//! Recent visits (PFI-149): what a person opened, of every kind, for coming back to it.
//!
//! One row per person, kind (Ticket, Doc, conversation, Project) and target holds the latest time and a count: it is not a
//! log, and it holds no title or text. The Doc home's "opened" list reads the same rows (`docs::home`).
//!
//! * Only the person it belongs to reads or changes it. Another person, an administrator and the audit log never see it.
//! * What a row may show is decided when the list is read, never when it was written: a target the person can no longer
//!   read, that was trashed or purged, or that no longer exists is absent, with its title and place. Being hidden does not
//!   delete the row, so a target that comes back (restored, access given again) shows again.
//! * A row is removed only by the person (one row, or all), by the retention they chose (7, 30 or 90 days, 90 by default),
//!   by the limit of [`MAX_ROWS`] rows per Workspace (oldest first), or by the hourly sweep of rows whose target is gone.
//! * Recording can be stopped per Workspace. Stopping writes nothing new and deletes nothing; the retention still runs.
//!
//! Opening is recorded by the web app only (a beacon sent when a screen is really shown); search results, previews,
//! prefetching and background refreshes never call it.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::paging;
use crate::visibility;

/// What can be recorded.
pub const KINDS: [&str; 4] = ["TICKET", "DOC", "CONVERSATION", "PROJECT"];
/// Rows kept per person and Workspace; the oldest go first.
pub const MAX_ROWS: i64 = 500;
/// The retention when the person has chosen none, and the longest one there is (cost and privacy: nothing is kept longer).
pub const DEFAULT_RETENTION_DAYS: i32 = 90;
/// The retentions a person can choose.
pub const RETENTIONS: [i32; 3] = [7, 30, 90];
/// A second opening of the same target within this time is not written again.
const THROTTLE_SECONDS: f64 = 60.0;
const PAGE_DEFAULT: i64 = 50;
const PAGE_MAX: i64 = 50;
/// Rows read from the table per step while a page is filled with what the person may still open.
const BATCH: i64 = 100;

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

/// The person's choice for one Workspace, with how many visits the list holds now.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Whether new openings are recorded.
    pub enabled: bool,
    pub retention_days: i32,
    /// The visits the list shows now: within the retention, and still openable by the person.
    pub count: i64,
    pub max_count: i64,
}

pub(crate) async fn stored_settings(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<(bool, i32), CoreError> {
    Ok(sqlx::query_as(
        "SELECT enabled, retention_days FROM penfii.recent_visit_settings WHERE user_id=$1 AND workspace_id=$2",
    )
    .bind(actor)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?
    .unwrap_or((true, DEFAULT_RETENTION_DAYS)))
}

pub async fn settings(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Settings, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    settings_of(&mut conn, actor, workspace_id).await
}

async fn settings_of(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Settings, CoreError> {
    let (enabled, retention_days) = stored_settings(conn, actor, workspace_id).await?;
    let count = visible_count(conn, actor, workspace_id, Some(retention_days), None).await?;
    Ok(Settings {
        enabled,
        retention_days,
        count,
        max_count: MAX_ROWS,
    })
}

fn check_retention(days: i32) -> Result<i32, CoreError> {
    if RETENTIONS.contains(&days) {
        Ok(days)
    } else {
        Err(CoreError::validation("retentionDays must be 7, 30 or 90"))
    }
}

/// Changes the choice. Turning recording off keeps what is there. A shorter retention removes the visits older than it at
/// once (`removed` says how many rows): the web app asks first, using [`retention_preview`].
pub async fn update_settings(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    enabled: Option<bool>,
    retention_days: Option<i32>,
) -> Result<(Settings, u64), CoreError> {
    let retention_days = retention_days.map(check_retention).transpose()?;
    let mut tx = pool.begin().await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    // The same person's other changes (a visit being recorded, another tab) wait for this one.
    lock(&mut tx, actor, workspace_id).await?;
    let (was_enabled, was_days) = stored_settings(&mut tx, actor, workspace_id).await?;
    let (now_enabled, now_days) = (
        enabled.unwrap_or(was_enabled),
        retention_days.unwrap_or(was_days),
    );
    sqlx::query(
        "INSERT INTO penfii.recent_visit_settings(user_id,workspace_id,enabled,retention_days) VALUES($1,$2,$3,$4)
         ON CONFLICT (user_id,workspace_id) DO UPDATE
           SET enabled=EXCLUDED.enabled, retention_days=EXCLUDED.retention_days, updated_at=now()",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(now_enabled)
    .bind(now_days)
    .execute(&mut *tx)
    .await?;
    let removed = expire(&mut tx, actor, workspace_id, now_days).await?;
    let answer = settings_of(&mut tx, actor, workspace_id).await?;
    tx.commit().await?;
    Ok((answer, removed))
}

/// How many visits a retention of `days` would remove now, counted as the person sees them (visits they could not open
/// anyway are not counted, though their rows go too).
pub async fn retention_preview(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    days: i32,
) -> Result<i64, CoreError> {
    let days = check_retention(days)?;
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let (_, current) = stored_settings(&mut conn, actor, workspace_id).await?;
    // What is already past the current retention is gone as far as the person is concerned.
    visible_count(&mut conn, actor, workspace_id, Some(current), Some(days)).await
}

async fn lock(conn: &mut PgConnection, actor: Uuid, workspace_id: Uuid) -> Result<(), CoreError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('recent_visits:' || $1::text || ':' || $2::text, 0))")
        .bind(actor)
        .bind(workspace_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Removes the person's visits older than `days` in the Workspace.
async fn expire(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    days: i32,
) -> Result<u64, CoreError> {
    Ok(sqlx::query(
        "DELETE FROM penfii.recent_visits
         WHERE user_id=$1 AND workspace_id=$2 AND last_visited_at < now() - make_interval(days => $3)",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(days)
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

// ---------------------------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------------------------

fn check_kind(kind: &str) -> Result<(), CoreError> {
    if KINDS.contains(&kind) {
        Ok(())
    } else {
        Err(CoreError::validation(
            "kind must be TICKET, DOC, CONVERSATION or PROJECT",
        ))
    }
}

/// The Workspace of a target that can be opened at all (a trashed Ticket and a deleted Doc cannot).
async fn workspace_of(
    conn: &mut PgConnection,
    kind: &str,
    target_id: Uuid,
) -> Result<Option<Uuid>, CoreError> {
    let sql = match kind {
        "TICKET" => {
            "SELECT workspace_id FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL"
        }
        "DOC" => "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
        "CONVERSATION" => "SELECT workspace_id FROM penfii.conversations WHERE id=$1",
        _ => "SELECT workspace_id FROM penfii.projects WHERE id=$1",
    };
    Ok(sqlx::query_scalar(sql)
        .bind(target_id)
        .fetch_optional(&mut *conn)
        .await?)
}

/// The targets among `ids` (of one kind, in the Workspace) that the person may open now.
async fn readable(
    conn: &mut PgConnection,
    actor: Uuid,
    kind: &str,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    match kind {
        "TICKET" => visibility::tickets(conn, actor, ids).await,
        "DOC" => {
            let mut open = visibility::docs(conn, actor, ids).await?;
            // A page placed in (or shared with) a Project in the trash is not offered, whatever its own share scope says: the
            // page of a Workspace-wide scope stays readable by its link, but a list of places to come back to does not
            // show what sits inside a trashed Project. The row stays, so the restore brings it back.
            let inside_trash: Vec<Uuid> = sqlx::query_scalar(
                "SELECT p.id FROM penfii.doc_pages p
                 WHERE p.id = ANY($1) AND EXISTS (SELECT 1 FROM penfii.projects pr
                       WHERE pr.id IN (p.project_id, p.scope_project_id) AND pr.trashed_at IS NOT NULL)",
            )
            .bind(ids)
            .fetch_all(&mut *conn)
            .await?;
            for id in inside_trash {
                open.remove(&id);
            }
            Ok(open)
        }
        "CONVERSATION" => visibility::conversations(conn, actor, ids).await,
        _ => {
            // A Project the person does not take part in is the access notice, which is not a visit.
            let rows: Vec<Uuid> = sqlx::query_scalar(
                "SELECT id FROM penfii.projects WHERE id = ANY($1) AND penfii.in_share_scope(id, NULL, $2)",
            )
            .bind(ids)
            .bind(actor)
            .fetch_all(&mut *conn)
            .await?;
            Ok(rows.into_iter().collect())
        }
    }
}

/// Notes that the person opened the target. A target they cannot open is `not_found` and nothing is written. With
/// recording stopped nothing is written either. Only the latest time and a count are kept; the target is not touched.
pub async fn record(
    pool: &PgPool,
    actor: Uuid,
    kind: &str,
    target_id: Uuid,
) -> Result<(), CoreError> {
    check_kind(kind)?;
    let mut tx = pool.begin().await?;
    let workspace = workspace_of(&mut tx, kind, target_id)
        .await?
        .ok_or(CoreError::NotFound)?;
    access::require_member(&mut tx, workspace, actor).await?;
    if !readable(&mut tx, actor, kind, &[target_id])
        .await?
        .contains(&target_id)
    {
        return Err(CoreError::NotFound);
    }
    let (enabled, days) = stored_settings(&mut tx, actor, workspace).await?;
    if !enabled {
        return Ok(());
    }
    let written = sqlx::query(
        "INSERT INTO penfii.recent_visits(user_id,kind,target_id,workspace_id) VALUES($1,$2,$3,$4)
         ON CONFLICT (user_id,kind,target_id) DO UPDATE
           SET last_visited_at=now(), visit_count=penfii.recent_visits.visit_count+1
           WHERE penfii.recent_visits.last_visited_at < now() - make_interval(secs => $5)",
    )
    .bind(actor)
    .bind(kind)
    .bind(target_id)
    .bind(workspace)
    .bind(THROTTLE_SECONDS)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if written > 0 {
        // The list stays short: within the retention, and the latest rows of the Workspace.
        sqlx::query(
            "DELETE FROM penfii.recent_visits v WHERE v.user_id=$1 AND v.workspace_id=$2 AND (
               v.last_visited_at < now() - make_interval(days => $3)
               OR (v.kind, v.target_id) NOT IN (SELECT kind, target_id FROM penfii.recent_visits
                                                WHERE user_id=$1 AND workspace_id=$2
                                                ORDER BY last_visited_at DESC, target_id DESC LIMIT $4))",
        )
        .bind(actor)
        .bind(workspace)
        .bind(days)
        .bind(MAX_ROWS)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Removing
// ---------------------------------------------------------------------------------------------

/// Removes the person's record of one visit. Nothing else changes; a record that is not there is not an error.
pub async fn remove(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    kind: &str,
    target_id: Uuid,
) -> Result<(), CoreError> {
    check_kind(kind)?;
    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    sqlx::query(
        "DELETE FROM penfii.recent_visits WHERE user_id=$1 AND workspace_id=$2 AND kind=$3 AND target_id=$4",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(kind)
    .bind(target_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Removes every visit of the person in the Workspace, of every kind.
pub async fn clear(pool: &PgPool, actor: Uuid, workspace_id: Uuid) -> Result<u64, CoreError> {
    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    Ok(
        sqlx::query("DELETE FROM penfii.recent_visits WHERE user_id=$1 AND workspace_id=$2")
            .bind(actor)
            .bind(workspace_id)
            .execute(&mut *conn)
            .await?
            .rows_affected(),
    )
}

/// The hourly sweep: visits past their person's retention, and visits whose target no longer exists (a purged Ticket, a
/// removed Doc, conversation or Project). A target that is only hidden (trashed, no access) keeps its row.
pub async fn sweep(pool: &PgPool) -> Result<u64, CoreError> {
    let mut removed = sqlx::query(
        "DELETE FROM penfii.recent_visits v
         WHERE v.last_visited_at < now() - make_interval(days => COALESCE(
               (SELECT s.retention_days FROM penfii.recent_visit_settings s
                 WHERE s.user_id=v.user_id AND s.workspace_id=v.workspace_id), $1))",
    )
    .bind(DEFAULT_RETENTION_DAYS)
    .execute(pool)
    .await?
    .rows_affected();
    for (kind, gone) in [
        (
            "TICKET",
            "NOT EXISTS (SELECT 1 FROM penfii.tickets t WHERE t.id=v.target_id AND t.purged_at IS NULL)",
        ),
        (
            "DOC",
            "NOT EXISTS (SELECT 1 FROM penfii.doc_pages p WHERE p.id=v.target_id)",
        ),
        (
            "CONVERSATION",
            "NOT EXISTS (SELECT 1 FROM penfii.conversations c WHERE c.id=v.target_id)",
        ),
        (
            "PROJECT",
            "NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id=v.target_id)",
        ),
    ] {
        removed += sqlx::query(&format!(
            "DELETE FROM penfii.recent_visits v WHERE v.kind=$1 AND {gone}"
        ))
        .bind(kind)
        .execute(pool)
        .await?
        .rows_affected();
    }
    Ok(removed)
}

/// Runs [`sweep`] shortly after start and then every hour. Every instance runs it; deleting a row twice deletes nothing.
pub fn spawn_sweeper(pool: PgPool) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("recent visits sweeper", async move {
        crate::lifecycle::pause(std::time::Duration::from_secs(45)).await;
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("recent visits sweep", sweep(&pool)).await {
                Ok(0) => {}
                Ok(count) => tracing::info!(count, "expired recent visits removed"),
                Err(error) => tracing::warn!(?error, "recent visits sweep failed"),
            }
            crate::lifecycle::pause(std::time::Duration::from_secs(3600)).await;
        }
    })
}

// ---------------------------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------------------------

/// One visit as the list shows it. The title and place are read from the target now.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub kind: &'static str,
    pub target_id: Uuid,
    /// A Ticket: `KEY Title`. A Doc, Project or channel: its name. A direct message: the other people.
    pub title: String,
    /// The Project a Ticket, Doc or channel belongs to (`None`: a Doc in no Project, a channel of none, a direct message).
    pub project_id: Option<Uuid>,
    pub project_name: Option<String>,
    /// A conversation: `CHANNEL` or `DM`.
    pub conversation_kind: Option<&'static str>,
    /// Archived: still opened, read only.
    pub archived: bool,
    pub last_visited_at: DateTime<Utc>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub items: Vec<Item>,
    pub next_cursor: Option<String>,
}

struct Brief {
    title: String,
    project_id: Option<Uuid>,
    project_name: Option<String>,
    conversation_kind: Option<&'static str>,
    archived: bool,
}

/// What the person may open among `ids` of one kind in the Workspace, with its title and place.
async fn briefs(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    kind: &str,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Brief>, CoreError> {
    let mut found = HashMap::new();
    if ids.is_empty() {
        return Ok(found);
    }
    match kind {
        "TICKET" => {
            let rows = sqlx::query(
                "SELECT t.id, t.public_key, t.title, t.project_id, p.name AS project_name,
                        (t.archived_at IS NOT NULL OR p.archived_at IS NOT NULL) AS archived
                 FROM penfii.tickets t JOIN penfii.projects p ON p.id=t.project_id
                 WHERE t.id = ANY($1) AND t.workspace_id=$2 AND t.trashed_at IS NULL AND t.purged_at IS NULL",
            )
            .bind(ids)
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?;
            for row in rows {
                let key: String = row.try_get("public_key")?;
                let title: String = row.try_get("title")?;
                found.insert(
                    row.try_get("id")?,
                    Brief {
                        title: format!("{key} {title}"),
                        project_id: row.try_get("project_id")?,
                        project_name: row.try_get("project_name")?,
                        conversation_kind: None,
                        archived: row.try_get("archived")?,
                    },
                );
            }
        }
        "DOC" => {
            let rows = sqlx::query(
                "SELECT p.id, p.title, p.project_id, pr.name AS project_name,
                        EXISTS (SELECT 1 FROM penfii.projects ap WHERE ap.id IN (p.project_id, p.scope_project_id)
                                AND ap.archived_at IS NOT NULL) AS archived
                 FROM penfii.doc_pages p
                 LEFT JOIN penfii.projects pr ON pr.id=p.project_id
                 WHERE p.id = ANY($1) AND p.workspace_id=$2 AND p.deleted_at IS NULL",
            )
            .bind(ids)
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?;
            for row in rows {
                found.insert(
                    row.try_get("id")?,
                    Brief {
                        title: row.try_get("title")?,
                        project_id: row.try_get("project_id")?,
                        project_name: row.try_get("project_name")?,
                        conversation_kind: None,
                        archived: row.try_get("archived")?,
                    },
                );
            }
        }
        "CONVERSATION" => {
            let rows = sqlx::query(
                "SELECT cv.id, cv.kind, c.name, c.project_id, pr.name AS project_name,
                        (c.archived_at IS NOT NULL OR pr.archived_at IS NOT NULL OR tm.archived_at IS NOT NULL) AS archived
                 FROM penfii.conversations cv
                 LEFT JOIN penfii.channels c ON c.id=cv.id
                 LEFT JOIN penfii.projects pr ON pr.id=c.project_id
                 LEFT JOIN penfii.teams tm ON tm.id=c.team_id
                 WHERE cv.id = ANY($1) AND cv.workspace_id=$2",
            )
            .bind(ids)
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?;
            // A direct message is named like the side list names it: the other people.
            let dms: Vec<Uuid> = rows
                .iter()
                .filter(|row| {
                    row.try_get::<String, _>("kind")
                        .is_ok_and(|kind| kind == "DM")
                })
                .filter_map(|row| row.try_get("id").ok())
                .collect();
            let mut others: HashMap<Uuid, Vec<String>> = HashMap::new();
            if !dms.is_empty() {
                let people = sqlx::query(
                    "SELECT m.conversation_id, u.display_name FROM penfii.dm_members m
                     JOIN penfii.users u ON u.id=m.user_id
                     WHERE m.conversation_id = ANY($1) AND m.user_id <> $2
                     ORDER BY u.display_name, u.id",
                )
                .bind(&dms)
                .bind(actor)
                .fetch_all(&mut *conn)
                .await?;
                for person in people {
                    others
                        .entry(person.try_get("conversation_id")?)
                        .or_default()
                        .push(person.try_get("display_name")?);
                }
            }
            for row in rows {
                let id: Uuid = row.try_get("id")?;
                let is_dm = row.try_get::<String, _>("kind")? == "DM";
                found.insert(
                    id,
                    Brief {
                        title: if is_dm {
                            others.remove(&id).unwrap_or_default().join(", ")
                        } else {
                            row.try_get::<Option<String>, _>("name")?
                                .unwrap_or_default()
                        },
                        project_id: row.try_get("project_id")?,
                        project_name: row.try_get("project_name")?,
                        conversation_kind: Some(if is_dm { "DM" } else { "CHANNEL" }),
                        archived: row.try_get::<Option<bool>, _>("archived")?.unwrap_or(false),
                    },
                );
            }
        }
        _ => {
            let rows = sqlx::query(
                "SELECT id, name, archived_at FROM penfii.projects WHERE id = ANY($1) AND workspace_id=$2",
            )
            .bind(ids)
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?;
            for row in rows {
                let id: Uuid = row.try_get("id")?;
                found.insert(
                    id,
                    Brief {
                        title: row.try_get("name")?,
                        project_id: Some(id),
                        project_name: None,
                        conversation_kind: None,
                        archived: row
                            .try_get::<Option<DateTime<Utc>>, _>("archived_at")?
                            .is_some(),
                    },
                );
            }
        }
    }
    let allowed = readable(
        conn,
        actor,
        kind,
        &found.keys().copied().collect::<Vec<_>>(),
    )
    .await?;
    found.retain(|id, _| allowed.contains(id));
    Ok(found)
}

type Row3 = (String, Uuid, DateTime<Utc>);

/// The rows among `rows` (in their order) that the person may open, as items.
async fn resolve(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    rows: &[Row3],
) -> Result<Vec<Item>, CoreError> {
    let mut by_kind: HashMap<&str, Vec<Uuid>> = HashMap::new();
    for (kind, id, _) in rows {
        by_kind.entry(kind.as_str()).or_default().push(*id);
    }
    let mut known: HashMap<(String, Uuid), Brief> = HashMap::new();
    for kind in KINDS {
        let Some(ids) = by_kind.get(kind) else {
            continue;
        };
        for (id, brief) in briefs(conn, actor, workspace_id, kind, ids).await? {
            known.insert((kind.to_owned(), id), brief);
        }
    }
    let mut items = Vec::new();
    for (kind, id, at) in rows {
        let Some(brief) = known.remove(&(kind.clone(), *id)) else {
            continue;
        };
        items.push(Item {
            kind: KINDS.iter().find(|k| **k == kind).copied().unwrap_or("DOC"),
            target_id: *id,
            title: brief.title,
            project_id: brief.project_id,
            project_name: brief.project_name,
            conversation_kind: brief.conversation_kind,
            archived: brief.archived,
            last_visited_at: *at,
        });
    }
    Ok(items)
}

/// The visits the list shows: newer than `within` days, and (with `older_than`) older than that many days.
async fn visible_count(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    within: Option<i32>,
    older_than: Option<i32>,
) -> Result<i64, CoreError> {
    let rows: Vec<Row3> = sqlx::query_as(
        "SELECT kind, target_id, last_visited_at FROM penfii.recent_visits
         WHERE user_id=$1 AND workspace_id=$2
           AND ($3::int IS NULL OR last_visited_at > now() - make_interval(days => $3))
           AND ($4::int IS NULL OR last_visited_at < now() - make_interval(days => $4))
         ORDER BY last_visited_at DESC, target_id DESC LIMIT $5",
    )
    .bind(actor)
    .bind(workspace_id)
    .bind(within)
    .bind(older_than)
    .bind(MAX_ROWS + BATCH)
    .fetch_all(&mut *conn)
    .await?;
    let mut total = 0;
    for chunk in rows.chunks(BATCH as usize) {
        total += resolve(conn, actor, workspace_id, chunk).await?.len() as i64;
    }
    Ok(total)
}

/// The person's visits in the Workspace, newest first, of one kind or of all, `limit` (at most 50) at a time. The
/// retention applies as it is read; what the person may no longer open is left out and does not take a place on the page.
pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    kind: Option<&str>,
    cursor: Option<&str>,
    limit: Option<i64>,
) -> Result<Page, CoreError> {
    if let Some(kind) = kind {
        check_kind(kind)?;
    }
    let limit = limit.unwrap_or(PAGE_DEFAULT).clamp(1, PAGE_MAX);
    let mut after = cursor.map(paging::decode_cursor_hex).transpose()?;
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let (_, days) = stored_settings(&mut conn, actor, workspace_id).await?;
    let mut items: Vec<Item> = Vec::new();
    // Each step reads one batch and keeps what is openable; hidden rows only cost another step, at most
    // MAX_ROWS / BATCH of them.
    loop {
        let rows: Vec<Row3> = sqlx::query_as(
            "SELECT kind, target_id, last_visited_at FROM penfii.recent_visits
             WHERE user_id=$1 AND workspace_id=$2 AND ($3::text IS NULL OR kind=$3)
               AND last_visited_at > now() - make_interval(days => $4)
               AND ($5::timestamptz IS NULL OR (last_visited_at, target_id) < ($5, $6::uuid))
             ORDER BY last_visited_at DESC, target_id DESC LIMIT $7",
        )
        .bind(actor)
        .bind(workspace_id)
        .bind(kind)
        .bind(days)
        .bind(after.map(|(at, _)| at))
        .bind(after.map(|(_, id)| id))
        .bind(BATCH)
        .fetch_all(&mut *conn)
        .await?;
        let done = (rows.len() as i64) < BATCH;
        if let Some((_, id, at)) = rows.last() {
            after = Some((*at, *id));
        }
        items.extend(resolve(&mut conn, actor, workspace_id, &rows).await?);
        if done || items.len() as i64 > limit {
            break;
        }
    }
    let more = items.len() as i64 > limit;
    items.truncate(limit as usize);
    let next_cursor = if more {
        items
            .last()
            .map(|last| paging::encode_cursor_hex(last.last_visited_at, last.target_id))
    } else {
        None
    };
    Ok(Page { items, next_cursor })
}
