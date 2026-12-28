use super::{drop_stale_doc_pins, emit_doc, lock_readable, rights_of};
use crate::error::CoreError;
use crate::events;
use crate::visibility::{self, DocRights};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// What moving a page to the trash does: the pages that go with it and the ones that stay. One rule for the confirmation
/// ([`trash_preview`]) and for the move itself ([`delete`]).
pub(super) struct TrashPlan {
    pub workspace: Uuid,
    /// The parent of the page: where a page that stays and hung below it goes up to.
    pub parent: Option<Uuid>,
    pub tree: Vec<(Uuid, Option<Uuid>)>,
    /// The page and every page below it that the person may manage, and that does not hang below one they may not.
    pub moving: Vec<Uuid>,
    /// Pages that stay: what the person may not manage and what hangs below it.
    pub kept: HashSet<Uuid>,
    pub rights: HashMap<Uuid, DocRights>,
}

impl TrashPlan {
    /// The pages that stay whose parent moves: they go up to the parent of the page.
    pub(super) fn lifted(&self) -> Vec<Uuid> {
        let moving: HashSet<Uuid> = self.moving.iter().copied().collect();
        self.tree
            .iter()
            .filter(|(id, parent_of)| {
                self.kept.contains(id) && parent_of.is_some_and(|p| moving.contains(&p))
            })
            .map(|(id, _)| *id)
            .collect()
    }
}

/// Works out what moving the page to the trash does. With `lock` it takes the Workspace's tree lock and the rows of the
/// subtree (the move itself); without it only reads (the confirmation).
pub(super) async fn plan_trash(
    tx: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    lock: bool,
) -> Result<TrashPlan, CoreError> {
    let workspace: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let rights = if lock {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
            .bind(workspace)
            .execute(&mut *tx)
            .await?;
        lock_readable(&mut *tx, actor, page_id).await?.1
    } else {
        let rights = rights_of(&mut *tx, actor, page_id).await?;
        if !rights.read {
            return Err(CoreError::NotFound);
        }
        rights
    };
    if !rights.manage {
        return Err(CoreError::forbidden("you cannot delete this page"));
    }
    let parent: Option<Uuid> =
        sqlx::query_scalar("SELECT parent_id FROM penfii.doc_pages WHERE id=$1")
            .bind(page_id)
            .fetch_one(&mut *tx)
            .await?;
    let mut tree: Vec<(Uuid, Option<Uuid>)> = sqlx::query(
        "WITH RECURSIVE sub AS (
           SELECT id, parent_id FROM penfii.doc_pages WHERE id=$1
           UNION ALL
           SELECT p.id, p.parent_id FROM penfii.doc_pages p JOIN sub ON p.parent_id = sub.id
           WHERE p.deleted_at IS NULL
         ) SELECT id, parent_id FROM sub",
    )
    .bind(page_id)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|r| Ok((r.try_get("id")?, r.try_get("parent_id")?)))
    .collect::<Result<_, sqlx::Error>>()?;
    let ids: Vec<Uuid> = tree.iter().map(|(id, _)| *id).collect();
    if lock {
        // Lock the whole subtree so a concurrent materialization or edit sees it settled.
        sqlx::query("SELECT id FROM penfii.doc_pages WHERE id = ANY($1) ORDER BY id FOR UPDATE")
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await?;
    }
    let rights_all = visibility::doc_rights(&mut *tx, actor, &ids).await?;
    // Keep what the person may not manage, together with what hangs below it.
    let mut kept: HashSet<Uuid> = HashSet::new();
    loop {
        let before = kept.len();
        for (id, parent_of) in &tree {
            if *id == page_id {
                continue;
            }
            let manageable = rights_all.get(id).is_some_and(|r| r.manage);
            let under_kept = parent_of.is_some_and(|p| kept.contains(&p));
            if !manageable || under_kept {
                kept.insert(*id);
            }
        }
        if kept.len() == before {
            break;
        }
    }
    tree.sort_by_key(|(id, _)| *id);
    let moving = tree
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| !kept.contains(id))
        .collect();
    Ok(TrashPlan {
        workspace,
        parent,
        tree,
        moving,
        kept,
        rights: rights_all,
    })
}

/// What the confirmation of "move to trash" shows, read without changing anything: how many pages below this one go
/// with it, and how many that the person can read stay and go up one level. Pages the person cannot read are not
/// counted and not named (they go up as well).
pub async fn trash_preview(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = plan_trash(&mut tx, actor, page_id, false).await?;
    tx.rollback().await?;
    let moves_up = plan
        .lifted()
        .iter()
        .filter(|id| plan.rights.get(id).is_some_and(|r| r.read))
        .count();
    Ok(json!({
        "descendants": plan.moving.len().saturating_sub(1),
        "movesUp": moves_up,
    }))
}

/// Moves a page and the pages below it that the person may manage to the trash, in one transaction. The pages are not
/// erased: they keep their text, Versions, comments, files and place, are hidden from the tree, search and links, and
/// can be restored (as one subtree) or erased by a manager. A page below it that the person may not manage (a
/// restricted page they were never given) does not go to the trash and is not revealed: it moves up to the page's parent.
/// Returns every page that went to the trash so rooms can be closed.
pub async fn delete(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Vec<Uuid>, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = plan_trash(&mut tx, actor, page_id, true).await?;
    // Pages kept whose parent goes to the trash move up to the parent of the page.
    for id in plan.lifted() {
        sqlx::query("UPDATE penfii.doc_pages SET parent_id=$2, updated_at=now() WHERE id=$1")
            .bind(id)
            .bind(plan.parent)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET deleted_at=now(), updated_at=now(), trashed_by=$2, trash_batch_id=$3
         WHERE id = ANY($1)",
    )
    .bind(&plan.moving)
    .bind(actor)
    .bind(Uuid::new_v4())
    .execute(&mut *tx)
    .await?;
    drop_stale_doc_pins(&mut tx, &plan.moving).await?;
    for id in &plan.moving {
        events::emit(
            &mut tx,
            emit_doc(plan.workspace, *id, None, "doc.deleted", actor, json!({})),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(plan.moving)
}
