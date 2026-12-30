use crate::error::CoreError;
use crate::visibility;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

pub(super) async fn next_position(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    parent_id: Option<Uuid>,
) -> Result<i32, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(max(position),0)+1 FROM penfii.doc_pages
         WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(parent_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// A key doc is pinned to the Project the page is in. When a page is deleted or leaves that Project its pin goes
/// with it, in the same transaction; the list of pins checks again when it is read.
pub(super) async fn drop_stale_doc_pins(
    conn: &mut PgConnection,
    ids: &[Uuid],
) -> Result<(), CoreError> {
    sqlx::query(
        "DELETE FROM penfii.project_pins pp USING penfii.doc_pages d
         WHERE pp.doc_id = d.id AND d.id = ANY($1)
           AND (d.deleted_at IS NOT NULL OR d.project_id IS DISTINCT FROM pp.project_id)",
    )
    .bind(ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(super) fn project_mismatch() -> CoreError {
    CoreError::rule(
        "doc_project_mismatch",
        "a page and its parent page belong to the same Project, or to none; link a page of another Project instead",
    )
}

/// A page in an archived Project takes no comment, edit or removal of one: the page and its comments are read-only
/// until the Project is unarchived (the page's own rights already forbid editing it, see `visibility::doc_rights`).
/// The refusal names which it is: a Project in the trash answers `project_trashed`, also when it was archived before.
pub(super) async fn require_project_open(
    conn: &mut PgConnection,
    page_id: Uuid,
) -> Result<(), CoreError> {
    let closed: Option<Option<bool>> = sqlx::query_scalar(
        "SELECT (SELECT bool_or(pr.trashed_at IS NOT NULL) FROM penfii.projects pr
                  WHERE pr.id IN (p.project_id, p.scope_project_id)
                    AND (pr.archived_at IS NOT NULL OR pr.trashed_at IS NOT NULL))
         FROM penfii.doc_pages p WHERE p.id = $1",
    )
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?;
    match closed.flatten() {
        Some(true) => Err(CoreError::project_not_writable("project_trashed")),
        Some(false) => Err(CoreError::project_not_writable("project_archived")),
        None => Ok(()),
    }
}

/// Where Projects stand, for someone who reads Docs in them (PFI-299): ARCHIVED and TRASHED take no writes. The name is
/// the Project's participants' alone; anyone else learns no more than a refused write already says.
pub(super) async fn project_states(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<Vec<(Uuid, &'static str, Option<String>)>, CoreError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // Participation as `penfii.in_share_scope` has it, but for its trash clause: a Project in the trash lets nobody in,
    // and the people who took part are still told which one it is.
    let rows: Vec<(Uuid, bool, bool, Option<String>)> = sqlx::query_as(
        "SELECT p.id, p.trashed_at IS NOT NULL, p.archived_at IS NOT NULL,
                CASE WHEN EXISTS (SELECT 1 FROM penfii.project_user_grants g WHERE g.project_id = p.id AND g.user_id = $2)
                       OR EXISTS (SELECT 1 FROM penfii.project_teams pt
                                  JOIN penfii.team_members tm ON tm.team_id = pt.team_id
                                  WHERE pt.project_id = p.id AND pt.access_role IS NOT NULL AND tm.user_id = $2)
                       OR EXISTS (SELECT 1 FROM penfii.project_group_grants pg
                                  JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL
                                  LEFT JOIN penfii.group_members gm ON gm.group_id = gr.id
                                  LEFT JOIN penfii.team_members tm ON tm.team_id = gr.system_team_id
                                  WHERE pg.project_id = p.id AND (gm.user_id = $2 OR tm.user_id = $2))
                     THEN p.name END
         FROM penfii.projects p WHERE p.id = ANY($1) ORDER BY p.id",
    )
    .bind(ids)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, trashed, archived, name)| {
            let state = match (trashed, archived) {
                (true, _) => "TRASHED",
                (false, true) => "ARCHIVED",
                (false, false) => "ACTIVE",
            };
            (id, state, name)
        })
        .collect())
}

pub(super) async fn check_project(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<(), CoreError> {
    if let Some(project) = project_id {
        let found: Option<bool> = sqlx::query_scalar(
            "SELECT archived_at IS NOT NULL FROM penfii.projects
             WHERE id=$1 AND workspace_id=$2 AND trashed_at IS NULL",
        )
        .bind(project)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
        match found {
            None => return Err(CoreError::validation("unknown Project")),
            // A page is not made in, or moved into, an archived Project.
            Some(true) => {
                return Err(CoreError::project_not_writable("project_archived"));
            }
            Some(false) => {}
        }
    }
    Ok(())
}

/// Sets the Project of the tree that starts at `page_id`. Only the root of a tree can change Project, and it takes
/// every page below it along, so a tree never mixes Projects. A page under a parent can only be given the Project
/// its parent has (nothing changes); to put it elsewhere, move it to the top level first or move the whole tree.
/// A tree that already mixes Projects (from before this rule) is left as it is: it is repaired with
/// [`recovery::repair_project_conflict`], never overwritten here. The person must manage every page of the tree, so
/// a page they cannot manage or cannot read stops the change, and the answer does not say which. Returns the ids
/// of the pages below the root that changed.
pub(super) async fn set_tree_project(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    page_id: Uuid,
    project: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    let row = sqlx::query("SELECT parent_id, project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *conn)
        .await?;
    let parent: Option<Uuid> = row.try_get("parent_id")?;
    let current: Option<Uuid> = row.try_get("project_id")?;
    if let Some(parent) = parent {
        let parent_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
                .bind(parent)
                .fetch_one(&mut *conn)
                .await?;
        if parent_project != project {
            return Err(project_mismatch());
        }
        return Ok(Vec::new());
    }
    if current == project {
        return Ok(Vec::new());
    }
    retarget_subtree(conn, actor, workspace, page_id, current, project).await
}

/// The part of a Project change that takes a root's whole tree along (see [`set_tree_project`]): the lock, the
/// check that the tree does not already mix Projects, the rights on every page of it and the update.
pub(super) async fn retarget_subtree(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    page_id: Uuid,
    current: Option<Uuid>,
    project: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    crate::locks::doc_tree(&mut *conn, workspace).await?;
    let below: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE down AS (
           SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
           UNION ALL
           SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
         ) SELECT d.id FROM down d JOIN penfii.doc_pages p ON p.id = d.id
           WHERE p.project_id IS DISTINCT FROM $2",
    )
    .bind(page_id)
    .bind(current)
    .fetch_all(&mut *conn)
    .await?;
    if !below.is_empty() {
        return Err(CoreError::rule(
            "doc_project_tree_mixed",
            "pages below this page belong to another Project; repair the tree first",
        ));
    }
    let all: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE down AS (
           SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
           UNION ALL
           SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
         ) SELECT id FROM down",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    let rights = visibility::doc_rights(conn, actor, &all).await?;
    if all
        .iter()
        .any(|id| !rights.get(id).is_some_and(|r| r.manage))
    {
        return Err(CoreError::forbidden(
            "you cannot move every page below this page to a Project",
        ));
    }
    sqlx::query(
        "UPDATE penfii.doc_pages SET project_id=$2, updated_at=now() WHERE id=$1 OR id = ANY($3)",
    )
    .bind(page_id)
    .bind(project)
    .bind(&all)
    .execute(&mut *conn)
    .await?;
    let mut changed = all.clone();
    changed.push(page_id);
    drop_stale_doc_pins(conn, &changed).await?;
    Ok(all)
}
