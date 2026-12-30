use super::trash;
use crate::error::CoreError;
use crate::visibility::{self, DocRights};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub(super) fn check_visibility(value: &str) -> Result<(), CoreError> {
    match value {
        "WORKSPACE" | "RESTRICTED" | "PROJECT" => Ok(()),
        _ => Err(CoreError::validation(
            "visibility is WORKSPACE, PROJECT or RESTRICTED",
        )),
    }
}

pub(super) async fn rights_of(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<DocRights, CoreError> {
    Ok(visibility::doc_rights(conn, actor, &[page_id])
        .await?
        .get(&page_id)
        .copied()
        .unwrap_or_default())
}

/// Whether the person may read at least one of these pages, live or in the trash.
pub async fn any_readable(pool: &PgPool, actor: Uuid, ids: &[Uuid]) -> Result<bool, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    if !crate::visibility::docs(&mut conn, actor, ids)
        .await?
        .is_empty()
    {
        return Ok(true);
    }
    Ok(crate::visibility::trashed_doc_rights(&mut conn, actor, ids)
        .await?
        .values()
        .any(|rights| rights.read))
}

/// Whether the person can read the page now: live, or in the trash where it is read-only (the page then answers with its
/// `trash` block). An erased page, or one they have lost, is not readable. Used by the live socket of an open page, which
/// only tells the page to be read again and does not lock anything.
pub async fn readable(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<bool, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    if rights_of(&mut tx, actor, page_id).await?.read {
        return Ok(true);
    }
    Ok(visibility::trashed_doc_rights(&mut tx, actor, &[page_id])
        .await?
        .get(&page_id)
        .is_some_and(|rights| rights.read))
}

/// Locks the page row and returns its Workspace. A page the person cannot read is not found.
pub(super) async fn lock_readable(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<(Uuid, DocRights), CoreError> {
    readable_rights(conn, actor, page_id, true).await
}

/// [`lock_readable`], with the row lock only when `lock` asks for it.
pub(super) async fn readable_rights(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    lock: bool,
) -> Result<(Uuid, DocRights), CoreError> {
    let Some(workspace) = sqlx::query_scalar::<_, Uuid>(&format!(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL{}",
        if lock { " FOR UPDATE" } else { "" }
    ))
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Err(trash::write_refusal(conn, actor, page_id).await?);
    };
    let rights = rights_of(conn, actor, page_id).await?;
    if !rights.read {
        return Err(CoreError::NotFound);
    }
    Ok((workspace, rights))
}
