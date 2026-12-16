//! Sign-ins that arrive together (PFI-110 follow-up, `fu/login-concurrency`). Product-regression saw
//! `POST /v1/session/login` answer 500 under about 18 concurrent sign-ins of the same seeded account
//! ("no rows returned by a query that expected to return at least one row").
//!
//! Cause: the throttle makes sure a counter row exists (`INSERT ... ON CONFLICT DO NOTHING`) and then
//! locks it with a separate `SELECT ... FOR UPDATE`. A sign-in that succeeded just before clears the
//! account's counters (`DELETE`); when that delete commits between the two statements the row is gone and
//! the second statement finds nothing.
//!
//! The test controls the order, not the timing: a connection of the test holds the counter row's lock, so
//! the database shows the sign-in waiting for it; only then does the test delete the row and commit, which
//! is the exact interleaving of a concurrent successful sign-in. The sign-in must go through (the counter
//! is simply made again), not fail.

use std::time::Duration;

use penfii_core::identity;
use sqlx::PgPool;

use crate::common::{self, OWNER_EMAIL as OWNER, OWNER_PASSWORD};

/// Upper bound on the polls for "the sign-in is waiting for the row"; each poll is one query, so this is a
/// count of steps, not a time to wait for.
const WAIT_STEPS: usize = 4000;

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sign_in_whose_counter_row_is_cleared_while_it_waits_still_succeeds(pool: PgPool) {
    common::setup(&pool).await;
    let limits = common::limits();
    let (_, email_key) = identity::normalize_email(OWNER).unwrap();

    // One wrong password leaves the account's counter rows behind (a right one would clear them).
    let wrong = identity::login(&pool, &limits, OWNER, "not-the-password-at-all").await;
    assert!(matches!(
        wrong,
        Err(penfii_core::CoreError::Unauthenticated)
    ));
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.auth_throttle WHERE scope = 'login' AND key_hash = sha256(convert_to($1, 'UTF8'))",
    )
    .bind(&email_key)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        rows, 1,
        "the wrong attempt leaves the account's counter row"
    );

    // The test's own connection holds the row.
    let mut holder = pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let held: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (SELECT 1 FROM penfii.auth_throttle WHERE scope = 'login' AND key_hash = sha256(convert_to($1, 'UTF8')) FOR UPDATE) held",
    )
    .bind(&email_key)
    .fetch_one(&mut *holder)
    .await
    .unwrap();
    assert_eq!(held, 1);

    // A right sign-in arrives and has to wait for that row.
    let signing_in = {
        let (pool, limits) = (pool.clone(), limits.clone());
        tokio::spawn(async move { identity::login(&pool, &limits, OWNER, OWNER_PASSWORD).await })
    };
    let mut probe = pool.acquire().await.unwrap();
    let mut waiting = false;
    for _ in 0..WAIT_STEPS {
        waiting = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> $1 AND pid <> pg_backend_pid()
                AND wait_event_type = 'Lock' AND query LIKE '%auth_throttle%')",
        )
        .bind(holder_pid)
        .fetch_one(&mut *probe)
        .await
        .unwrap();
        if waiting || signing_in.is_finished() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        waiting,
        "the sign-in must be waiting for the counter row (it finished first: {})",
        signing_in.is_finished()
    );

    // What a sign-in that succeeded a moment ago does: clear the counters. It commits while the other waits.
    sqlx::query("DELETE FROM penfii.auth_throttle WHERE scope = 'login' AND key_hash = sha256(convert_to($1, 'UTF8'))")
        .bind(&email_key)
        .execute(&mut *holder)
        .await
        .unwrap();
    holder.commit().await.unwrap();

    let result = signing_in.await.unwrap();
    assert!(
        result.is_ok(),
        "a right sign-in is let through when its counter row was cleared meanwhile, got {:?}",
        result.err()
    );
}
