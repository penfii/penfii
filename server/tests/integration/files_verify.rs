//! `penfii_core::files::verify` (PFI-233): every class of disagreement between PostgreSQL and the object store, and
//! what an upload or a deletion that runs at the same time does not count as.

use std::time::Duration;

use penfii_core::files::ObjectStore;
use penfii_core::files::verify::{Class, record, verify, verify_with};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

use crate::common;

struct World {
    pool: PgPool,
    objects: ObjectStore,
    workspace: Uuid,
    owner: Uuid,
}

async fn world(pool: PgPool) -> World {
    let boot = common::setup(&pool).await;
    World {
        pool,
        objects: ObjectStore::in_memory(),
        workspace: boot.workspace_id,
        owner: boot.user_id,
    }
}

impl World {
    fn upload_key(&self, file: Uuid) -> String {
        format!(
            "workspaces/{}/files/{file}/uploads/{}",
            self.workspace,
            Uuid::new_v4()
        )
    }

    /// A row of `size` bytes, without its object.
    async fn file(&self, state: &str, size: i64) -> (Uuid, String) {
        let id = Uuid::new_v4();
        let key = self.upload_key(id);
        sqlx::query(
            "INSERT INTO penfii.files (id, workspace_id, storage_key, filename, byte_size, state, created_by)
             VALUES ($1, $2, $3, 'secret-name.txt', $4, $5, $6)",
        )
        .bind(id)
        .bind(self.workspace)
        .bind(&key)
        .bind(size)
        .bind(state)
        .bind(self.owner)
        .execute(&self.pool)
        .await
        .unwrap();
        (id, key)
    }

    async fn put(&self, key: &str, bytes: usize) {
        self.objects.put(key, vec![b'x'; bytes]).await.unwrap();
    }

