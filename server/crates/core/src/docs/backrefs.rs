//! Which Docs and Tickets point at a Doc (PFI-095). The rows of `penfii.doc_backrefs` are derived: after anything a
//! source says changes, [`refresh_source`] rebuilds that source's rows from its stored text, using `mdderive::backref_targets` over its Markdown. Deleting or restoring a Doc or Ticket and changing who may read
//! it write nothing: sources that are gone are filtered, and the reader's access is checked on every request.

use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::error::CoreError;

/// Rebuilds the rows of one Doc (`kind` = `DOC`) or Ticket (`TICKET`): the targets of its body or description and of its
/// comments that are not deleted. The source itself and Docs of another Workspace are never targets.
pub(crate) async fn refresh_source(
    conn: &mut PgConnection,
    kind: &str,
    source_id: Uuid,
) -> Result<(), CoreError> {
    sqlx::query("DELETE FROM penfii.doc_backrefs WHERE source_kind=$1 AND source_id=$2")
        .bind(kind)
        .bind(source_id)
        .execute(&mut *conn)
        .await?;
    // The targets come from the Markdown of the source: one definition (`mdderive::backref_targets`), also used by the
    // data migration, instead of an SQL function over JSON.
    let rows: Vec<(Uuid, String)> = if kind == "DOC" {
        sqlx::query_as(
            "SELECT p.workspace_id, p.content_md FROM penfii.doc_pages p WHERE p.id=$1
             UNION ALL SELECT p.workspace_id, c.body_md FROM penfii.doc_comments c JOIN penfii.doc_pages p ON p.id=c.page_id
                       WHERE p.id=$1 AND c.deleted_at IS NULL",
        )
    } else {
        sqlx::query_as(
            "SELECT k.workspace_id, k.description_md FROM penfii.tickets k WHERE k.id=$1 AND k.purged_at IS NULL
             UNION ALL SELECT k.workspace_id, c.body_md FROM penfii.ticket_comments c JOIN penfii.tickets k ON k.id=c.ticket_id
                       WHERE k.id=$1 AND k.purged_at IS NULL AND c.deleted_at IS NULL",
        )
    }
    .bind(source_id)
    .fetch_all(&mut *conn)
    .await?;
    let Some(workspace) = rows.first().map(|(workspace, _)| *workspace) else {
        return Ok(());
    };
    let mut targets = std::collections::BTreeSet::new();
    for (_, text) in &rows {
        targets.extend(crate::mdderive::backref_targets(text));
    }
    targets.remove(&source_id);
    if targets.is_empty() {
        return Ok(());
    }
    let targets: Vec<Uuid> = targets.into_iter().collect();
    sqlx::query(
        "INSERT INTO penfii.doc_backrefs(target_doc_id,source_kind,source_id)
         SELECT d.id,$2,$1 FROM penfii.doc_pages d WHERE d.id = ANY($3) AND d.workspace_id=$4",
    )
    .bind(source_id)
    .bind(kind)
    .bind(&targets)
    .bind(workspace)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Rebuilds the rows of every Doc and every Ticket that is not purged from their Markdown (the upgrade step after the
/// conversion, and a repair). Sources that are deleted or trashed keep their rows: they are filtered when read.
/// Returns how many sources were read.
pub async fn rebuild_all(pool: &PgPool) -> Result<u64, CoreError> {
    let mut total = 0;
    for (kind, ids) in [
        ("DOC", "SELECT id FROM penfii.doc_pages ORDER BY id"),
        (
            "TICKET",
            "SELECT id FROM penfii.tickets WHERE purged_at IS NULL ORDER BY id",
        ),
    ] {
        let ids: Vec<Uuid> = sqlx::query_scalar(ids).fetch_all(pool).await?;
        for chunk in ids.chunks(200) {
            let mut tx = pool.begin().await?;
            for id in chunk {
                refresh_source(&mut tx, kind, *id).await?;
            }
            tx.commit().await?;
            total += chunk.len() as u64;
        }
    }
    Ok(total)
}
