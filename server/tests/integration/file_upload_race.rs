//! The state of an upload and the bytes in the object store, when requests cross: two uploads of one file with
//! different bytes, a delete while the bytes are being written, a retry after a lost answer, and a store that
//! refuses the write. Each case is reached by holding the object writes at a gate and letting them go in an order
//! the test chooses, never by timing.

use std::sync::Arc;

use axum::body::Bytes;
use penfii_core::CoreError;
use penfii_core::files::{self, ObjectStore, UploadBody};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common;

struct Upload {
    pool: PgPool,
    limits: penfii_core::Limits,
    owner: Uuid,
    file_id: Uuid,
    key: String,
}

async fn started(pool: PgPool, size: usize) -> Upload {
    let env = common::Env::new(pool.clone()).await;
    let limits = common::limits();
    let file = files::begin_upload(
        &pool,
        &limits,
        env.owner.id,
        env.ws,
        "note.txt",
        size as i64,
    )
    .await
    .unwrap();
    Upload {
        pool,
        limits,
        owner: env.owner.id,
        file_id: file.id,
        key: file.storage_key,
    }
}

fn body(byte: u8, size: usize) -> UploadBody {
    UploadBody::from_chunks(vec![Bytes::from(vec![byte; size])])
}

async fn finish(
    upload: &Upload,
    store: &ObjectStore,
    byte: u8,
    size: usize,
) -> Result<files::StoredFile, CoreError> {
    files::finish_upload(
        &upload.pool,
        store,
        &upload.limits,
        upload.owner,
        upload.file_id,
        &body(byte, size),
    )
    .await
}

async fn row(upload: &Upload) -> (String, Option<String>, bool) {
    sqlx::query_as(
        "SELECT state, detected_mime, deleted_at IS NOT NULL FROM penfii.files WHERE id = $1",
    )
    .bind(upload.file_id)
    .fetch_one(&upload.pool)
    .await
    .unwrap()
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

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_uploads_of_one_file_with_different_bytes_leave_the_bytes_of_the_one_that_finished(
    pool: PgPool,
) {
    let upload = Arc::new(started(pool, 16).await);
    let (store, gate) = ObjectStore::in_memory_gated();
    // A reaches the write first, B second; the gate lets A through, A finishes the file, and only then is B let
    // through: the order that used to leave B's bytes under A's state.
    let first = tokio::spawn({
        let (upload, store) = (upload.clone(), store.clone());
        async move { finish(&upload, &store, b'a', 16).await }
    });
    gate.wait_for_arrivals(1).await;
    let second = tokio::spawn({
        let (upload, store) = (upload.clone(), store.clone());
        async move { finish(&upload, &store, b'b', 16).await }
    });
    gate.wait_for_arrivals(2).await;
    gate.release(1);
    let first = first.await.unwrap();
    assert!(first.is_ok(), "{first:?}");
    gate.release(1);
    let second = second.await.unwrap();
    assert!(
        is_stale(&second),
        "the other request is told the upload is no longer current: {second:?}"
    );

    let (state, mime, deleted) = row(&upload).await;
    assert!(!deleted && state != "UPLOADING", "{state}");
    assert!(mime.is_some());
    // What the file says it is was decided on the bytes of the first request, so those are the bytes it has.
    assert_eq!(
        store.get(&upload.key).await.unwrap(),
        vec![b'a'; 16],
        "the object is what the finished state was judged on"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_delete_while_the_bytes_are_being_written_leaves_no_file_and_no_object(pool: PgPool) {
    let upload = Arc::new(started(pool, 8).await);
    let (store, gate) = ObjectStore::in_memory_gated();
    let finishing = tokio::spawn({
        let (upload, store) = (upload.clone(), store.clone());
        async move { finish(&upload, &store, b'x', 8).await }
    });
    gate.wait_for_arrivals(1).await;
    files::delete_upload(&upload.pool, Some(&store), upload.owner, upload.file_id)
        .await
        .unwrap();
    gate.release(1);
    let result = finishing.await.unwrap();
    assert!(is_stale(&result), "{result:?}");
    let (state, _, deleted) = row(&upload).await;
    assert!(deleted);
    assert_ne!(state, "AVAILABLE");
    assert!(
        store.get(&upload.key).await.is_err(),
        "the bytes of a deleted upload are not left behind"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retry_after_a_lost_answer_is_told_the_upload_is_done_and_changes_nothing(pool: PgPool) {
    let upload = started(pool, 12).await;
    let store = ObjectStore::in_memory();
    let first = finish(&upload, &store, b'k', 12).await.unwrap();
    // The answer never arrived; the client sends the same bytes again.
    let again = finish(&upload, &store, b'k', 12).await;
    assert!(is_stale(&again), "{again:?}");
    let (state, mime, deleted) = row(&upload).await;
    assert_eq!(
        (state.as_str(), mime, deleted),
        (first.state.as_str(), first.detected_mime.clone(), false)
    );
    assert_eq!(store.get(&upload.key).await.unwrap(), vec![b'k'; 12]);
    // The same answer comes from the early check, which is what the HTTP route asks before it reads the body.
    let early = files::check_upload_ready(&upload.pool, upload.owner, upload.file_id, 12).await;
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
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_store_that_refuses_the_write_leaves_the_upload_open_and_a_retry_finishes_it(
    pool: PgPool,
) {
    let upload = started(pool, 10).await;
    let store = ObjectStore::in_memory();
    store.fail_next_puts(1);
    let refused = finish(&upload, &store, b'z', 10).await;
    assert!(refused.is_err(), "{refused:?}");
    let (state, mime, deleted) = row(&upload).await;
    assert_eq!(
        (state.as_str(), mime, deleted),
        ("UPLOADING", None, false),
        "state and store agree: nothing happened"
    );
    assert!(store.get(&upload.key).await.is_err());

    let finished = finish(&upload, &store, b'z', 10).await.unwrap();
    assert_ne!(finished.state, "UPLOADING");
    assert_eq!(store.get(&upload.key).await.unwrap(), vec![b'z'; 10]);
}
