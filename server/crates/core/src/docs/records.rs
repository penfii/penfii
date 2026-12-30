//! Automatic records of a page (PFI-355): what a change replaced, kept without anybody asking.
//!
//! A record is made by [`before_change`], in the transaction of the change and under the page's row lock, when the saved
//! page was written by somebody else (a person and the AI app they used are one writer) or that writer's run of saves
//! began ten minutes ago or more. Unlike a Version it is read by editors only, expires after the operator's retention
//! period and can be deleted, one at a time, by a manager of the page.
//!
//! Every read goes through the view `penfii.live_doc_records`, so a deleted or expired record is nowhere to be seen
//! whether or not the clean-up has run. A record's files are pinned in `penfii.doc_record_files`, apart from the page's
//! own file rows, which would let readers read them.
//!
//! Lock order: the page row, then the record rows, then the file rows.

use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::{DocRights, lock_readable, rights_of, time};
use crate::error::CoreError;
use crate::restricted::{self, Body};

pub const RETENTION_SETTING: &str = "PENFII_DOC_RECORD_RETENTION_DAYS";
const DEFAULT_RETENTION_DAYS: i64 = 90;
/// Longer than this is for ever in all but name, and keeps the date arithmetic in range.
const MAX_RETENTION_DAYS: i64 = 1_000_000;
/// A run of saves by one writer keeps nothing for this long.
const RUN_MINUTES: i64 = 10;
const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 200;
/// Most pages one clean-up pass takes; what is left goes on the next one.
const PAGES_PER_PASS: i64 = 500;

/// The configured retention: not set or empty is 90 days, `0` keeps records for ever. Not the meaning `0` has in the
/// other retention settings.
pub fn retention_from(lookup: crate::config::Lookup<'_>) -> Result<i64, String> {
    Ok(crate::config::integer(lookup, RETENTION_SETTING, 0)?
        .unwrap_or(DEFAULT_RETENTION_DAYS)
        .min(MAX_RETENTION_DAYS))
}

/// Makes the period the one every read and clean-up uses from now on.
pub async fn set_retention(pool: &PgPool, days: i64) -> Result<(), CoreError> {
    sqlx::query("UPDATE penfii.doc_record_policy SET retention_days = $1")
        .bind(i32::try_from(days.clamp(0, MAX_RETENTION_DAYS)).unwrap_or(i32::MAX))
        .execute(pool)
        .await?;
    Ok(())
}

/// Called before a change of the saved title or text, with the page row locked by the caller: keeps what is about to be
/// replaced when that is due, and notes who writes the page from now on.
pub(super) async fn before_change(
    conn: &mut PgConnection,
    page_id: Uuid,
    actor: Uuid,
    title_only: bool,
) -> Result<(), CoreError> {
    let via = crate::origin::via();
    let page = sqlx::query(
        "SELECT title, content_md, content_hash, revision_no, updated_by, content_via, materialized_at,
                content_run_started_at, clock_timestamp() AS now
         FROM penfii.doc_pages WHERE id = $1",
    )
    .bind(page_id)
    .fetch_one(&mut *conn)
    .await?;
    let now: DateTime<Utc> = page.try_get("now")?;
    let written_by: Option<Uuid> = page.try_get("updated_by")?;
    let written_via: Option<String> = page.try_get("content_via")?;
    let started: Option<DateTime<Utc>> = page.try_get("content_run_started_at")?;
    let same_writer = written_by == Some(actor) && written_via == via;
    // A start later than now (the clock went back) begins no run: it would last until the clock caught up.
    let in_run = same_writer
        && started.is_some_and(|started| {
            started <= now && now - started < chrono::Duration::minutes(RUN_MINUTES)
        });
    let title: String = page.try_get("title")?;
    let content: String = page.try_get("content_md")?;
    let hash: String = page.try_get("content_hash")?;
    if !in_run && !content.trim().is_empty() {
        // Already kept: by a Version, or by the newest record that can still be seen.
        let held: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM penfii.doc_versions
                            WHERE page_id = $1 AND content_hash = $2 AND title = $3)
                 OR COALESCE((SELECT content_hash = $2 AND title = $3 FROM penfii.live_doc_records
                              WHERE page_id = $1 ORDER BY replaced_at DESC, id DESC LIMIT 1), false)",
        )
        .bind(page_id)
        .bind(&hash)
        .bind(&title)
        .fetch_one(&mut *conn)
        .await?;
        if !held {
            let reason = if title_only {
                "title"
            } else if same_writer {
                "interval"
            } else {
                "writer"
            };
            let id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO penfii.doc_records(id, page_id, title, content_md, content_hash, source_revision_no,
                     written_by, written_via, written_at, replaced_by, replaced_via, replaced_at, reason)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
            )
            .bind(id)
            .bind(page_id)
            .bind(&title)
            .bind(&content)
            .bind(&hash)
            .bind(page.try_get::<i64, _>("revision_no")?)
            .bind(written_by)
            .bind(&written_via)
            .bind(page.try_get::<DateTime<Utc>, _>("materialized_at")?)
            .bind(actor)
            .bind(&via)
            .bind(now)
            .bind(reason)
            .execute(&mut *conn)
            .await?;
            // Of the files the text names, those this page already holds.
            sqlx::query(
                "INSERT INTO penfii.doc_record_files(record_id, file_id)
                 SELECT $1, held.file_id FROM (
                     SELECT file_id FROM penfii.doc_page_files WHERE page_id = $2
                     UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id = $2
                     UNION SELECT f.file_id FROM penfii.doc_record_files f
                           JOIN penfii.doc_records r ON r.id = f.record_id WHERE r.page_id = $2
                 ) AS held WHERE held.file_id = ANY($3)",
            )
            .bind(id)
            .bind(page_id)
            .bind(
                crate::mdderive::derive(&content)
                    .files
                    .into_iter()
                    .collect::<Vec<Uuid>>(),
            )
            .execute(&mut *conn)
            .await?;
        }
    }
    sqlx::query(
        "UPDATE penfii.doc_pages SET content_via = $2,
             content_run_started_at = CASE WHEN $3 THEN content_run_started_at ELSE $4 END
         WHERE id = $1",
    )
    .bind(page_id)
    .bind(via)
    .bind(in_run)
    .bind(now)
    .execute(conn)
    .await?;
    Ok(())
}

