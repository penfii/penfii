//! Where a file is bound, and the rules every attach path shares.
//!
//! A file belongs to at most one message, one Ticket attachment, one Doc comment, or any number of
//! Doc pages that name it. Chat, Docs and Tickets all ask here instead of each repeating "is it still unbound?",
//! so a new place that carries files only adds its table to the two queries below.

use std::collections::HashSet;

use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::{StoredFile, load_file_for_update};
use crate::error::CoreError;
use crate::events;

/// Files that sit on a message, in a Doc page or on a Ticket.
pub(crate) async fn bound_anywhere(
    conn: &mut PgConnection,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.message_attachments WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.doc_page_files WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.ticket_attachments WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.doc_comment_files WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.doc_record_files WHERE file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Files that are not free for a Doc page to take: a message or a Ticket already owns them.
pub(crate) async fn bound_outside_docs(
    conn: &mut PgConnection,
    file_id: Uuid,
) -> Result<bool, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.message_attachments WHERE file_id = $1)
             OR EXISTS(SELECT 1 FROM penfii.ticket_attachments WHERE file_id = $1)
             OR EXISTS(SELECT 1 FROM penfii.doc_comment_files WHERE file_id = $1)",
    )
    .bind(file_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Locks a finished upload so the caller may bind it: the actor's own file in this Workspace,
/// `AVAILABLE`, not deleted and not bound anywhere yet.
pub(crate) async fn claim_unbound(
    conn: &mut PgConnection,
    actor_id: Uuid,
    workspace_id: Uuid,
    file_id: Uuid,
) -> Result<StoredFile, CoreError> {
    let Some(row) = load_file_for_update(conn, file_id).await? else {
        return Err(CoreError::validation("file is not available"));
    };
    let file = row.stored();
    if file.created_by != actor_id
        || file.workspace_id != workspace_id
        || file.state != "AVAILABLE"
        || file.deleted
    {
        return Err(CoreError::validation("file is not available"));
    }
    if !bound_anywhere(conn, &[file_id]).await?.is_empty() {
        return Err(CoreError::conflict(
            "file_attached",
            "file is already attached",
        ));
    }
    Ok(file)
}

/// Inline file links in a new body must name finished uploads that the command will bind.
pub(crate) async fn validate_markdown_uploads(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    links: &[(u32, Uuid)],
    requested: &[Uuid],
) -> Result<(), CoreError> {
    crate::mdbody::require_attached(links, requested)?;
    let mut checked = HashSet::new();
    for &(index, id) in links {
        if checked.insert(id) {
            claim_unbound(conn, actor, workspace, id)
                .await
                .map_err(|error| match error {
                    CoreError::Validation(_) | CoreError::Conflict { .. } => {
                        crate::mdbody::file_unusable(index)
                    }
                    other => other,
                })?;
        }
    }
    Ok(())
}

/// The files that were bound to deleted rows: those that nothing else names any more are retired (their objects go after
/// the commit); a file another page, message, comment or Ticket still names is left alone.
pub(crate) async fn retire_unreferenced(
    conn: &mut PgConnection,
    candidates: &[Uuid],
) -> Result<i64, CoreError> {
    if candidates.is_empty() {
        return Ok(0);
    }
    let free: Vec<Uuid> = sqlx::query_scalar(
        "SELECT f FROM unnest($1::uuid[]) AS f
         WHERE NOT EXISTS (SELECT 1 FROM penfii.message_attachments WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.ticket_attachments WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_page_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_comment_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_version_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_record_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.message_version_files WHERE file_id = f)",
    )
    .bind(candidates)
    .fetch_all(&mut *conn)
    .await?;
    retire(conn, &free).await?;
    Ok(free.len() as i64)
}

/// What a deleted message held: its own rows go, the versions' too (there is no restoring a message), and the files that
/// nothing else names are retired. The caller holds the conversation and the message; the file rows are locked here, so
/// that an attach on its way sees them bound or retired, never in between.
pub(crate) async fn release_message_files(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<(), CoreError> {
    let files: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.files
         WHERE id IN (SELECT file_id FROM penfii.message_attachments WHERE message_id = $1
                      UNION SELECT file_id FROM penfii.message_version_files WHERE message_id = $1)
         ORDER BY id FOR UPDATE",
    )
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    if files.is_empty() {
        return Ok(());
    }
    for table in ["message_attachments", "message_version_files"] {
        sqlx::query(&format!("DELETE FROM penfii.{table} WHERE message_id = $1"))
            .bind(message_id)
            .execute(&mut *conn)
            .await?;
    }
    retire_unreferenced(conn, &files).await?;
    Ok(())
}

/// Marks files deleted for good (a later upload of the same key can never revive them), drops their
/// names and cancels their intake work. The object is not removed here: the same transaction records
/// `storage.file_delete`, and the storage consumer deletes the object after commit. The key is
/// unique to the uploaded object and never reused.
pub(crate) async fn retire(conn: &mut PgConnection, ids: &[Uuid]) -> Result<(), CoreError> {
    if ids.is_empty() {
        return Ok(());
    }
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "UPDATE penfii.files
         SET deleted_at = now(), generation = generation + 1, filename = ''
         WHERE id = ANY($1) AND deleted_at IS NULL
         RETURNING id, workspace_id",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE penfii.file_processing_tasks
         SET state = 'CANCELED', lease_token = NULL, lease_until = NULL
         WHERE file_id = ANY($1) AND state IN ('READY', 'RUNNING')",
    )
    .bind(ids)
    .execute(&mut *conn)
    .await?;
    for (id, workspace_id) in &rows {
        // The consumer reads the row. Facts stay empty: a key in the event could name the wrong object.
        events::emit_simple(
            conn,
            *workspace_id,
            "FILE",
            *id,
            "storage.file_delete",
            None,
            json!({}),
        )
        .await?;
    }
    Ok(())
}
