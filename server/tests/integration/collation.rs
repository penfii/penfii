//! PFI-257: a database whose indexes were built with other sorting rules.

use penfii_core::collation::{reindex_changed, require_collation};
use sqlx::{Connection, PgConnection, PgPool};

use crate::common;

/// As after an image with another system library: the recorded version is not the library's.
async fn forget_version(pool: &PgPool) {
    sqlx::query("UPDATE pg_database SET datcollversion = '0.0' WHERE datname = current_database()")
        .execute(pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_changed_collation_stops_the_start_until_the_indexes_are_rebuilt(pool: PgPool) {
    common::setup(&pool).await;
    require_collation(&pool).await.unwrap();
    forget_version(&pool).await;
    let actual: String = sqlx::query_scalar(
        "SELECT pg_database_collation_actual_version(oid) FROM pg_database WHERE datname = current_database()",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        require_collation(&pool).await.unwrap_err(),
        format!("database collation version 0.0 differs from {actual}: run db-setup")
    );

    let options = pool.connect_options().as_ref().clone();
    let database: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&pool)
        .await
        .unwrap();
    // Somebody else is connected (a core-api that was left running): nothing is rebuilt.
    let other = PgConnection::connect_with(&options).await.unwrap();
    let refused = reindex_changed(&options, &[&database]).await.unwrap_err();
    assert!(refused.contains("other session"), "{refused}");
    assert!(require_collation(&pool).await.is_err());
    other.close().await.unwrap();

    pool.close().await;
    let done = reindex_changed(&options, &[&database]).await.unwrap();
    assert_eq!(done.len(), 1);
    assert_eq!((done[0].old.as_str(), &done[0].new), ("0.0", &actual));
    // Repeating it does nothing.
    assert!(
        reindex_changed(&options, &[&database])
            .await
            .unwrap()
            .is_empty()
    );
    let pool = PgPool::connect_with(options).await.unwrap();
    require_collation(&pool).await.unwrap();
    pool.close().await;
}
