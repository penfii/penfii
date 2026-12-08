//! Interleave uploads at the store's response, after the bytes are written and before the file is published.

use std::sync::Arc;

use axum::body::Bytes;
use penfii_core::CoreError;
use penfii_core::events::{self, Registry};
use penfii_core::files::{self, ObjectStore, StoreError, UploadBody, WriteGate};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::common;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const TEXT: &[u8] = b"ordinary";

struct Upload {
    pool: PgPool,
    limits: penfii_core::Limits,
    owner: Uuid,
    workspace: Uuid,
    file_id: Uuid,
    initial_key: String,
}

async fn started(pool: PgPool) -> Upload {
    let env = common::Env::new(pool.clone()).await;
    let limits = common::limits();
    let file = files::begin_upload(
        &pool,
        &limits,
        env.owner.id,
        env.ws,
        "image.png",
        PNG.len() as i64,
    )
    .await
    .unwrap();
    Upload {
        pool,
        limits,
        owner: env.owner.id,
        workspace: env.ws,
        file_id: file.id,
        initial_key: file.storage_key,
    }
}

async fn finish(
    upload: &Upload,
    store: &ObjectStore,
    bytes: &'static [u8],
) -> Result<files::StoredFile, CoreError> {
    files::finish_upload(
        &upload.pool,
        store,
        &upload.limits,
        upload.owner,
        upload.file_id,
        &UploadBody::from(Bytes::from_static(bytes)),
    )
    .await
}

async fn hold_write(
    upload: &Arc<Upload>,
    store: &ObjectStore,
    gate: &WriteGate,
    arrivals: usize,
    bytes: &'static [u8],
) -> JoinHandle<Result<files::StoredFile, CoreError>> {
    let (upload, store) = (upload.clone(), store.clone());
    let mut request = tokio::spawn(async move { finish(&upload, &store, bytes).await });
    tokio::select! {
        () = gate.wait_for_arrivals(arrivals) => request,
        result = &mut request => panic!("upload finished before the store gate: {result:?}"),
    }
}

async fn row(upload: &Upload) -> (String, Option<String>, bool, String) {
    sqlx::query_as(
        "SELECT state, detected_mime, deleted_at IS NOT NULL, storage_key FROM penfii.files WHERE id = $1",
    )
    .bind(upload.file_id)
    .fetch_one(&upload.pool)
    .await
    .unwrap()
}

async fn assert_pending(upload: &Upload) {
    assert_eq!(
        row(upload).await,
        ("UPLOADING".into(), None, false, upload.initial_key.clone())
    );
    let intake: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.file_processing_tasks WHERE file_id = $1")
            .bind(upload.file_id)
            .fetch_one(&upload.pool)
            .await
            .unwrap();
    assert_eq!(intake, 0);
}

fn is_stale(result: &Result<files::StoredFile, CoreError>) -> bool {
    matches!(
        result,
        Err(CoreError::Conflict {
            code: "stale_upload",
            ..
        })
    )
}

async fn attempts(upload: &Upload) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT event_id FROM penfii.domain_events
         WHERE target_id = $1 AND event_kind = 'storage.upload_cleanup' ORDER BY seq",
    )
    .bind(upload.file_id)
    .fetch_all(&upload.pool)
    .await
    .unwrap()
}

fn attempt_key(upload: &Upload, attempt: Uuid) -> String {
    format!(
        "workspaces/{}/files/{}/uploads/{attempt}",
        upload.workspace, upload.file_id
    )
}

async fn expire(upload: &Upload, attempts: &[Uuid]) {
    sqlx::query("UPDATE penfii.outbox SET available_at = now() WHERE event_id = ANY($1)")
        .bind(attempts)
        .execute(&upload.pool)
        .await
        .unwrap();
}

fn storage_registry(store: &ObjectStore) -> Registry {
    Registry {
        external: vec![files::storage_consumer(store.clone())],
        backoff_base_secs: 0,
        max_backoff_secs: 0,
        ..Registry::default()
    }
}

