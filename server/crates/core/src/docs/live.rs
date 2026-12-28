//! Telling the open pages of a Doc that it changed.
//!
//! Every way a page changes (the editor's Save, an MCP or API write, the
//! title, the width, who may read it, a Version, the deletion) already records an event. This consumer turns the
//! ones a reader of the page can see into a [`ChangeNotice::Doc`], so one rule covers every writer. The notice
//! carries no content and no names: the socket of an open page checks, for each person, that they may still read the
//! page and tells their client to read it again; what is read is decided by the same API as any other read.
//!
//! A change of the participants also changes what the people added or removed may read anywhere else (the title of a
//! reference to the page in a Ticket, a message or another page). Each of them gets a [`ChangeNotice::Space`] on their
//! own socket, so their client asks for the titles it shows again (`CONTRACT.md` 4.6); it carries no page id. A change of
//! the visibility (or its scope) may change it for anyone in the Workspace, so every active member is told the same way.

use sqlx::PgPool;
use tokio::sync::broadcast;

use crate::events::{EventRow, ExternalConsumer, HandlerFuture};
use crate::platform::ChangeNotice;

/// The event kinds that change what an open page shows, its comments included (the client reads the page and its
/// comments again). References and moves are not among them: the tree is not part of the page (see [`tree_changed`]).
const KINDS: &[&str] = &[
    "doc.updated",
    "doc.layout_changed",
    "doc.visibility_changed",
    "doc.participants_changed",
    "doc.version_created",
    "doc.deleted",
    "doc.restored",
    "doc.purged",
    "doc.comment_created",
    "doc.comment_edited",
    "doc.comment_deleted",
];

pub struct DocLiveConsumer {
    changes: broadcast::Sender<ChangeNotice>,
}

impl DocLiveConsumer {
    pub fn new(changes: broadcast::Sender<ChangeNotice>) -> Self {
        Self { changes }
    }
}

impl ExternalConsumer for DocLiveConsumer {
    fn name(&self) -> &'static str {
        "doc_live"
    }

    fn accepts(&self, event_kind: &str) -> bool {
        KINDS.contains(&event_kind) || matches!(event_kind, "doc.created" | "doc.moved")
    }

    /// Publishing twice is harmless (a client that is told twice reads once more), so a redelivered event needs no memory.
    fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(async move {
            // Every `doc.*` event targets its page. Nobody listening is not an error.
            if KINDS.contains(&event.kind.as_str()) {
                let _ = self.changes.send(ChangeNotice::Doc {
                    page_id: event.target_id,
                });
            }
            if tree_changed(event) {
                // A move takes the pages below with it, and somebody may read one of those without reading the page
                // that was moved. The other changes record an event for each page they touch.
                let page_ids: Vec<uuid::Uuid> = if event.kind == "doc.moved" {
                    sqlx::query_scalar(
                        "WITH RECURSIVE down(id) AS (
                             SELECT $1::uuid
                             UNION ALL
                             SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id
                             WHERE p.deleted_at IS NULL
                         ) SELECT id FROM down",
                    )
                    .bind(event.target_id)
                    .fetch_all(pool)
                    .await?
                } else {
                    vec![event.target_id]
                };
                let _ = self.changes.send(ChangeNotice::DocTree {
                    workspace_id: event.workspace_id,
                    page_ids: page_ids.into(),
                });
            }
            if event.kind == "doc.participants_changed" {
                for user_id in people(&event.facts, &["added", "removed"]) {
                    let _ = self.changes.send(ChangeNotice::Space { user_id });
                }
            }
            // Who may read the page changed for anyone in the Workspace: each active member is told once. The event is
            // only recorded when the visibility or its scope really changed.
            if event.kind == "doc.visibility_changed" {
                let members: Vec<uuid::Uuid> = sqlx::query_scalar(
                    "SELECT user_id FROM penfii.workspace_members WHERE workspace_id = $1 AND state = 'ACTIVE' ORDER BY user_id",
                )
                .bind(event.workspace_id)
                .fetch_all(pool)
                .await?;
                for user_id in members {
                    let _ = self.changes.send(ChangeNotice::Space { user_id });
                }
            }
            Ok(())
        })
    }
}

/// Whether the event changes what the Doc tree shows. A save of the body alone does not.
fn tree_changed(event: &EventRow) -> bool {
    match event.kind.as_str() {
        "doc.created" | "doc.moved" | "doc.deleted" | "doc.restored" => true,
        "doc.updated" => {
            matches!(event.facts["source"].as_str(), Some("title" | "project"))
                || event.facts["titleChanged"] == true
        }
        _ => false,
    }
}

/// The distinct person ids listed under `keys` in an event's facts.
fn people(facts: &serde_json::Value, keys: &[&str]) -> Vec<uuid::Uuid> {
    let mut out: Vec<uuid::Uuid> = keys
        .iter()
        .filter_map(|key| facts.get(*key).and_then(serde_json::Value::as_array))
        .flatten()
        .filter_map(|id| id.as_str().and_then(|id| uuid::Uuid::parse_str(id).ok()))
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::people;
    use serde_json::json;

    #[test]
    fn the_people_added_and_removed_are_listed_once() {
        let a = uuid::Uuid::from_u128(1);
        let b = uuid::Uuid::from_u128(2);
        let facts = json!({"added": [b, a], "removed": [a, "not an id"], "other": [uuid::Uuid::from_u128(3)]});
        assert_eq!(people(&facts, &["added", "removed"]), vec![a, b]);
        assert!(people(&json!({}), &["added"]).is_empty());
    }
}
