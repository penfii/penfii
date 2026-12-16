//! What follows every write of `doc_pages.content_md`: the derived reference rows, the file attachments that no
//! link names any more, and the events. Page creation and Save both end here.

use serde_json::{Value, json};
use uuid::Uuid;

use super::{Extracted, emit_doc, replace_references};
use crate::error::CoreError;
use crate::events;
use crate::knowledge::KnowledgeConfig;

/// The derived reference rows, the file attachments no link names any more (after a grace period), and the events.
#[allow(clippy::too_many_arguments)]
pub(super) async fn finish_write(
    tx: &mut sqlx::PgConnection,
    config: &KnowledgeConfig,
    page_id: Uuid,
    workspace: Uuid,
    revision: i64,
    found: &Extracted,
    actor: Option<Uuid>,
    facts: Value,
) -> Result<(), CoreError> {
    let targets_changed = replace_references(tx, page_id, found, None).await?;
    // Files no node refers to any more are detached after a grace period (T43); a node that
    // appears again within the period keeps the file.
    let referenced: Vec<Uuid> = found.files.iter().copied().collect();
    sqlx::query(
        "UPDATE penfii.doc_page_files SET unreferenced_since = now()
         WHERE page_id=$1 AND unreferenced_since IS NULL AND NOT (file_id = ANY($2))
           AND attached_at < now() - make_interval(secs => $3)",
    )
    .bind(page_id)
    .bind(&referenced)
    .bind(config.doc_file_orphan_grace_seconds as f64)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM penfii.doc_page_files
         WHERE page_id=$1 AND unreferenced_since IS NOT NULL
           AND unreferenced_since < now() - make_interval(secs => $2)
           AND file_id NOT IN (SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1)",
    )
    .bind(page_id)
    .bind(config.doc_file_orphan_grace_seconds as f64)
    .execute(&mut *tx)
    .await?;
    let mut event = emit_doc(
        workspace,
        page_id,
        Some(revision),
        "doc.updated",
        actor.unwrap_or_else(Uuid::nil),
        facts,
    );
    if actor.is_none() {
        event.actor_user_id = None;
    }
    events::emit(&mut *tx, event).await?;
    if targets_changed {
        let mut event = emit_doc(
            workspace,
            page_id,
            Some(revision),
            "doc.targets_changed",
            Uuid::nil(),
            json!({}),
        );
        event.actor_user_id = actor;
        events::emit(&mut *tx, event).await?;
    }
    Ok(())
}
