//! Doc trees that mix Projects, and the two safe ways to repair one.
//!
//! A tree of pages has one Project, or none ([`super::create_once`], [`super::patch`] and
//! [`super::move_page`] keep it so). Trees made before that rule can have a page whose Project is not its
//! parent's: most often a sub-page made with no Project under a page of a Project, which the Project's own
//! tree then does not show. Nothing here changes such a page by itself, and nothing overwrites a whole tree:
//! a person who manages the page sees it listed and chooses, for that one page, to
//!
//! - `ADOPT_PARENT_PROJECT`: give it, and the pages below it, the Project of its parent. Only for a page with
//!   no Project, and only when the pages below it have none either; a page with a Project of its own is never
//!   moved to another Project this way.
//! - `DETACH`: take it out from under its parent and make it a top-level page, keeping its own Project, content,
//!   history and links.
//!
//! The list holds only pages the person manages and whose parent they can read, so it says nothing about a page
//! they may not see. Sharing (visibility, participants) is never touched.

use serde::Serialize;
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::{emit_doc, next_position, rights_of};
use crate::access;
use crate::error::CoreError;
use crate::events;
use crate::visibility;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConflict {
    pub id: Uuid,
    pub title: String,
    pub project_id: Option<Uuid>,
    pub parent_id: Uuid,
    pub parent_title: String,
    pub parent_project_id: Option<Uuid>,
    /// The page and everything below it.
    pub subtree_size: i64,
    /// `ADOPT_PARENT_PROJECT` is offered only for a page with no Project of its own.
    pub can_adopt: bool,
}

pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Vec<ProjectConflict>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT c.id, c.title, c.project_id, c.parent_id, q.title AS parent_title, q.project_id AS parent_project_id,
                (WITH RECURSIVE down AS (
                   SELECT c.id AS id
                   UNION ALL
                   SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
                 ) SELECT count(*) FROM down) AS subtree_size
         FROM penfii.doc_pages c JOIN penfii.doc_pages q ON q.id = c.parent_id AND q.deleted_at IS NULL
         WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.project_id IS DISTINCT FROM q.project_id
         ORDER BY c.created_at, c.id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut ids = Vec::new();
    for row in &rows {
        ids.push(row.try_get::<Uuid, _>("id")?);
        ids.push(row.try_get::<Uuid, _>("parent_id")?);
    }
    let rights = visibility::doc_rights(&mut conn, actor, &ids).await?;
    let mut out = Vec::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let parent_id: Uuid = row.try_get("parent_id")?;
        if !rights.get(&id).is_some_and(|r| r.manage)
            || !rights.get(&parent_id).is_some_and(|r| r.read)
        {
            continue;
        }
        let project_id: Option<Uuid> = row.try_get("project_id")?;
        out.push(ProjectConflict {
            id,
            title: row.try_get("title")?,
            project_id,
            parent_id,
            parent_title: row.try_get("parent_title")?,
            parent_project_id: row.try_get("parent_project_id")?,
            subtree_size: row.try_get("subtree_size")?,
            can_adopt: project_id.is_none(),
        });
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repair {
    AdoptParentProject,
    Detach,
}

/// Repairs one page. `expected_parent` is the parent the person was shown: if the page has been moved since, or
/// no longer disagrees with its parent, nothing changes (`doc_project_conflict_changed`).
pub async fn repair(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    expected_parent: Uuid,
    action: Repair,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let workspace: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
        .bind(workspace)
        .execute(&mut *tx)
        .await?;
    let (_, rights) = super::lock_readable(&mut tx, actor, page_id).await?;
    if !rights.manage {
        return Err(CoreError::forbidden("you cannot repair this page"));
    }
    let row = sqlx::query("SELECT parent_id, project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    let parent: Option<Uuid> = row.try_get("parent_id")?;
    let project: Option<Uuid> = row.try_get("project_id")?;
    let changed = || {
        CoreError::conflict(
            "doc_project_conflict_changed",
            "the page was moved or repaired since it was listed",
        )
    };
    let Some(parent) = parent.filter(|p| *p == expected_parent) else {
        return Err(changed());
    };
    if !rights_of(&mut tx, actor, parent).await?.read {
        return Err(CoreError::NotFound);
    }
    let parent_project: Option<Uuid> =
        sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
            .bind(parent)
            .fetch_one(&mut *tx)
            .await?;
    if parent_project == project {
        return Err(changed());
    }
    let mut touched = vec![page_id];
    match action {
        Repair::AdoptParentProject => {
            if project.is_some() {
                return Err(CoreError::rule(
                    "doc_project_explicit",
                    "a page with a Project of its own is not moved to another Project; detach it instead",
                ));
            }
            if let Some(target) = parent_project {
                access::require_project_participant(&mut tx, target, actor).await?;
            }
            let below: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
                "WITH RECURSIVE down AS (
                   SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
                   UNION ALL
                   SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
                 ) SELECT p.id, p.project_id FROM down d JOIN penfii.doc_pages p ON p.id = d.id",
            )
            .bind(page_id)
            .fetch_all(&mut *tx)
            .await?;
            if below.iter().any(|(_, p)| p.is_some()) {
                return Err(CoreError::rule(
                    "doc_project_tree_mixed",
                    "pages below this page belong to a Project; repair those first",
                ));
            }
            let below_ids: Vec<Uuid> = below.iter().map(|(id, _)| *id).collect();
            let below_rights = visibility::doc_rights(&mut tx, actor, &below_ids).await?;
            if below_ids
                .iter()
                .any(|id| !below_rights.get(id).is_some_and(|r| r.manage))
            {
                return Err(CoreError::forbidden(
                    "you cannot repair every page below this page",
                ));
            }
            touched.extend(&below_ids);
            sqlx::query(
                "UPDATE penfii.doc_pages SET project_id=$2, updated_at=now() WHERE id = ANY($1)",
            )
            .bind(&touched)
            .bind(parent_project)
            .execute(&mut *tx)
            .await?;
            super::drop_stale_doc_pins(&mut tx, &touched).await?;
        }
        Repair::Detach => {
            if !rights.edit {
                return Err(CoreError::forbidden("you cannot move this page"));
            }
            let position = next_position(&mut tx, workspace, None).await?;
            sqlx::query(
                "UPDATE penfii.doc_pages SET parent_id=NULL, position=$2, updated_at=now() WHERE id=$1",
            )
            .bind(page_id)
            .bind(position)
            .execute(&mut *tx)
            .await?;
        }
    }
    for id in &touched {
        let version: i64 =
            sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        let (kind, facts) = match action {
            Repair::AdoptParentProject => (
                "doc.updated",
                json!({"source": "project", "editorIds": [actor]}),
            ),
            Repair::Detach => (
                "doc.moved",
                json!({"oldParentId": parent, "newParentId": null}),
            ),
        };
        events::emit(
            &mut tx,
            emit_doc(workspace, *id, Some(version), kind, actor, facts),
        )
        .await?;
    }
    crate::audit::audit(
        &mut tx,
        workspace,
        Some(actor),
        "doc.project_conflict_repaired",
        "DOC",
        page_id,
        json!({
            "action": match action {
                Repair::AdoptParentProject => "ADOPT_PARENT_PROJECT",
                Repair::Detach => "DETACH",
            },
            "parentId": parent,
            "projectId": project,
            "parentProjectId": parent_project,
            "pages": touched.len(),
        }),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}