async fn assert_missing(store: &ObjectStore, key: &str) {
    assert!(
        matches!(store.get(key).await, Err(StoreError::Missing(_))),
        "{key}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_uploads_of_one_file_with_different_bytes_leave_the_bytes_of_the_one_that_finished(
    pool: PgPool,
) {
    let upload = Arc::new(started(pool).await);
    let (store, gate) = ObjectStore::in_memory_gated();
    let first = hold_write(&upload, &store, &gate, 1, PNG).await;
    // The other request would be rejected as a PNG. Its PUT completes before the winner publishes.
    let second = hold_write(&upload, &store, &gate, 2, TEXT).await;
    let attempts = attempts(&upload).await;
    let [winner, loser] = attempts[..] else {
        panic!("expected two attempts");
    };
    let loser_key = attempt_key(&upload, loser);
    assert_eq!(store.get(&loser_key).await.unwrap(), TEXT);
    gate.release(1);
    let first = first.await.unwrap().unwrap();
    assert_eq!(first.storage_key, attempt_key(&upload, winner));

    gate.release(1);
    let second = second.await.unwrap();
    assert!(is_stale(&second), "{second:?}");
    assert_eq!(
        row(&upload).await,
        (
            "AVAILABLE".into(),
            Some("image/png".into()),
            false,
            first.storage_key.clone()
        )
    );
    let intake: String = sqlx::query_scalar(
        "SELECT storage_key FROM penfii.file_processing_tasks WHERE file_id = $1 AND state = 'DONE'",
    )
    .bind(upload.file_id)
    .fetch_one(&upload.pool)
    .await
    .unwrap();
    assert_eq!(intake, first.storage_key);
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &loser_key).await;
    assert_missing(&store, &upload.initial_key).await;
    assert_eq!(store.get(&first.storage_key).await.unwrap(), PNG);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_slow_write_holds_no_connection_or_row_lock_and_delete_can_win(pool: PgPool) {
    let mut upload = started(pool).await;
    upload.pool = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .connect_with((*upload.pool.connect_options()).clone())
        .await
        .unwrap();
    let upload = Arc::new(upload);
    let (store, gate) = ObjectStore::in_memory_gated();
    let finishing = hold_write(&upload, &store, &gate, 1, PNG).await;
    // The only connection is available and the same file can be locked without waiting while PUT
    // still owes the uploader its answer.
    let mut tx = upload
        .pool
        .begin()
        .await
        .expect("the only connection is free");
    sqlx::query("SELECT id FROM penfii.files WHERE id = $1 FOR UPDATE NOWAIT")
        .bind(upload.file_id)
        .fetch_one(&mut *tx)
        .await
        .expect("the file row is unlocked");
    tx.commit().await.unwrap();

    files::delete_upload(&upload.pool, Some(&store), upload.owner, upload.file_id)
        .await
        .unwrap();
    let attempts = attempts(&upload).await;
    let key = attempt_key(&upload, attempts[0]);
    assert_eq!(store.get(&key).await.unwrap(), PNG);
    gate.release(1);
    let result = finishing.await.unwrap();
    assert!(is_stale(&result), "{result:?}");
    assert_eq!(
        row(&upload).await,
        ("UPLOADING".into(), None, true, upload.initial_key.clone())
    );
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &key).await;
    assert_missing(&store, &upload.initial_key).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retry_after_a_lost_answer_is_told_the_upload_is_done_and_keeps_the_winners_object(
    pool: PgPool,
) {
    let upload = started(pool).await;
    let store = ObjectStore::in_memory();
    let first = finish(&upload, &store, PNG).await.unwrap();
    // The commit succeeded and the answer never arrived.
    let again = finish(&upload, &store, TEXT).await;
    assert!(is_stale(&again), "{again:?}");
    let early =
        files::check_upload_ready(&upload.pool, upload.owner, upload.file_id, PNG.len() as i64)
            .await;
    assert!(
        matches!(
            early,
            Err(CoreError::Conflict {
                code: "stale_upload",
                ..
            })
        ),
        "{early:?}"
    );

    let attempts = attempts(&upload).await;
    assert_eq!(attempts.len(), 1);
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_eq!(store.get(&first.storage_key).await.unwrap(), PNG);
    assert_eq!(
        row(&upload).await,
        (first.state, first.detected_mime, false, first.storage_key)
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_store_that_refuses_the_write_leaves_the_upload_open_and_a_retry_finishes_it(
    pool: PgPool,
) {
    let upload = started(pool).await;
    let store = ObjectStore::in_memory();
    store.fail_next_puts(1);
    let refused = finish(&upload, &store, PNG).await;
    assert!(
        matches!(refused, Err(CoreError::Internal(_))),
        "{refused:?}"
    );
    assert_pending(&upload).await;
    let attempts = attempts(&upload).await;
    assert_eq!(attempts.len(), 1);
    assert_missing(&store, &attempt_key(&upload, attempts[0])).await;
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();

    let finished = finish(&upload, &store, PNG).await.unwrap();
    assert_eq!(finished.state, "AVAILABLE");
    assert_eq!(store.get(&finished.storage_key).await.unwrap(), PNG);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn cancellation_after_the_store_writes_leaves_a_cleanup_that_retries(pool: PgPool) {
    let upload = Arc::new(started(pool).await);
    let (store, gate) = ObjectStore::in_memory_gated();
    let finishing = hold_write(&upload, &store, &gate, 1, PNG).await;
    let attempts = attempts(&upload).await;
    let attempt = attempts[0];
    let key = attempt_key(&upload, attempt);
    let registry = storage_registry(&store);
    events::run_until_idle(&upload.pool, &registry)
        .await
        .unwrap();
    assert_eq!(
        store.get(&key).await.unwrap(),
        PNG,
        "cleanup waits for the write"
    );
    finishing.abort();
    assert!(finishing.await.unwrap_err().is_cancelled());
    assert_pending(&upload).await;

    // A new attempt can finish while the cancelled attempt still has bytes in the store.
    let retry = hold_write(&upload, &store, &gate, 2, PNG).await;
    gate.release(1);
    let winner = retry.await.unwrap().unwrap();
    let attempts = self::attempts(&upload).await;
    expire(&upload, &attempts).await;
    events::fan_out(&upload.pool, &registry, 100).await.unwrap();
    store.fail_next_deletes(1);
    let consumer = &registry.external[0];
    events::run_external_consumer(&upload.pool, &registry, consumer)
        .await
        .unwrap();
    assert_eq!(store.get(&key).await.unwrap(), PNG, "first delete failed");
    let receipt = || async {
        sqlx::query_as::<_, (String, i32)>(
            "SELECT state, attempts FROM penfii.consumer_receipts WHERE event_id = $1 AND consumer = 'storage'",
        )
        .bind(attempt)
        .fetch_one(&upload.pool)
        .await
        .unwrap()
    };
    assert_eq!(receipt().await, ("PENDING".into(), 1));
    events::run_external_consumer(&upload.pool, &registry, consumer)
        .await
        .unwrap();
    assert_eq!(receipt().await, ("DONE".into(), 2));
    assert_missing(&store, &key).await;
    assert_eq!(store.get(&winner.storage_key).await.unwrap(), PNG);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn cleanup_can_win_before_the_write_response_and_fences_publication(pool: PgPool) {
    let upload = Arc::new(started(pool).await);
    let (store, gate) = ObjectStore::in_memory_gated();
    let finishing = hold_write(&upload, &store, &gate, 1, PNG).await;
    let attempts = attempts(&upload).await;
    // The event is recorded before the cleanup clock starts. Even this small PUT gets
    // 120 seconds plus one second for its bytes, followed by the 15-minute grace period.
    let has_grace: bool = sqlx::query_scalar(
        "SELECT o.available_at >= e.occurred_at + interval '1021 seconds'
         FROM penfii.outbox o JOIN penfii.domain_events e USING (event_id)
         WHERE o.event_id = $1",
    )
    .bind(attempts[0])
    .fetch_one(&upload.pool)
    .await
    .unwrap();
    assert!(
        has_grace,
        "cleanup is due only after the PUT budget and grace"
    );

    // Advance cleanup eligibility in PostgreSQL while the store still owes its response.
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &attempt_key(&upload, attempts[0])).await;
    gate.release(1);
    let result = finishing.await.unwrap();
    assert!(is_stale(&result), "{result:?}");
    assert_pending(&upload).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_commit_failure_leaves_the_bytes_eligible_for_cleanup_and_the_upload_open(pool: PgPool) {
    let upload = started(pool).await;
    let store = ObjectStore::in_memory();
    sqlx::raw_sql(
        "CREATE FUNCTION penfii.refuse_upload_commit() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'test refuses the file commit'; END
         $$;
         CREATE CONSTRAINT TRIGGER refuse_upload_commit
         AFTER UPDATE ON penfii.files DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
         WHEN (NEW.state = 'AVAILABLE') EXECUTE FUNCTION penfii.refuse_upload_commit()",
    )
    .execute(&upload.pool)
    .await
    .unwrap();
    let result = finish(&upload, &store, PNG).await;
    assert!(
        matches!(result, Err(CoreError::Internal(ref detail)) if detail.contains("test refuses the file commit")),
        "{result:?}"
    );
    assert_pending(&upload).await;
    let attempts = attempts(&upload).await;
    let key = attempt_key(&upload, attempts[0]);
    assert_eq!(store.get(&key).await.unwrap(), PNG);
    expire(&upload, &attempts).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &key).await;

    sqlx::query("DROP TRIGGER refuse_upload_commit ON penfii.files")
        .execute(&upload.pool)
        .await
        .unwrap();
    let finished = finish(&upload, &store, PNG).await.unwrap();
    assert_eq!(store.get(&finished.storage_key).await.unwrap(), PNG);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_legacy_file_keeps_its_key_for_download_and_retirement(pool: PgPool) {
    let upload = started(pool).await;
    let store = ObjectStore::in_memory();
    let key = legacy_object(&upload, &store).await;
    sqlx::query(
        "UPDATE penfii.files SET state = 'AVAILABLE', detected_mime = 'image/png' WHERE id = $1",
    )
    .bind(upload.file_id)
    .execute(&upload.pool)
    .await
    .unwrap();
    let source = files::locate_owned(&upload.pool, upload.owner, upload.file_id)
        .await
        .unwrap();
    assert_eq!(source.storage_key, key);
    assert_eq!(store.get(&source.storage_key).await.unwrap(), PNG);
    files::delete_upload(&upload.pool, Some(&store), upload.owner, upload.file_id)
        .await
        .unwrap();
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &key).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn completing_a_legacy_pending_upload_cleans_up_its_previous_copy(pool: PgPool) {
    let upload = started(pool).await;
    let store = ObjectStore::in_memory();
    let old_key = legacy_object(&upload, &store).await;
    let finished = finish(&upload, &store, PNG).await.unwrap();
    expire(&upload, &attempts(&upload).await).await;
    events::run_until_idle(&upload.pool, &storage_registry(&store))
        .await
        .unwrap();
    assert_missing(&store, &old_key).await;
    assert_eq!(store.get(&finished.storage_key).await.unwrap(), PNG);
}

async fn legacy_object(upload: &Upload, store: &ObjectStore) -> String {
    let key = format!(
        "workspaces/{}/files/{}/g1",
        upload.workspace, upload.file_id
    );
    sqlx::query("UPDATE penfii.files SET storage_key = $2 WHERE id = $1")
        .bind(upload.file_id)
        .bind(&key)
        .execute(&upload.pool)
        .await
        .unwrap();
    store.put(&key, Bytes::from_static(PNG)).await.unwrap();
    key
}
