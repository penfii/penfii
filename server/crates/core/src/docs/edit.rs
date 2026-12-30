use super::{
    check_project, clean_title, emit_doc, load_page, lock_readable, page_json, set_tree_project,
};
use crate::access;
use crate::error::CoreError;
use crate::events;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub async fn patch(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    title: Option<String>,
    project_id: Option<Option<Uuid>>,
    full_width: Option<bool>,
) -> Result<Value, CoreError> {
    let title = title.map(|t| clean_title(&t)).transpose()?;
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    if title.is_some() && !rights.edit {
        return Err(CoreError::forbidden("you cannot rename this page"));
    }
    if full_width.is_some() && !rights.edit {
        return Err(CoreError::forbidden(
            "you cannot change the layout of this page",
        ));
    }
    // The layout is a setting of the page, not part of what is saved: it moves neither `revision_no`
    // nor `updated_at` and writes no Version, so a draft that is being saved against the current
    // revision is not turned into a conflict by it, and "last edited" stays true. Its event only
    // tells open pages to read it again (`docs::live`); search ignores it.
    if let Some(full_width) = full_width {
        let changed = sqlx::query(
            "UPDATE penfii.doc_pages SET full_width = $2 WHERE id = $1 AND full_width IS DISTINCT FROM $2",
        )
        .bind(page_id)
        .bind(full_width)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed > 0 {
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    page_id,
                    None,
                    "doc.layout_changed",
                    actor,
                    json!({"fullWidth": full_width}),
                ),
            )
            .await?;
        }
    }
    if project_id.is_some() && !rights.manage {
        return Err(CoreError::forbidden(
            "you cannot move this page to a Project",
        ));
    }
    let mut moved_with: Vec<Uuid> = Vec::new();
    if let Some(project) = project_id {
        check_project(&mut tx, workspace, project).await?;
        if let Some(project) = project {
            access::require_project_participant(&mut tx, project, actor).await?;
        }
        moved_with = set_tree_project(&mut tx, actor, workspace, page_id, project).await?;
    }
    if let Some(title) = title {
        let renames: bool = sqlx::query_scalar(
            "SELECT title IS DISTINCT FROM $2 FROM penfii.doc_pages WHERE id=$1",
        )
        .bind(page_id)
        .bind(&title)
        .fetch_one(&mut *tx)
        .await?;
        if renames {
            super::records::before_change(&mut tx, page_id, actor, true).await?;
        }
        let version: i64 = sqlx::query_scalar(
            "UPDATE penfii.doc_pages SET title=$2, revision_no=revision_no+1, updated_by=$3, updated_at=now(), materialized_at=now()
             WHERE id=$1 AND title IS DISTINCT FROM $2 RETURNING revision_no",
        )
        .bind(page_id)
        .bind(&title)
        .bind(actor)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(0);
        if version > 0 {
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    page_id,
                    Some(version),
                    "doc.updated",
                    actor,
                    json!({"source": "title", "editorIds": [actor]}),
                ),
            )
            .await?;
        }
    } else if project_id.is_some() {
        // A Project change moves the page between filters; the document's project field follows.
        for id in std::iter::once(page_id).chain(moved_with) {
            let version: i64 =
                sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    id,
                    Some(version),
                    "doc.updated",
                    actor,
                    json!({"source": "project", "editorIds": [actor]}),
                ),
            )
            .await?;
        }
    }
    let page = load_page(&mut tx, page_id).await?;
    let value = page_json(&mut tx, actor, page).await?;
    tx.commit().await?;
    Ok(value)
}
