//! PFI-311: the advisory locks are taken in one module and, in these builds, in one order.

use std::path::Path;

use penfii_core::CoreError;
use penfii_core::locks;
use sqlx::PgPool;
use uuid::Uuid;

use super::World;

fn refused(result: Result<(), CoreError>) -> bool {
    matches!(result, Err(CoreError::Internal(message)) if message.starts_with("lock order:"))
}

/// A command that takes its locks the wrong way round, against the database the server uses.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_lock_taken_against_the_order_fails(pool: PgPool) {
    // The database as the server has it: the locks call its functions.
    let pool = World::new(pool).await.pool;
    let (workspace, project) = (Uuid::new_v4(), Uuid::new_v4());

    let mut tx = pool.begin().await.unwrap();
    locks::project_shared(&mut tx, project).await.unwrap();
    assert!(refused(locks::gate_shared(&mut tx, workspace).await));
    assert!(refused(locks::permission_change(&mut tx, workspace).await));
    tx.rollback().await.unwrap();

    // The right order; a lock held already is free; what a rolled back savepoint took is not held.
    let mut tx = pool.begin().await.unwrap();
    let mut inner = sqlx::Connection::begin(&mut *tx).await.unwrap();
    locks::project_shared(&mut inner, project).await.unwrap();
    inner.rollback().await.unwrap();
    locks::gate_shared(&mut tx, workspace).await.unwrap();
    locks::permission_change(&mut tx, workspace).await.unwrap();
    locks::channel_name(&mut tx, workspace, None).await.unwrap();
    locks::project_shared(&mut tx, project).await.unwrap();
    locks::gate_shared(&mut tx, workspace).await.unwrap();
    tx.commit().await.unwrap();

    // Nothing is remembered past the transaction.
    let mut conn = pool.acquire().await.unwrap();
    let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
    locks::gate_shared(&mut tx, workspace).await.unwrap();
    tx.commit().await.unwrap();

    // The gate comes before the other locks too: a step holds it while it takes them.
    let mut tx = pool.begin().await.unwrap();
    locks::doc_tree(&mut tx, workspace).await.unwrap();
    assert!(refused(locks::gate_shared(&mut tx, workspace).await));
    assert!(refused(locks::try_gate(&mut tx, workspace).await.map(drop)));
}

#[test]
fn advisory_locks_are_taken_in_one_place() {
    fn elsewhere(dir: &Path, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                elsewhere(&path, found);
            } else if path.extension().is_some_and(|ext| ext == "rs")
                && !path.ends_with("src/locks.rs")
                && std::fs::read_to_string(&path)
                    .unwrap()
                    .lines()
                    .filter(|line| !line.trim_start().starts_with("//"))
                    .any(|line| line.contains("advisory_"))
            {
                found.push(path.display().to_string());
            }
        }
    }
    let server = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut found = Vec::new();
    for dir in ["crates", "apps"] {
        for part in std::fs::read_dir(server.join(dir)).unwrap() {
            let src = part.unwrap().path().join("src");
            if src.is_dir() {
                elsewhere(&src, &mut found);
            }
        }
    }
    assert_eq!(
        found,
        Vec::<String>::new(),
        "take it through penfii_core::locks"
    );
}