/// A page that was just made: its writer's run begins.
pub(super) async fn started(conn: &mut PgConnection, page_id: Uuid) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.doc_pages SET content_via = $2, content_run_started_at = clock_timestamp() WHERE id = $1",
    )
    .bind(page_id)
    .bind(crate::origin::via())
    .execute(conn)
    .await?;
    Ok(())
}

/// Only who may edit the page reads its records. A reader is refused before any record is looked for, so that the
/// answer says nothing of what there is.
fn require_edit(rights: DocRights) -> Result<(), CoreError> {
    if !rights.read {
        Err(CoreError::NotFound)
    } else if !rights.edit {
        Err(CoreError::forbidden("you cannot edit this page"))
    } else {
        Ok(())
    }
}

/// A cursor of the list: the time and id of the last record given.
fn cursor_of(before: &str) -> Result<(DateTime<Utc>, Uuid), CoreError> {
    before
        .split_once('_')
        .and_then(|(micros, id)| {
            Some((
                DateTime::from_timestamp_micros(micros.parse().ok()?)?,
                id.parse().ok()?,
            ))
        })
        .ok_or_else(|| CoreError::validation("before is not a cursor of this list"))
}

const COLUMNS: &str =
    "r.id, r.title, r.source_revision_no, r.written_by, w.display_name AS written_by_name, r.written_via,
     r.written_at, r.replaced_by, x.display_name AS replaced_by_name, r.replaced_via, r.replaced_at, r.reason";

const PEOPLE: &str = "LEFT JOIN penfii.users w ON w.id = r.written_by
     JOIN penfii.users x ON x.id = r.replaced_by";

fn record_row(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    Ok(json!({
        "id": row.try_get::<Uuid, _>("id")?,
        "title": row.try_get::<String, _>("title")?,
        "sourceRevisionNo": row.try_get::<i64, _>("source_revision_no")?,
        "writtenBy": row.try_get::<Option<Uuid>, _>("written_by")?,
        "writtenByName": row.try_get::<Option<String>, _>("written_by_name")?,
        "writtenVia": row.try_get::<Option<String>, _>("written_via")?,
        "writtenAt": time(row.try_get("written_at")?),
        "replacedBy": row.try_get::<Uuid, _>("replaced_by")?,
        "replacedByName": row.try_get::<String, _>("replaced_by_name")?,
        "replacedVia": row.try_get::<Option<String>, _>("replaced_via")?,
        "replacedAt": time(row.try_get("replaced_at")?),
        "reason": row.try_get::<String, _>("reason")?,
    }))
}

