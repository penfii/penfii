//! Deletes retired files and unreferenced upload attempts.
//!
//! The bucket is assumed not to use S3 Versioning. A delete removes the current object; a
//! versioned bucket can keep older versions, and this consumer does not address those.
//! Delivery is at least once: deleting an object that is already gone succeeds.

use std::sync::Arc;
use std::time::Duration;

use sqlx::{PgConnection, PgPool};
use tokio::time::Instant;
use uuid::Uuid;

use super::{ObjectStore, StoredFile};
use crate::error::CoreError;
use crate::events::{self, EventRow, ExternalConsumer, HandlerFuture};

const UPLOAD_CLEANUP: &str = "storage.upload_cleanup";
const WRITE_OVERHEAD: Duration = Duration::from_secs(120);
const WRITE_BYTES_PER_SECOND: u64 = 64 * 1024;
const CLEANUP_GRACE: Duration = Duration::from_secs(15 * 60);

fn upload_write_budget(bytes: u64) -> Duration {
    WRITE_OVERHEAD + Duration::from_secs(bytes.div_ceil(WRITE_BYTES_PER_SECOND))
}

pub(super) fn upload_key(workspace: Uuid, file: Uuid, attempt: Uuid) -> String {
    format!("workspaces/{workspace}/files/{file}/uploads/{attempt}")
}

pub(super) fn legacy_key(workspace: Uuid, file: Uuid, generation: i64) -> String {
    format!("workspaces/{workspace}/files/{file}/g{generation}")
}

/// Reserve the write and its cleanup together. Start the write clock before scheduling cleanup,
/// which becomes due after the entire write budget and a grace period for a lost response.
pub(super) async fn schedule_upload_cleanup(
    conn: &mut PgConnection,
    file: &StoredFile,
) -> Result<(Uuid, Instant), CoreError> {
    let budget = upload_write_budget(file.byte_size as u64);
    let deadline = Instant::now() + budget;
    // A previous release could have copied bytes to its canonical key and then failed to commit.
    // If this pending file moves to a new key, its old object needs the same cleanup.
    let legacy = file.storage_key == legacy_key(file.workspace_id, file.id, file.generation);
    let attempt = events::emit(
        conn,
        events::NewEvent {
            workspace_id: file.workspace_id,
            target_kind: "FILE",
            target_id: file.id,
            target_version: legacy.then_some(file.generation),
            kind: UPLOAD_CLEANUP,
            actor_user_id: None,
            command_id: Uuid::new_v4(),
            facts: serde_json::json!({}),
            security_context: serde_json::json!({}),
        },
    )
    .await?;
    sqlx::query(
        "UPDATE penfii.outbox SET available_at = clock_timestamp() + make_interval(secs => $2)
         WHERE event_id = $1",
    )
    .bind(attempt)
    .bind((budget + CLEANUP_GRACE).as_secs_f64())
    .execute(conn)
    .await?;
    Ok((attempt, deadline))
}

/// Lock the same row that fan-out locks. Publication holds it through commit, so either the
/// consumer will see the committed key, or fan-out wins and the attempt can no longer publish.
pub(super) async fn can_publish(conn: &mut PgConnection, attempt: Uuid) -> Result<bool, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT dispatched_at IS NULL AND available_at > clock_timestamp()
         FROM penfii.outbox WHERE event_id = $1 FOR UPDATE",
    )
    .bind(attempt)
    .fetch_optional(conn)
    .await?
    .unwrap_or(false))
}

pub struct StorageConsumer {
    store: ObjectStore,
}

pub fn consumer(store: ObjectStore) -> Arc<dyn ExternalConsumer> {
    Arc::new(StorageConsumer { store })
}

async fn delete_unreferenced(
    pool: &PgPool,
    store: &ObjectStore,
    key: &str,
) -> Result<(), CoreError> {
    // A committed file owns its bytes, even if the uploader never got the commit response.
    // Retired files also keep their key for storage.file_delete to handle.
    let published: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.files WHERE storage_key = $1)")
            .bind(key)
            .fetch_one(pool)
            .await?;
    if !published {
        store.delete(key).await.map_err(CoreError::Internal)?;
    }
    Ok(())
}

impl ExternalConsumer for StorageConsumer {
    fn name(&self) -> &'static str {
        "storage"
    }

    fn accepts(&self, kind: &str) -> bool {
        matches!(kind, "storage.file_delete" | UPLOAD_CLEANUP)
    }

    fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        let store = self.store.clone();
        Box::pin(async move {
            if event.kind == UPLOAD_CLEANUP {
                let key = upload_key(event.workspace_id, event.target_id, event.event_id);
                delete_unreferenced(pool, &store, &key).await?;
                if let Some(generation) = event.target_version {
                    let key = legacy_key(event.workspace_id, event.target_id, generation);
                    delete_unreferenced(pool, &store, &key).await?;
                }
                return Ok(());
            }
            let row: Option<(bool, String)> = sqlx::query_as(
                "SELECT deleted_at IS NOT NULL, storage_key FROM penfii.files WHERE id = $1",
            )
            .bind(event.target_id)
            .fetch_optional(pool)
            .await?;
            // A missing row, or a file that is not deleted, is nothing to do. The event must not
            // remove an object that a live file still names.
            let Some((deleted, key)) = row else {
                return Ok(());
            };
            if !deleted {
                return Ok(());
            }
            store.delete(&key).await.map_err(CoreError::Internal)?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_larger_write_can_continue_past_the_small_write_deadline() {
        let (store, gate) = ObjectStore::in_memory_gated();
        let start = Instant::now();
        let small = store.put_upload("small", "x".into(), start + upload_write_budget(1));
        // Simulate the time budget of a 100 MiB upload without allocating the whole body.
        let large = store.put_upload(
            "large",
            "x".into(),
            start + upload_write_budget(100 * 1024 * 1024),
        );
        tokio::pin!(small, large);
        tokio::select! {
            () = gate.wait_for_arrivals(2) => {},
            result = &mut small => panic!("small write returned before the gate: {result:?}"),
            result = &mut large => panic!("large write returned before the gate: {result:?}"),
        }

        tokio::time::advance(Duration::from_secs(122)).await;
        assert!(
            small
                .await
                .unwrap_err()
                .to_string()
                .ends_with("object write deadline elapsed")
        );
        assert!(futures_util::poll!(&mut large).is_pending());
        gate.release(1);
        large.await.unwrap();
    }
}