    async fn delete_row(&self, file: Uuid) {
        sqlx::query("UPDATE penfii.files SET deleted_at = now() WHERE id = $1")
            .bind(file)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    /// The `storage.file_delete` of a deleted row, not yet handed out, or given up on.
    async fn deletion(&self, file: Uuid, dead: bool) {
        let event = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
             VALUES ($1, $2, 'FILE', $3, 'storage.file_delete', 'SYSTEM', $1)",
        )
        .bind(event)
        .bind(self.workspace)
        .bind(file)
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO penfii.outbox (event_id, dispatched_at) VALUES ($1, CASE WHEN $2 THEN now() END)",
        )
        .bind(event)
        .bind(dead)
        .execute(&self.pool)
        .await
        .unwrap();
        if dead {
            sqlx::query(
                "INSERT INTO penfii.consumer_receipts (event_id, consumer, state, seq) VALUES ($1, 'storage', 'DEAD', 1)",
            )
            .bind(event)
            .execute(&self.pool)
            .await
            .unwrap();
        }
    }

    /// The same database through a pool that cannot write.
    async fn read_only(&self) -> PgPool {
        PgPoolOptions::new()
            .max_connections(2)
            .connect_with(
                self.pool
                    .connect_options()
                    .as_ref()
                    .clone()
                    .options([("default_transaction_read_only", "on")]),
            )
            .await
            .unwrap()
    }

    async fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .objects
            .list()
            .await
            .unwrap()
            .into_iter()
            .map(|object| object.key)
            .collect();
        keys.sort();
        keys
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn each_disagreement_is_counted_once_and_nothing_is_changed(pool: PgPool) {
    let world = world(pool).await;
    let (_, good) = world.file("AVAILABLE", 3).await;
    world.put(&good, 3).await;
    let (_, gone) = world.file("AVAILABLE", 4).await;
    let (_, short) = world.file("QUARANTINED", 5).await;
    world.put(&short, 2).await;
    // Being uploaded: neither missing nor of a wrong size yet.
    world.file("UPLOADING", 6).await;
    let (_, part) = world.file("UPLOADING", 6).await;
    world.put(&part, 1).await;

    let avatar = format!("users/{}/avatars/1", world.owner);
    sqlx::query(
        "UPDATE penfii.users SET avatar_object_key = $2, avatar_mime = 'image/png' WHERE id = $1",
    )
    .bind(world.owner)
    .bind(&avatar)
    .execute(&world.pool)
    .await
    .unwrap();

    for deletion in [Some(false), Some(true), None] {
        let (id, key) = world.file("AVAILABLE", 7).await;
        world.put(&key, 7).await;
        world.delete_row(id).await;
        if let Some(dead) = deletion {
            world.deletion(id, dead).await;
        }
    }
    // Deleted and gone, as it should be.
    let (id, _) = world.file("AVAILABLE", 7).await;
    world.delete_row(id).await;

    let ws = world.workspace;
    let orphans = [
        world.upload_key(Uuid::new_v4()),
        format!("workspaces/{ws}/files/{}/g2", Uuid::new_v4()),
        format!("users/{}/avatars/9", Uuid::new_v4()),
        "something/else".to_owned(),
    ];
    for key in &orphans {
        world.put(key, 2).await;
    }
    let before = world.keys().await;

    let report = verify(&world.read_only().await, &world.objects, Duration::ZERO)
        .await
        .unwrap();
    let json = report.json();
    assert_eq!(json["objects"], 10, "{json}");
    assert_eq!(json["referenced"], 4, "{json}");
    assert_eq!(json["skippedYoung"], 0, "{json}");
    assert_eq!(
        json["missing"],
        serde_json::json!({"count":2,"files":1,"avatars":1}),
        "{json}"
    );
    assert_eq!(json["sizeMismatch"]["count"], 1, "{json}");
    assert_eq!(
        json["orphan"],
        serde_json::json!({"count":4,"bytes":8,"byClass":{"upload":1,"legacy":1,"avatar":1,"other":1}}),
        "{json}"
    );
    assert_eq!(
        json["retiredPresent"],
        serde_json::json!({"count":3,"bytes":21,"deletePending":1,"deleteDead":1,"deleteDone":1}),
        "{json}"
    );
    assert!(report.damaged() && report.leftovers());
    let keys_of = |class: Class| -> Vec<&str> {
        report
            .entries
            .iter()
            .filter(|entry| entry.class == class)
            .map(|entry| entry.key.as_str())
            .collect()
    };
    let mut missing = keys_of(Class::Missing);
    missing.sort_unstable();
    let mut expected = [avatar.as_str(), gone.as_str()];
    expected.sort_unstable();
    assert_eq!(missing, expected);
    assert_eq!(keys_of(Class::SizeMismatch), [short.as_str()]);
    assert_eq!(keys_of(Class::Orphan).len(), 4);
    assert_eq!(keys_of(Class::RetiredPresent).len(), 3);
    assert_eq!(world.keys().await, before);

    // What `doctor` reads: a wrong size counts with the missing.
    record(&world.pool, &report).await.unwrap();
    let (ok, detail): (bool, serde_json::Value) = sqlx::query_as(
        "SELECT ok, detail FROM penfii.operator_records WHERE kind = 'files_verify'",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(!ok);
    assert_eq!(detail, serde_json::json!({"orphans":4,"missing":3}));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_young_object_and_what_changes_during_the_listing_are_not_faults(pool: PgPool) {
    let world = world(pool).await;
    let young = world.upload_key(Uuid::new_v4());
    world.put(&young, 2).await;
    // Its object is not in the listing, and it is deleted before the second reading.
    let (deleted, _) = world.file("AVAILABLE", 4).await;

    let hour = Duration::from_secs(3600);
    let report = verify_with(&world.pool, &world.objects, hour, async {
        world.delete_row(deleted).await;
        // An upload that finishes after the listing.
        let (_, key) = world.file("AVAILABLE", 3).await;
        world.put(&key, 3).await;
    })
    .await
    .unwrap();
    assert_eq!(report.counts.skipped_young, 1);
    assert!(
        !report.damaged() && !report.leftovers(),
        "{:?}",
        report.entries
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_store_that_cannot_be_listed_gives_no_result(pool: PgPool) {
    let world = world(pool).await;
    world.objects.simulate_outage(true);
    assert!(
        verify(&world.pool, &world.objects, Duration::ZERO)
            .await
            .is_err()
    );
}