/// The records of a page, newest first.
pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    before: Option<&str>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let cursor = before.map(cursor_of).transpose()?;
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    require_edit(rights_of(&mut tx, actor, page_id).await?)?;
    let limit = crate::paging::clamp_limit(limit, DEFAULT_LIMIT, MAX_LIMIT);
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.live_doc_records r {PEOPLE}
         WHERE r.page_id = $1 AND ($2::timestamptz IS NULL OR (r.replaced_at, r.id) < ($2, $3))
         ORDER BY r.replaced_at DESC, r.id DESC LIMIT $4"
    ))
    .bind(page_id)
    .bind(cursor.map(|(at, _)| at))
    .bind(cursor.map(|(_, id)| id))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let shown = rows.len().min(usize::try_from(limit).unwrap_or(0));
    let next = match rows.get(shown.wrapping_sub(1)) {
        Some(last) if rows.len() > shown => Some(format!(
            "{}_{}",
            last.try_get::<DateTime<Utc>, _>("replaced_at")?
                .timestamp_micros(),
            last.try_get::<Uuid, _>("id")?
        )),
        _ => None,
    };
    let items = rows[..shown]
        .iter()
        .map(record_row)
        .collect::<Result<Vec<_>, _>>()?;
    let (since, days): (DateTime<Utc>, i32) = sqlx::query_as(
        "SELECT GREATEST(recording_since, CASE WHEN retention_days = 0 THEN recording_since
                                              ELSE now() - make_interval(days => retention_days) END),
                retention_days
         FROM penfii.doc_record_policy",
    )
    .fetch_one(&mut *tx)
    .await?;
    Ok(
        json!({"items": items, "nextBefore": next, "recordedSince": time(since), "retentionDays": days}),
    )
}

/// One record with its text, as the person may see it.
pub async fn get(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    record_id: Uuid,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    require_edit(rights_of(&mut tx, actor, page_id).await?)?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS}, r.content_md FROM penfii.live_doc_records r {PEOPLE}
         WHERE r.page_id = $1 AND r.id = $2"
    ))
    .bind(page_id)
    .bind(record_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let mut value = record_row(&row)?;
    let content = restricted::viewer_text(
        &mut tx,
        actor,
        Body::new("doc_record", page_id, row.try_get("source_revision_no")?),
        &row.try_get::<String, _>("content_md")?,
    )
    .await?;
    value["contentMd"] = json!(content);
    Ok(value)
}

