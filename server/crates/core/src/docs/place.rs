use super::{
    check_project, emit_doc, lock_readable, next_position, project_mismatch, retarget_subtree,
    rights_of, trash,
};
use crate::access;
use crate::error::CoreError;
use crate::events;
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

/// Where a page is going: under `parent_id` (none: the top level) before `before_id`, and, when `project` is given
/// (`Some(None)` is "no Project"), in that Project. Leaving `project` out keeps the page's own.
#[derive(Debug, Clone, Copy, Default)]
pub struct Placement {
    pub parent_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    pub project: Option<Option<Uuid>>,
}

/// What a move did, or would do.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePlan {
    /// The page and everything below it.
    pub pages: i64,
    pub from_project_id: Option<Uuid>,
    pub to_project_id: Option<Uuid>,
    pub changes_project: bool,
    pub new_parent_id: Option<Uuid>,
}

pub async fn move_page(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    parent_id: Option<Uuid>,
    before_id: Option<Uuid>,
) -> Result<(), CoreError> {
    move_to(
        pool,
        actor,
        page_id,
        Placement {
            parent_id,
            before_id,
            project: None,
        },
    )
    .await
    .map(|_| ())
}

/// Moves a page, and with it the Project of its tree when `placement.project` says so, in one transaction: the
/// tree is whole before and after, and a failure changes nothing. The right to move (edit) and the right to change
/// the Project (manage on every page of the tree, and a part in the new Project) are both asked for, as before.
/// Sharing is not touched.
pub async fn move_to(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = move_in(&mut tx, actor, page_id, placement).await?;
    tx.commit().await?;
    Ok(plan)
}

/// The same move, run and rolled back: what [`move_to`] would do, or the rule that would stop it, with nothing
/// changed and no event written. The confirmation of the web app and the move itself cannot disagree.
pub async fn preview_move(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = move_in(&mut tx, actor, page_id, placement).await;
    tx.rollback().await?;
    plan
}

async fn move_in(
    tx: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let Placement {
        parent_id,
        before_id,
        project,
    } = placement;
    let Some(workspace) = sqlx::query_scalar::<_, Uuid>(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        // A page in the trash is not moved: a reader is told so, anyone else gets not found.
        return Err(trash::write_refusal(tx, actor, page_id).await?);
    };
    // One tree edit at a time per Workspace: two moves that are fine alone could close a loop.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
        .bind(workspace)
        .execute(&mut *tx)
        .await?;
    let (_, rights) = lock_readable(&mut *tx, actor, page_id).await?;
    if !rights.edit {
        return Err(CoreError::forbidden("you cannot move this page"));
    }
    let row = sqlx::query("SELECT parent_id, project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    let old_parent: Option<Uuid> = row.try_get("parent_id")?;
    let current_project: Option<Uuid> = row.try_get("project_id")?;
    let target_project = project.unwrap_or(current_project);
    let changes_project = target_project != current_project;
    if changes_project {
        if !rights.manage {
            return Err(CoreError::forbidden(
                "you cannot move this page to a Project",
            ));
        }
        check_project(&mut *tx, workspace, target_project).await?;
        if let Some(target) = target_project {
            access::require_project_participant(&mut *tx, target, actor).await?;
        }
    }
    if let Some(target) = parent_id {
        let target_workspace: Option<Uuid> = sqlx::query_scalar(
            "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
        )
        .bind(target)
        .fetch_optional(&mut *tx)
        .await?;
        let target_rights = rights_of(&mut *tx, actor, target).await?;
        if target_workspace != Some(workspace) || !target_rights.read || !target_rights.edit {
            return Err(CoreError::rule(
                "doc_parent_invalid",
                "the new parent page is not available",
            ));
        }
        // The new parent has the Project the page will have.
        let parent_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
                .bind(target)
                .fetch_one(&mut *tx)
                .await?;
        if parent_project != target_project {
            return Err(project_mismatch());
        }
        // The new parent must not be the page itself or any page below it.
        let loops: bool = sqlx::query_scalar(
            "WITH RECURSIVE up AS (
               SELECT id, parent_id FROM penfii.doc_pages WHERE id=$1
               UNION ALL
               SELECT p.id, p.parent_id FROM penfii.doc_pages p JOIN up ON p.id = up.parent_id
             ) SELECT EXISTS(SELECT 1 FROM up WHERE id=$2)",
        )
        .bind(target)
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
        if loops {
            return Err(CoreError::rule(
                "doc_cycle",
                "a page cannot be moved into itself or its own subpage",
            ));
        }
    }
    let position = match before_id {
        Some(before) => {
            let row = sqlx::query(
                "SELECT position, parent_id FROM penfii.doc_pages WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
            )
            .bind(before)
            .bind(workspace)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| CoreError::validation("beforeId is not a page"))?;
            let sibling_parent: Option<Uuid> = row.try_get("parent_id")?;
            if sibling_parent != parent_id {
                return Err(CoreError::validation(
                    "beforeId is not under the new parent",
                ));
            }
            let position: i32 = row.try_get("position")?;
            sqlx::query(
                "UPDATE penfii.doc_pages SET position=position+1
                 WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
                   AND position >= $3 AND id <> $4",
            )
            .bind(workspace)
            .bind(parent_id)
            .bind(position)
            .bind(page_id)
            .execute(&mut *tx)
            .await?;
            position
        }
        None => next_position(&mut *tx, workspace, parent_id).await?,
    };
    sqlx::query(
        "UPDATE penfii.doc_pages SET parent_id=$2, position=$3, updated_at=now() WHERE id=$1",
    )
    .bind(page_id)
    .bind(parent_id)
    .bind(position)
    .execute(&mut *tx)
    .await?;
    let below: Vec<Uuid> = if changes_project {
        // The page is in its new place; it and its tree take the new Project (every page below must be manageable and
        // none may already be in another Project).
        retarget_subtree(
            &mut *tx,
            actor,
            workspace,
            page_id,
            current_project,
            target_project,
        )
        .await?
    } else {
        sqlx::query_scalar(
            "WITH RECURSIVE down AS (
               SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
               UNION ALL
               SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
             ) SELECT id FROM down",
        )
        .bind(page_id)
        .fetch_all(&mut *tx)
        .await?
    };
    let mut facts = json!({"oldParentId": old_parent, "newParentId": parent_id});
    if changes_project {
        facts["oldProjectId"] = json!(current_project);
        facts["newProjectId"] = json!(target_project);
    }
    events::emit(
        &mut *tx,
        emit_doc(workspace, page_id, None, "doc.moved", actor, facts),
    )
    .await?;
    if changes_project {
        for id in std::iter::once(page_id).chain(below.iter().copied()) {
            let version: i64 =
                sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            events::emit(
                &mut *tx,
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
    Ok(MovePlan {
        pages: 1 + below.len() as i64,
        from_project_id: current_project,
        to_project_id: target_project,
        changes_project,
        new_parent_id: parent_id,
    })
}

pub(super) async fn manager_count(
    conn: &mut PgConnection,
    page_id: Uuid,
) -> Result<i64, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_page_participants WHERE page_id=$1 AND access_role='MANAGER'",
    )
    .bind(page_id)
    .fetch_one(&mut *conn)
    .await?)
}
