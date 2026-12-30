use super::lock_readable;
use crate::error::CoreError;
use sqlx::{PgPool, Row};
use uuid::Uuid;

/// Called by the editor right after an upload so collaborators can fetch the file before the next
/// materialization lists it (T43). The file must be the author's own finished upload in this
/// Workspace and not attached to a message.
pub async fn attach_file(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    file_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    if !rights.edit {
        return Err(CoreError::forbidden("you cannot edit this page"));
    }
    let file = sqlx::query(
        "SELECT workspace_id, created_by FROM penfii.files WHERE id=$1 AND state='AVAILABLE' AND deleted_at IS NULL FOR SHARE",
    )
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    if file.try_get::<Uuid, _>("workspace_id")? != workspace
        || file.try_get::<Uuid, _>("created_by")? != actor
    {
        return Err(CoreError::NotFound);
    }
    let on_message = crate::files::bound_outside_docs(&mut tx, file_id).await?;
    if on_message {
        return Err(CoreError::NotFound);
    }
    // A file already on pages is read through them: one the uploader may no longer read (taken off a RESTRICTED Doc)
    // is not put on another page, where it would open again for them and that page's readers.
    let on_pages: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.doc_page_files WHERE file_id=$1)
             OR EXISTS(SELECT 1 FROM penfii.doc_record_files WHERE file_id=$1)",
    )
    .bind(file_id)
    .fetch_one(&mut *tx)
    .await?;
    if on_pages
        && !crate::visibility::files(&mut tx, actor, &[file_id])
            .await?
            .contains(&file_id)
    {
        return Err(CoreError::NotFound);
    }
    sqlx::query(
        "INSERT INTO penfii.doc_page_files(page_id,file_id,attached_by) VALUES($1,$2,$3)
         ON CONFLICT (page_id,file_id) DO UPDATE SET unreferenced_since = NULL",
    )
    .bind(page_id)
    .bind(file_id)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