/// Deletes one record for good: a manager of the page. Its text and title go, its place stays for the erasure list, and
/// the files only it held are removed. The same text in another record, a Version or a backup stays there.
pub async fn delete(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    record_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(
            "only a manager of the page can delete an automatic record",
        ));
    }
    let (replaced_at, written_at): (DateTime<Utc>, DateTime<Utc>) = sqlx::query_as(
        "SELECT replaced_at, written_at FROM penfii.live_doc_records WHERE page_id = $1 AND id = $2",
    )
    .bind(page_id)
    .bind(record_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    erase(&mut tx, record_id, Some(actor)).await?;
    crate::audit::audit(
        &mut tx,
        workspace,
        Some(actor),
        "doc.record_deleted",
        "DOC",
        page_id,
        // `audit` adds how the call came (`via` = "mcp" and its ids); the app's name stays when the call log goes.
        json!({"recordId": record_id, "writtenAt": time(written_at), "replacedAt": time(replaced_at),
               "appName": crate::origin::via()}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Empties a record the caller has checked, holding the page row, and releases its files.
pub(crate) async fn erase(
    conn: &mut PgConnection,
    record_id: Uuid,
    actor: Option<Uuid>,
) -> Result<(), CoreError> {
    let files = release(conn, &[record_id]).await?;
    sqlx::query(
        "UPDATE penfii.doc_records
         SET title = NULL, content_md = NULL, content_hash = NULL, deleted_at = now(), deleted_by = $2
         WHERE id = $1",
    )
    .bind(record_id)
    .bind(actor)
    .execute(&mut *conn)
    .await?;
    crate::files::retire_unreferenced(conn, &files).await?;
    Ok(())
}

/// Takes the files of the records away from them; the caller, who holds the page rows, retires those nothing else
/// holds. The file rows are locked first, so that an attach on its way sees them held or gone, never in between.
///
/// A page keeps its own row for a file its text no longer names until a later save tidies it, and readers could open
/// the file through it. That row goes here too, unless the saved text, a Version or another record that can still be
/// seen holds the file.
async fn release(conn: &mut PgConnection, records: &[Uuid]) -> Result<Vec<Uuid>, CoreError> {
    let files: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.files
         WHERE id IN (SELECT file_id FROM penfii.doc_record_files WHERE record_id = ANY($1))
         ORDER BY id FOR UPDATE",
    )
    .bind(records)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM penfii.doc_record_files WHERE record_id = ANY($1)")
        .bind(records)
        .execute(&mut *conn)
        .await?;
    if files.is_empty() {
        return Ok(files);
    }
    let pages: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, content_md FROM penfii.doc_pages
         WHERE id IN (SELECT page_id FROM penfii.doc_records WHERE id = ANY($1))",
    )
    .bind(records)
    .fetch_all(&mut *conn)
    .await?;
    for (page, content) in pages {
        let named: Vec<Uuid> = crate::mdderive::derive(&content)
            .files
            .into_iter()
            .collect();
        sqlx::query(
            "DELETE FROM penfii.doc_page_files
             WHERE page_id = $1 AND file_id = ANY($2) AND NOT (file_id = ANY($3))
               AND file_id NOT IN (SELECT file_id FROM penfii.doc_version_files WHERE page_id = $1)
               AND file_id NOT IN (SELECT f.file_id FROM penfii.doc_record_files f
                                   JOIN penfii.live_doc_records r ON r.id = f.record_id WHERE r.page_id = $1)",
        )
        .bind(page)
        .bind(&files)
        .bind(named)
        .execute(&mut *conn)
        .await?;
    }
    Ok(files)
}

/// Removes the records past the retention period and releases their files, page by page under the page's row lock, as a
/// save or a restore holds it. Deleted records keep their place. Returns how many records went.
pub async fn purge_expired(pool: &PgPool) -> Result<u64, CoreError> {
    const EXPIRED: &str = "r.deleted_at IS NULL AND p.retention_days > 0
         AND r.replaced_at <= clock_timestamp() - make_interval(days => p.retention_days)";
    let pages: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT DISTINCT r.page_id FROM penfii.doc_records r, penfii.doc_record_policy p
         WHERE {EXPIRED} ORDER BY r.page_id LIMIT $1"
    ))
    .bind(PAGES_PER_PASS)
    .fetch_all(pool)
    .await?;
    let mut removed = 0;
    for page in pages {
        // A page that fails is left for the next pass and does not stop the others.
        match purge_page(pool, page, EXPIRED).await {
            Ok(count) => removed += count,
            Err(error) => {
                tracing::warn!(%page, ?error, "doc record retention failed for a page");
            }
        }
    }
    Ok(removed)
}

async fn purge_page(pool: &PgPool, page: Uuid, expired: &str) -> Result<u64, CoreError> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT 1 FROM penfii.doc_pages WHERE id = $1 FOR UPDATE")
        .bind(page)
        .execute(&mut *tx)
        .await?;
    let records: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT r.id FROM penfii.doc_records r, penfii.doc_record_policy p
         WHERE r.page_id = $1 AND {expired}"
    ))
    .bind(page)
    .fetch_all(&mut *tx)
    .await?;
    let files = release(&mut tx, &records).await?;
    let removed = sqlx::query("DELETE FROM penfii.doc_records WHERE id = ANY($1)")
        .bind(&records)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    crate::files::retire_unreferenced(&mut tx, &files).await?;
    tx.commit().await?;
    Ok(removed)
}

/// Hourly clean-up of the records past the retention period, the first pass shortly after start.
pub fn spawn(pool: PgPool) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("doc record retention", async move {
        crate::lifecycle::pause(Duration::from_secs(60)).await;
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("doc record retention", purge_expired(&pool)).await {
                Ok(0) => {}
                Ok(count) => tracing::info!(count, "expired doc records removed"),
                Err(error) => tracing::warn!(?error, "doc record retention failed"),
            }
            crate::lifecycle::pause(Duration::from_secs(3600)).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(value: Option<&str>) -> Result<i64, String> {
        retention_from(&|name| (name == RETENTION_SETTING).then(|| value.map(str::to_string))?)
    }

    #[test]
    fn the_retention_is_ninety_days_unless_set_and_zero_is_for_ever() {
        assert_eq!(read(None), Ok(90));
        assert_eq!(read(Some("")), Ok(90));
        assert_eq!(read(Some("0")), Ok(0));
        assert_eq!(read(Some("30")), Ok(30));
        assert!(read(Some("-1")).is_err());
        assert!(read(Some("soon")).is_err());
    }
}
