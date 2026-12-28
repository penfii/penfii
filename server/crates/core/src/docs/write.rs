//! What follows every write of `doc_pages.content_md`: the derived reference rows, the file attachments that no
//! link names any more, and the events. Page creation and Save both end here.

use super::backrefs;
use crate::error::CoreError;
use crate::events;
use crate::events::NewEvent;
use crate::knowledge::KnowledgeConfig;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use std::collections::BTreeSet;
use uuid::Uuid;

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

pub(super) fn emit_doc(
    workspace_id: Uuid,
    page_id: Uuid,
    version: Option<i64>,
    kind: &'static str,
    actor: Uuid,
    facts: Value,
) -> NewEvent<'static> {
    NewEvent {
        workspace_id,
        target_kind: "DOC",
        target_id: page_id,
        target_version: version,
        kind,
        actor_user_id: Some(actor),
        command_id: Uuid::new_v4(),
        facts,
        // Access to a Doc is decided from PostgreSQL when each consumer acts; the event says nothing
        // about who may see it.
        security_context: json!({}),
    }
}

/// What a Markdown body names, as the derived rows of a page keep it (`doc_page_targets` kinds and `doc_page_files`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Extracted {
    /// `(kind, id)` with the `doc_page_targets` kind names `TICKET`, `DOC`, `DATABASE_RECORD`, `USER`.
    pub targets: BTreeSet<(String, Uuid)>,
    /// Files named by file and image links.
    pub files: BTreeSet<Uuid>,
}

/// The derived rows of a page's Markdown, in the shape `replace_references` stores.
pub(crate) fn extracted_of(derived: &crate::mdderive::Derived) -> Extracted {
    let mut found = Extracted::default();
    for reference in &derived.refs {
        let kind = match reference.kind {
            crate::mdderive::RefKind::Ticket => "TICKET",
            crate::mdderive::RefKind::Doc => "DOC",
            crate::mdderive::RefKind::Record => "DATABASE_RECORD",
        };
        found.targets.insert((kind.to_string(), reference.id));
    }
    for mention in &derived.mentions {
        found.targets.insert(("USER".to_string(), mention.user_id));
    }
    found.files = derived.files.clone();
    found
}

/// Replaces the derived reference rows and the file attachments of a page from freshly extracted
/// content. Returns whether the reference rows differ from before.
pub(crate) async fn replace_references(
    conn: &mut PgConnection,
    page_id: Uuid,
    found: &Extracted,
    attached_by: Option<Uuid>,
) -> Result<bool, CoreError> {
    let before: BTreeSet<(String, Uuid)> =
        sqlx::query("SELECT target_kind,target_id FROM penfii.doc_page_targets WHERE page_id=$1")
            .bind(page_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|r| Ok((r.try_get("target_kind")?, r.try_get("target_id")?)))
            .collect::<Result<_, sqlx::Error>>()?;
    let changed = before != found.targets;
    if changed {
        sqlx::query("DELETE FROM penfii.doc_page_targets WHERE page_id=$1")
            .bind(page_id)
            .execute(&mut *conn)
            .await?;
        for (kind, id) in &found.targets {
            sqlx::query("INSERT INTO penfii.doc_page_targets(page_id,target_kind,target_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(page_id)
                .bind(kind)
                .bind(id)
                .execute(&mut *conn)
                .await?;
        }
    }
    // Links to a Doc inside the app are not reference rows; the backreference index reads the stored text itself.
    backrefs::refresh_source(&mut *conn, "DOC", page_id).await?;
    let files: Vec<Uuid> = found.files.iter().copied().collect();
    for file in &files {
        sqlx::query(
            "INSERT INTO penfii.doc_page_files(page_id,file_id,attached_by) VALUES($1,$2,$3)
             ON CONFLICT (page_id,file_id) DO UPDATE SET unreferenced_since = NULL",
        )
        .bind(page_id)
        .bind(file)
        .bind(attached_by)
        .execute(&mut *conn)
        .await?;
    }
    Ok(changed)
}
