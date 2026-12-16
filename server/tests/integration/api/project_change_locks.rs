//! Concurrent writers of one Project (PFI-070 #7): the Project change feed is serialized on the Project row, and
//! that lock must not deadlock with the foreign-key locks that the same writers take on that row.

use super::{World, make_ticket, new_project};
use axum::http::StatusCode;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

/// Waits (by polling a condition, not by a time limit) until the comment task has finished or its connection is
/// waiting for a lock in this test's database.
async fn finished_or_waiting(pool: &PgPool, task: &tokio::task::JoinHandle<impl Send>) -> bool {
    loop {
        if task.is_finished() {
            return false;
        }
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            return true;
        }
        tokio::task::yield_now().await;
    }
}

/// Two comments on two tickets of one Project at once. Each writer first inserts rows that refer to the Project
/// (an Activity entry), which takes a key-share lock on the Project row, and then locks that row to number its
/// change. With `FOR UPDATE` that second lock waits for the other writer's key-share lock while the other writer waits
/// for ours, and PostgreSQL aborts one of them (`deadlock_detected`: a 503 for a person, a step deferred to a retry in
/// an automation run). The change lock must therefore never wait for a key-share lock. The order is fixed: another
/// writer holds its key-share lock while the comment runs to its change lock.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_feed_lock_never_waits_for_another_writers_key_share_lock(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Busy").await;
    let (status, ticket) = make_ticket(world, &project, "lock-1", json!({"title": "One"})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
    let project: Uuid = project.parse().unwrap();

    // The other writer has inserted its rows (a key-share lock on the Project) and has not numbered its change yet.
    let mut other = world.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM penfii.projects WHERE id=$1 FOR KEY SHARE")
        .bind(project)
        .execute(&mut *other)
        .await
        .unwrap();
    let comment = tokio::spawn({
        let pool = world.pool.clone();
        let owner = world.owner_id;
        async move {
            penfii_core::work::create_comment(
                &pool,
                owner,
                ticket,
                "Looked at it".into(),
                &[],
                None,
            )
            .await
            .map(|_| ())
        }
    });
    let blocked = finished_or_waiting(&world.pool, &comment).await;
    // Let the other writer go either way, so that a failing run does not hang.
    other.commit().await.unwrap();
    let made = comment.await.unwrap();
    assert!(
        !blocked,
        "the comment waited for another writer's key-share lock on the Project row"
    );
    made.unwrap();
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(comments, 1);
}
