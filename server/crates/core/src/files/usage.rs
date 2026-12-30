//! How much the files take, for the people who run a Workspace (PFI-266). Sizes are what was uploaded; the database
//! and the disks belong to the server's operator (`admin-cli storage-report`).

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{CoreError, Limits, access};

/// In the order a file that is used in several places is counted, then the two that nothing uses.
const USES: [&str; 5] = ["DOC", "TICKET", "MESSAGE", "UNBOUND", "REMOVED_PENDING"];

/// A removed file (`f`) whose object the storage consumer has not deleted yet.
const PENDING: &str = "SELECT 1 FROM penfii.domain_events e
    JOIN penfii.outbox o ON o.event_id = e.event_id
    LEFT JOIN penfii.consumer_receipts r ON r.event_id = e.event_id AND r.consumer = 'storage'
    WHERE e.target_kind = 'FILE' AND e.target_id = f.id AND e.event_kind = 'storage.file_delete'
      AND (o.dispatched_at IS NULL OR r.state <> 'DONE')";

const DISK_NOTE: &str =
    "Free space on the host's disks is not measured here: check it with `df` (see operations.md).";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStorage {
    pub measured_at: DateTime<Utc>,
    pub files: StoredFiles,
    pub limits: StorageLimits,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFiles {
    pub total_count: i64,
    pub total_bytes: i64,
    pub by_use: Vec<FileUse>,
}

#[derive(Debug, Serialize)]
pub struct FileUse {
    #[serde(rename = "use")]
    pub used_in: &'static str,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageLimits {
    pub file_max_bytes: Option<i64>,
    pub message_file_max_count: Option<i64>,
    pub message_file_max_bytes: Option<i64>,
    /// `PENFII_TRASH_RETENTION_DAYS`; null: the Ticket trash is not emptied by itself.
    pub ticket_trash_days: Option<i64>,
    /// The Workspace's setting for the Project and channel trash; null: off.
    pub space_cleanup_days: Option<i64>,
}

/// Owners and admins only. Files of this Workspace whose bytes are stored: finished uploads, and removed ones whose
/// object the storage consumer has not deleted yet. A file is counted once.
pub async fn workspace_storage(
    pool: &PgPool,
    limits: &Limits,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<WorkspaceStorage, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let role = access::require_member(&mut conn, workspace_id, actor).await?;
    if role != "OWNER" && role != "ADMIN" {
        return Err(CoreError::forbidden("workspace owner or admin required"));
    }
    let rows: Vec<(String, i64, i64)> = sqlx::query_as(&format!(
        "SELECT CASE
                  WHEN f.deleted_at IS NOT NULL THEN 'REMOVED_PENDING'
                  WHEN EXISTS (SELECT 1 FROM penfii.doc_page_files WHERE file_id = f.id)
                    OR EXISTS (SELECT 1 FROM penfii.doc_version_files WHERE file_id = f.id)
                    OR EXISTS (SELECT 1 FROM penfii.doc_record_files WHERE file_id = f.id)
                    OR EXISTS (SELECT 1 FROM penfii.doc_comment_files WHERE file_id = f.id) THEN 'DOC'
                  WHEN EXISTS (SELECT 1 FROM penfii.ticket_attachments WHERE file_id = f.id) THEN 'TICKET'
                  WHEN EXISTS (SELECT 1 FROM penfii.message_attachments WHERE file_id = f.id)
                    OR EXISTS (SELECT 1 FROM penfii.message_version_files WHERE file_id = f.id) THEN 'MESSAGE'
                  ELSE 'UNBOUND'
                END,
                count(*), COALESCE(sum(f.byte_size), 0)::bigint
         FROM penfii.files f
         WHERE f.workspace_id = $1
           AND ((f.deleted_at IS NULL AND f.state = 'AVAILABLE')
             OR (f.deleted_at IS NOT NULL AND EXISTS (
                   {PENDING})))
         GROUP BY 1"
    ))
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let space_cleanup_days: Option<i32> = sqlx::query_scalar(
        "SELECT space_cleanup_days FROM penfii.workspace_trash_settings
         WHERE workspace_id = $1 AND space_cleanup_enabled",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let by_use: Vec<FileUse> = USES
        .iter()
        .map(|&used_in| {
            let (count, bytes) = rows
                .iter()
                .find(|row| row.0 == used_in)
                .map_or((0, 0), |row| (row.1, row.2));
            FileUse {
                used_in,
                count,
                bytes,
            }
        })
        .collect();
    Ok(WorkspaceStorage {
        measured_at: Utc::now(),
        files: StoredFiles {
            total_count: by_use.iter().map(|one| one.count).sum(),
            total_bytes: by_use.iter().map(|one| one.bytes).sum(),
            by_use,
        },
        limits: StorageLimits {
            file_max_bytes: limits.file_max_bytes,
            message_file_max_count: limits.message_file_max_count,
            message_file_max_bytes: limits.message_file_max_bytes,
            ticket_trash_days: Some(crate::work::ticket_lifecycle::trash_retention_days())
                .filter(|days| *days > 0),
            space_cleanup_days: space_cleanup_days.map(i64::from),
        },
    })
}

/// Database size and the 15 largest tables, the files of each Workspace by state, what waits to be deleted, and the
/// profile photos.
pub async fn server_storage(pool: &PgPool) -> Result<serde_json::Value, CoreError> {
    let database: i64 = sqlx::query_scalar("SELECT pg_database_size(current_database())")
        .fetch_one(pool)
        .await?;
    let tables: Vec<(String, i64)> = sqlx::query_as(
        "SELECT n.nspname || '.' || c.relname, pg_total_relation_size(c.oid)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY 2 DESC, 1 LIMIT 15",
    )
    .fetch_all(pool)
    .await?;
    let files: Vec<(Uuid, String, String, i64, i64)> = sqlx::query_as(
        "SELECT w.id, w.name, f.state,
                count(*), COALESCE(sum(f.byte_size), 0)::bigint
         FROM penfii.files f JOIN penfii.workspaces w ON w.id = f.workspace_id
         WHERE f.deleted_at IS NULL
         GROUP BY 1, 2, 3 ORDER BY 2, 1, 3",
    )
    .fetch_all(pool)
    .await?;
    let pending: (i64, i64) = sqlx::query_as(&format!(
        "SELECT count(*), COALESCE(sum(f.byte_size), 0)::bigint FROM penfii.files f
         WHERE f.deleted_at IS NOT NULL AND EXISTS ({PENDING})"
    ))
    .fetch_one(pool)
    .await?;
    let avatars: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.users WHERE avatar_object_key IS NOT NULL")
            .fetch_one(pool)
            .await?;
    Ok(serde_json::json!({
        "databaseBytes": database,
        "largestTables": tables.iter().map(|(name, bytes)| serde_json::json!({"table": name, "bytes": bytes})).collect::<Vec<_>>(),
        "files": files.iter().map(|(id, name, state, count, bytes)| serde_json::json!({
            "workspaceId": id, "workspace": name, "state": state, "count": count, "bytes": bytes,
        })).collect::<Vec<_>>(),
        "deletionPending": {"count": pending.0, "bytes": pending.1},
        "avatars": {"count": avatars},
        "note": DISK_NOTE,
    }))
}
