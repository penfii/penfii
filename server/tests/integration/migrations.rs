//! The migration runner: one recorded history, applied once, under a lock, in a transaction.
//! Each test starts from an empty database of its own.

use std::borrow::Cow;

use crate::api::{World, call, get_as, new_project, post_as};
use axum::http::StatusCode;
use penfii_core::{apply_migrations, run_migrator};
use serde_json::json;
use sqlx::PgPool;
use sqlx::migrate::{Migration, MigrationType, Migrator};
use uuid::Uuid;

/// The versions this build applies.
const HISTORY: [i64; 13] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

fn migrator(files: &[(i64, &str)]) -> Migrator {
    migrator_tx(files, false)
}

fn migrator_tx(files: &[(i64, &str)], no_tx: bool) -> Migrator {
    Migrator {
        migrations: Cow::Owned(
            files
                .iter()
                .map(|(version, sql)| {
                    Migration::new(
                        *version,
                        Cow::Owned(format!("m{version}")),
                        MigrationType::Simple,
                        Cow::Owned((*sql).to_owned()),
                        no_tx,
                    )
                })
                .collect(),
        ),
        ..Migrator::DEFAULT
    }
}

async fn recorded(pool: &PgPool, schema: &str) -> Vec<i64> {
    sqlx::query_scalar(&format!(
        "SELECT version FROM {schema}._sqlx_migrations WHERE success ORDER BY version"
    ))
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn exists(pool: &PgPool, table: &str) -> bool {
    sqlx::query_scalar::<_, bool>("SELECT to_regclass($1) IS NOT NULL")
        .bind(table)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_real_history_is_recorded_once_and_applying_again_changes_nothing(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    apply_migrations(&pool).await.expect("first run");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    let tables: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_tables WHERE schemaname = 'penfii' AND tablename <> '_sqlx_migrations'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(tables > 90, "{tables} tables");
    // A row made after the first run survives the next start (nothing is created or reset again).
    sqlx::query("INSERT INTO penfii.foundation_state (key) VALUES ('kept')")
        .execute(&pool)
        .await
        .unwrap();
    apply_migrations(&pool).await.expect("second run");
    apply_migrations(&pool).await.expect("third run");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    let kept: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.foundation_state WHERE key = 'kept'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(kept, 1);
    // The runner leaves the pooled connections as it found them.
    for _ in 0..3 {
        let path: String = sqlx::query_scalar("SHOW search_path")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(!path.contains("penfii"), "{path}");
    }
}

/// `penfii.in_share_scope` filters every list by access, once per row. A SQL function that calls another SQL function plans
/// that call again on every row (a version that called `has_project_role` took 119 ms instead of 9 ms over 881 Projects), so
/// its body is one query that calls no other function of the schema (0009).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn in_share_scope_calls_no_other_function(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    apply_migrations(&pool).await.expect("migrations");
    let body: String = sqlx::query_scalar(
        "SELECT prosrc FROM pg_proc WHERE oid = 'penfii.in_share_scope(uuid, uuid, uuid)'::regprocedure",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let calls: Vec<String> = sqlx::query_scalar(
        "SELECT m[1] FROM regexp_matches($1, 'penfii\\.([a-z_]+)\\s*\\(', 'g') AS m",
    )
    .bind(&body)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(calls.is_empty(), "in_share_scope calls {calls:?}");
    assert!(body.contains("trashed_at IS NOT NULL"), "{body}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn instances_that_start_together_apply_each_migration_once(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let runs: Vec<_> = (0..6)
        .map(|_| {
            let pool = pool.clone();
            tokio::spawn(async move { apply_migrations(&pool).await })
        })
        .collect();
    for run in runs {
        run.await.unwrap().expect("every instance succeeds");
    }
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_applied_file_that_was_edited_is_refused(pool: PgPool) {
    let original = migrator(&[(1, "CREATE TABLE mig_checksum.t (a int);")]);
    run_migrator(&pool, &original, "mig_checksum")
        .await
        .unwrap();
    let edited = migrator(&[(1, "CREATE TABLE mig_checksum.t (a int, b int);")]);
    let error = run_migrator(&pool, &edited, "mig_checksum")
        .await
        .expect_err("the checksum differs");
    assert!(error.to_string().contains("modified"), "{error}");
    let columns: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'mig_checksum' AND table_name = 't'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(columns, 1);
    // The unchanged file is still fine.
    run_migrator(&pool, &original, "mig_checksum")
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failing_file_leaves_nothing_behind_and_is_tried_again(pool: PgPool) {
    let first = "CREATE TABLE mig_fail.counter (n int); INSERT INTO mig_fail.counter VALUES (1);";
    let broken = migrator(&[
        (1, first),
        (
            2,
            "CREATE TABLE mig_fail.second (a int); INSERT INTO mig_fail.missing VALUES (1);",
        ),
    ]);
    run_migrator(&pool, &broken, "mig_fail")
        .await
        .expect_err("the second statement of file 2 fails");
    assert_eq!(recorded(&pool, "mig_fail").await, vec![1]);
    assert!(
        !exists(&pool, "mig_fail.second").await,
        "the table of the failed file was rolled back with it"
    );
    // Fixed, and started again: file 2 runs, file 1 does not run a second time.
    let fixed = migrator(&[(1, first), (2, "CREATE TABLE mig_fail.second (a int);")]);
    run_migrator(&pool, &fixed, "mig_fail").await.unwrap();
    assert_eq!(recorded(&pool, "mig_fail").await, vec![1, 2]);
    assert!(exists(&pool, "mig_fail.second").await);
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM mig_fail.counter")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 1, "file 1 was not applied twice");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_schema_from_before_the_history_is_refused_untouched(pool: PgPool) {
    sqlx::query("CREATE SCHEMA mig_legacy")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("CREATE TABLE mig_legacy.users (id int)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO mig_legacy.users VALUES (7)")
        .execute(&pool)
        .await
        .unwrap();
    let files = migrator(&[(1, "CREATE TABLE mig_legacy.users (id int);")]);
    let error = run_migrator(&pool, &files, "mig_legacy")
        .await
        .expect_err("tables without a history");
    assert!(
        error.to_string().contains("no migration history"),
        "{error}"
    );
    let kept: i32 = sqlx::query_scalar("SELECT id FROM mig_legacy.users")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, 7, "nothing was changed");
    assert!(!exists(&pool, "mig_legacy._sqlx_migrations").await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn migrations_are_safe_to_apply_again_over_existing_data(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, _) = new_project(world, workspace_id, "Migrate twice").await;
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/views"),
        "p6mg-view",
        json!({"name":"Before","layout":"TABLE"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.project_views")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    // Starting the server again runs every migration again; nothing may fail or change.
    penfii_core::apply_migrations(&world.pool)
        .await
        .expect("second run");
    penfii_core::apply_migrations(&world.pool)
        .await
        .expect("third run");
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.project_views")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(before, after);
    let layout: String = sqlx::query_scalar(
        "SELECT layout FROM penfii.project_views WHERE name='Before' AND project_id=$1",
    )
    .bind(Uuid::parse_str(&project_id).unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(layout, "TABLE");
    // A legacy row (schema v1, no display, Board only) still reads back with defaults.
    sqlx::query("INSERT INTO penfii.project_views(id,workspace_id,project_id,owner_id,scope,name,layout,definition_schema_version,definition) VALUES($1,$2,$3,$4,'PERSONAL','Legacy','BOARD',1,'{\"filter\":{},\"group\":\"STATUS\",\"sort\":{\"field\":\"RANK\",\"dir\":\"ASC\"}}'::jsonb)")
        .bind(Uuid::new_v4()).bind(workspace_id).bind(Uuid::parse_str(&project_id).unwrap()).bind(world.owner_id).execute(&world.pool).await.unwrap();
    let (s, views) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/views"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{views}");
    let legacy = views
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == "Legacy")
        .unwrap();
    assert_eq!(legacy["targetKind"], "PROJECT");
    assert_eq!(legacy["layout"], "BOARD");
    // The shape constraints the migration added are real.
    let bad = sqlx::query("INSERT INTO penfii.project_views(id,workspace_id,project_id,owner_id,scope,name,layout,definition) VALUES($1,$2,NULL,$3,'PERSONAL','NoTarget','LIST','{}'::jsonb)")
        .bind(Uuid::new_v4()).bind(workspace_id).bind(world.owner_id).execute(&world.pool).await;
    assert!(
        bad.is_err(),
        "a View with no Project, Team or Workspace target is refused by the database"
    );
    let gantt = sqlx::query("INSERT INTO penfii.project_views(id,workspace_id,project_id,owner_id,scope,name,layout,definition) VALUES($1,$2,$3,$4,'PERSONAL','Gantt','GANTT','{}'::jsonb)")
        .bind(Uuid::new_v4()).bind(workspace_id).bind(Uuid::parse_str(&project_id).unwrap()).bind(world.owner_id).execute(&world.pool).await;
    assert!(
        gantt.is_err(),
        "an unknown layout is refused by the database"
    );
    // Historic assignments without an outcome stay readable.
    let (s, plan, _) = call(
        &world.app,
        "GET",
        &format!("/v1/projects/{project_id}/planning"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{plan}");
}

/// `CREATE INDEX CONCURRENTLY` is refused inside a transaction and accepted in a no-transaction
/// file. sqlx sends a file as one script, and PostgreSQL runs a multi-statement script as one
/// transaction, so a *failed* script does not leave its earlier statements. The gap that does
/// leave objects behind is a crash after the script and before the history row: the same file,
/// written so it can run again, then applies.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_no_transaction_migration_can_build_an_index_concurrently_and_be_rerun(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let refused = run_migrator(
        &pool,
        &migrator_tx(
            &[(
                1,
                "CREATE TABLE mig_txidx.t (n int); CREATE INDEX CONCURRENTLY t_n ON mig_txidx.t (n);",
            )],
            false,
        ),
        "mig_txidx",
    )
    .await
    .expect_err("CONCURRENTLY inside the transactional file");
    assert!(
        refused.to_string().to_lowercase().contains("concurrently"),
        "{refused}"
    );
    assert!(!exists(&pool, "mig_txidx.t").await);

    let table = "CREATE TABLE mig_notx.t (n int);";
    run_migrator(&pool, &migrator(&[(1, table)]), "mig_notx")
        .await
        .unwrap();
    let index = "CREATE INDEX CONCURRENTLY IF NOT EXISTS t_n ON mig_notx.t (n);";
    run_migrator(
        &pool,
        &migrator_tx(&[(1, table), (2, index)], true),
        "mig_notx",
    )
    .await
    .unwrap();
    let valid: bool = sqlx::query_scalar(
        "SELECT indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = 't_n'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(valid, "the index was built outside a transaction");
    // The script committed and the history row did not (a crash in between).
    sqlx::query("DELETE FROM mig_notx._sqlx_migrations WHERE version = 2")
        .execute(&pool)
        .await
        .unwrap();
    run_migrator(
        &pool,
        &migrator_tx(&[(1, table), (2, index)], true),
        "mig_notx",
    )
    .await
    .unwrap();
    assert_eq!(recorded(&pool, "mig_notx").await, vec![1, 2]);
}

/// v0.1.0 shipped `0001_initial.sql` alone. A database it made (history `[1]`, checksum of that file)
/// takes `0002` in place: the history is accepted, the rows stay, and the data clean-ups of `0002` run
/// (project channel rows of people no longer in the Project, piled-up open invitations).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_1_0_database_upgrades_in_place_and_keeps_its_rows(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    // The history v0.1.0 recorded: version 1 with the checksum of the released file.
    let v0_1_0 = Migrator {
        migrations: Cow::Owned(vec![Migration::new(
            1,
            Cow::Borrowed("initial"),
            MigrationType::Simple,
            Cow::Borrowed(include_str!(
                "../../../database/migrations/0001_initial.sql"
            )),
            false,
        )]),
        ..Migrator::DEFAULT
    };
    run_migrator(&pool, &v0_1_0, "penfii").await.unwrap();
    assert_eq!(recorded(&pool, "penfii").await, vec![1]);

    let (ws, project) = (Uuid::new_v4(), Uuid::new_v4());
    let (owner, kept, gone) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let (private, public) = (Uuid::new_v4(), Uuid::new_v4());
    let (older, newer, accepted) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES
             ('{owner}', 'owner@example.com', 'owner@example.com', 'Owner'),
             ('{kept}', 'kept@example.com', 'kept@example.com', 'Kept'),
             ('{gone}', 'gone@example.com', 'gone@example.com', 'Gone');
         INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul');
         INSERT INTO penfii.workspace_members (workspace_id, user_id, role) VALUES
             ('{ws}', '{owner}', 'OWNER'), ('{ws}', '{kept}', 'MEMBER'), ('{ws}', '{gone}', 'MEMBER');
         INSERT INTO penfii.projects (id, workspace_id, name, ticket_prefix) VALUES ('{project}', '{ws}', 'P', 'UPG');
         INSERT INTO penfii.project_user_grants (project_id, user_id, role) VALUES
             ('{project}', '{owner}', 'ADMIN'), ('{project}', '{kept}', 'EDITOR');
         INSERT INTO penfii.conversations (id, workspace_id, kind) VALUES
             ('{private}', '{ws}', 'CHANNEL'), ('{public}', '{ws}', 'CHANNEL');
         INSERT INTO penfii.channels (id, project_id, name, visibility) VALUES
             ('{private}', '{project}', 'private', 'PRIVATE'), ('{public}', '{project}', 'public', 'PUBLIC');
         -- `gone` lost the Project's grant in v0.1.0, which left the channel rows behind.
         INSERT INTO penfii.channel_members (channel_id, user_id, role) VALUES
             ('{private}', '{owner}', 'MANAGER'), ('{private}', '{kept}', 'MEMBER'),
             ('{private}', '{gone}', 'MANAGER'), ('{public}', '{gone}', 'MEMBER');
         -- v0.1.0 let open invitations for one address pile up.
         INSERT INTO penfii.workspace_invitations
             (id, workspace_id, email_key, role, token_hash, expires_at, created_by, created_at) VALUES
             ('{older}', '{ws}', 'new@example.com', 'MEMBER', '\\x01', now() + interval '7 days', '{owner}', now() - interval '2 days'),
             ('{newer}', '{ws}', 'new@example.com', 'MEMBER', '\\x02', now() + interval '7 days', '{owner}', now() - interval '1 day');
         INSERT INTO penfii.workspace_invitations
             (id, workspace_id, email_key, role, token_hash, expires_at, created_by, accepted_user_id, accepted_at) VALUES
             ('{accepted}', '{ws}', 'kept@example.com', 'MEMBER', '\\x03', now() + interval '7 days', '{owner}', '{kept}', now());"
    ))
    .execute(&pool)
    .await
    .unwrap();

    // What admin-cli migrate does on the upgrade: 0002 and the later files are applied, and the build accepts the result.
    apply_migrations(&pool).await.expect("0002 over v0.1.0");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    penfii_core::require_current_schema(&pool)
        .await
        .expect("the history matches this build");

    let users: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, kind FROM penfii.users ORDER BY email")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(users.len(), 3);
    assert!(users.iter().all(|(_, kind)| kind == "HUMAN"), "{users:?}");
    let members: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT channel_id, user_id, role FROM penfii.channel_members ORDER BY role, user_id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let mut expected = vec![
        (private, owner, "MANAGER".to_string()),
        (private, kept, "MEMBER".to_string()),
    ];
    expected.sort_by(|a, b| (&a.2, a.1).cmp(&(&b.2, b.1)));
    assert_eq!(members, expected, "only the rows of `gone` went");
    let invitations: Vec<(Uuid, bool, Option<String>)> = sqlx::query_as(
        "SELECT id, revoked_at IS NOT NULL, email_status FROM penfii.workspace_invitations ORDER BY created_at",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(invitations.len(), 3);
    for (id, revoked, email_status) in &invitations {
        assert_eq!(*revoked, *id == older, "{id}");
        assert_eq!(*email_status, None);
    }
    // The new constraint holds from now on: a second open invitation for the address is refused.
    let duplicate = sqlx::raw_sql(&format!(
        "INSERT INTO penfii.workspace_invitations (id, workspace_id, email_key, role, token_hash, expires_at, created_by)
         VALUES ('{}', '{ws}', 'new@example.com', 'MEMBER', '\\x04', now() + interval '1 day', '{owner}')",
        Uuid::new_v4()
    ))
    .execute(&pool)
    .await;
    assert!(duplicate.is_err());
    // Applying again changes nothing.
    apply_migrations(&pool).await.expect("second run");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
}

/// The migrations a development build between v0.3.1 and the consolidated 0003 recorded: 0001 and 0002
/// of this build, then the five split files (fixtures, byte for byte as that build had them).
fn split_0003_build() -> Migrator {
    let file = |version: i64, description: &'static str, sql: &'static str| {
        Migration::new(
            version,
            Cow::Borrowed(description),
            MigrationType::Simple,
            Cow::Borrowed(sql),
            false,
        )
    };
    Migrator {
        migrations: Cow::Owned(vec![
            file(
                1,
                "initial",
                include_str!("../../../database/migrations/0001_initial.sql"),
            ),
            file(
                2,
                "after v0 1 0",
                include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
            ),
            file(
                3,
                "email change",
                include_str!("fixtures/split_0003/0003_email_change.sql"),
            ),
            file(
                4,
                "removed member access",
                include_str!("fixtures/split_0003/0004_removed_member_access.sql"),
            ),
            file(
                5,
                "auth attempt browser",
                include_str!("fixtures/split_0003/0005_auth_attempt_browser.sql"),
            ),
            file(
                6,
                "mfa totp",
                include_str!("fixtures/split_0003/0006_mfa_totp.sql"),
            ),
            file(
                7,
                "removed member access followup",
                include_str!("fixtures/split_0003/0007_removed_member_access_followup.sql"),
            ),
        ]),
        ..Migrator::DEFAULT
    }
}

async fn history(pool: &PgPool) -> Vec<(i64, String, Vec<u8>)> {
    sqlx::query_as(
        "SELECT version, description, checksum FROM penfii._sqlx_migrations ORDER BY version",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The checksum this build has for its 0003.
fn consolidated_checksum() -> Vec<u8> {
    use sha2::Digest;
    sha2::Sha384::digest(
        include_str!("../../../database/migrations/0003_after_v0_3_1.sql").as_bytes(),
    )
    .to_vec()
}

/// A database that a build with the split files migrated: `admin-cli migrate` rewrites its history to
/// the consolidated 0003 without running anything again, the build accepts it, and a second run has
/// nothing to do.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_split_0003_history_becomes_the_consolidated_0003(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &split_0003_build(), "penfii")
        .await
        .unwrap();
    assert_eq!(recorded(&pool, "penfii").await, vec![1, 2, 3, 4, 5, 6, 7]);
    let error = penfii_core::require_current_schema(&pool)
        .await
        .unwrap_err();
    assert!(error.contains("split migrations 0003-0007"), "{error}");
    // A row the split build wrote stays; the clean-up section is not run again (it would add nothing
    // here, the marker row shows that no table was made again either).
    sqlx::query(
        "INSERT INTO penfii.mfa_instance_key (id, key) VALUES (1, decode(repeat('ab', 32), 'hex'))",
    )
    .execute(&pool)
    .await
    .unwrap();
    let before = history(&pool).await;

    let run = apply_migrations(&pool).await.expect("consolidation");
    assert!(run.consolidated_split_0003);
    let after = history(&pool).await;
    // The consolidated 0003 stands in for the five split files, and the build's own later
    // migrations (0004 onward) are applied after it.
    assert_eq!(after.len(), HISTORY.len());
    assert_eq!(after[3].0, 4);
    assert_eq!(after[3].1, "after v0 4 1");
    assert_eq!(after[4].0, 5);
    assert_eq!(after[..2], before[..2], "0001 and 0002 are untouched");
    assert_eq!(after[2].0, 3);
    assert_eq!(after[2].1, "after v0 3 1");
    assert_eq!(after[2].2, consolidated_checksum());
    penfii_core::require_current_schema(&pool)
        .await
        .expect("the build accepts the consolidated history");
    let keys: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.mfa_instance_key")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(keys, 1);

    let again = apply_migrations(&pool).await.expect("second run");
    assert!(!again.consolidated_split_0003);
    assert_eq!(history(&pool).await, after);
}

/// Instances that start together on a split history: one rewrites it, the others find it done.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn instances_that_start_together_consolidate_the_split_history_once(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &split_0003_build(), "penfii")
        .await
        .unwrap();
    let runs: Vec<_> = (0..4)
        .map(|_| {
            let pool = pool.clone();
            tokio::spawn(async move { apply_migrations(&pool).await })
        })
        .collect();
    let mut rewrote = 0;
    for run in runs {
        if run
            .await
            .unwrap()
            .expect("every instance succeeds")
            .consolidated_split_0003
        {
            rewrote += 1;
        }
    }
    assert_eq!(rewrote, 1);
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
}

/// A history with only some of the split files, one with a split file changed, and one whose tables
/// are missing are refused and left exactly as they were.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_incomplete_or_changed_split_history_is_refused_untouched(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let full = split_0003_build();
    let partial = Migrator {
        migrations: Cow::Owned(full.migrations[..5].to_vec()),
        ..Migrator::DEFAULT
    };
    run_migrator(&pool, &partial, "penfii").await.unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool)
        .await
        .expect_err("0006 and 0007 are missing");
    assert!(
        error.to_string().contains("not [1, 2, 3, 4, 5, 6, 7]"),
        "{error}"
    );
    assert_eq!(history(&pool).await, before);

    // Completed, then one checksum differs from the split build's.
    run_migrator(&pool, &full, "penfii").await.unwrap();
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = '\\x00'::bytea WHERE version = 6")
        .execute(&pool)
        .await
        .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("a changed file");
    assert!(error.to_string().contains("migration 6"), "{error}");
    assert_eq!(history(&pool).await, before);

    // The checksums are right, but a table those files made is gone.
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = decode($1, 'hex') WHERE version = 6")
        .bind("1f2948871460745f4853df52afb23f68610d8a21be58df18dabf70cbe19a18ad64ad745e2b63c5e3727c9bb4a2bf8960")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DROP TABLE penfii.mfa_recovery_codes")
        .execute(&pool)
        .await
        .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("missing table");
    assert!(error.to_string().contains("missing"), "{error}");
    assert_eq!(history(&pool).await, before);
}

/// The migrations a development build after v0.4.1 recorded: this build's 0001 to 0003, then the two split
/// files (fixtures, byte for byte as that build had them).
fn split_0004_build() -> Migrator {
    let file = |version: i64, description: &'static str, sql: &'static str| {
        Migration::new(
            version,
            Cow::Borrowed(description),
            MigrationType::Simple,
            Cow::Borrowed(sql),
            false,
        )
    };
    Migrator {
        migrations: Cow::Owned(vec![
            file(
                1,
                "initial",
                include_str!("../../../database/migrations/0001_initial.sql"),
            ),
            file(
                2,
                "after v0 1 0",
                include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
            ),
            file(
                3,
                "after v0 3 1",
                include_str!("../../../database/migrations/0003_after_v0_3_1.sql"),
            ),
            file(
                4,
                "long sessions",
                include_str!("fixtures/split_0004/0004_long_sessions.sql"),
            ),
            file(
                5,
                "doc full width",
                include_str!("fixtures/split_0004/0005_doc_full_width.sql"),
            ),
        ]),
        ..Migrator::DEFAULT
    }
}

/// The checksum this build has for its 0004.
fn consolidated_0004_checksum() -> Vec<u8> {
    use sha2::Digest;
    sha2::Sha384::digest(
        include_str!("../../../database/migrations/0004_after_v0_4_1.sql").as_bytes(),
    )
    .to_vec()
}

/// A development database that applied the split 0004 and 0005 (with rows that use what they added):
/// `admin-cli migrate` rewrites its history to the consolidated 0004 without running anything again, the
/// rows stay, the build accepts the history, and a second run has nothing to do.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_split_0004_history_becomes_the_consolidated_0004_and_keeps_the_data(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &split_0004_build(), "penfii")
        .await
        .unwrap();
    assert_eq!(recorded(&pool, "penfii").await, vec![1, 2, 3, 4, 5]);
    let error = penfii_core::require_current_schema(&pool)
        .await
        .unwrap_err();
    assert!(error.contains("split migrations 0004-0005"), "{error}");
    // Rows that use the columns the split files added.
    let user = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ($1, 'a@x.test', 'a@x.test', 'A')")
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO penfii.sessions (id, user_id, token_hash, expires_at, absolute_expires_at, idle_seconds)
         VALUES ($1, $2, '\\x01', now() + interval '7 days', now() + interval '30 days', 604800)",
    )
    .bind(Uuid::new_v4())
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    let before = history(&pool).await;

    let run = apply_migrations(&pool).await.expect("consolidation");
    assert!(run.consolidated_split_0004);
    assert!(!run.consolidated_split_0003);
    let after = history(&pool).await;
    // The consolidated 0004 stands in for the two split files; the later ones are applied after it.
    assert_eq!(after.len(), HISTORY.len());
    assert_eq!(after[4].0, 5);
    assert_eq!(after[..3], before[..3], "0001 to 0003 are untouched");
    assert_eq!(after[3].0, 4);
    assert_eq!(after[3].1, "after v0 4 1");
    assert_eq!(after[3].2, consolidated_0004_checksum());
    penfii_core::require_current_schema(&pool)
        .await
        .expect("the build accepts the consolidated history");
    let kept: (i64, i32) =
        sqlx::query_as("SELECT count(*), max(idle_seconds) FROM penfii.sessions")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(kept, (1, 604_800));
    // The constraints came along: a half-set long session is still refused.
    let error = sqlx::query("UPDATE penfii.sessions SET idle_seconds = NULL")
        .execute(&pool)
        .await
        .expect_err("sessions_long_chk");
    assert!(error.to_string().contains("sessions_long_chk"), "{error}");

    let again = apply_migrations(&pool).await.expect("second run");
    assert!(!again.consolidated_split_0004);
    assert_eq!(history(&pool).await, after);
}

/// Instances that start together on a split 0004 history: one rewrites it, the others find it done.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn instances_that_start_together_consolidate_the_split_0004_once(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &split_0004_build(), "penfii")
        .await
        .unwrap();
    let runs: Vec<_> = (0..4)
        .map(|_| {
            let pool = pool.clone();
            tokio::spawn(async move { apply_migrations(&pool).await })
        })
        .collect();
    let mut rewrote = 0;
    for run in runs {
        if run
            .await
            .unwrap()
            .expect("every instance succeeds")
            .consolidated_split_0004
        {
            rewrote += 1;
        }
    }
    assert_eq!(rewrote, 1);
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
}

/// Only one of the two split files, a split file with another checksum, and a missing column are refused and
/// left exactly as they were.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_incomplete_or_changed_split_0004_history_is_refused_untouched(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let full = split_0004_build();
    let partial = Migrator {
        migrations: Cow::Owned(full.migrations[..4].to_vec()),
        ..Migrator::DEFAULT
    };
    run_migrator(&pool, &partial, "penfii").await.unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("0005 is missing");
    assert!(error.to_string().contains("not [1, 2, 3, 4, 5]"), "{error}");
    assert_eq!(history(&pool).await, before);

    // Completed, then one checksum differs from the split build's.
    run_migrator(&pool, &full, "penfii").await.unwrap();
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = '\\x00'::bytea WHERE version = 5")
        .execute(&pool)
        .await
        .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("a changed file");
    assert!(error.to_string().contains("migration 5"), "{error}");
    assert_eq!(history(&pool).await, before);

    // The checksums are right, but a column those files made is gone.
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = decode($1, 'hex') WHERE version = 5")
        .bind("bff8c7397ce65c3b067d5867a3cadc77de595eff2572a022881d2c737502adcafac91ae57d4542a9b16a634a5bf768b1")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("ALTER TABLE penfii.doc_pages DROP COLUMN full_width")
        .execute(&pool)
        .await
        .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("missing column");
    assert!(error.to_string().contains("missing"), "{error}");
    assert_eq!(history(&pool).await, before);
}

/// A v0.4.1 database (history 1 to 3) is upgraded by the consolidated 0004 alone, and a fresh one gets the same.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_4_1_database_upgrades_through_the_consolidated_0004(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let v0_4_1 = Migrator {
        migrations: Cow::Owned(split_0004_build().migrations[..3].to_vec()),
        ..Migrator::DEFAULT
    };
    run_migrator(&pool, &v0_4_1, "penfii").await.unwrap();
    let run = apply_migrations(&pool).await.expect("upgrade");
    assert!(!run.consolidated_split_0003 && !run.consolidated_split_0004);
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    penfii_core::require_current_schema(&pool).await.unwrap();
    // Existing pages and sessions behave as they did: off and ordinary.
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name || ':' || is_nullable || ':' || coalesce(column_default, '') FROM information_schema.columns
         WHERE table_schema = 'penfii'
           AND (table_name, column_name) IN (('sessions', 'absolute_expires_at'), ('sessions', 'idle_seconds'),
                                             ('auth_attempts', 'keep_signed_in'), ('doc_pages', 'full_width'))
         ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        columns,
        [
            "absolute_expires_at:YES:",
            "full_width:NO:false",
            "idle_seconds:YES:",
            "keep_signed_in:NO:false"
        ]
    );
}

/// A v0.5.0 database (history 0001-0004) with Favorites upgrades in place: 0005 only widens the kinds a
/// Favorite may have, so every row, folder and position stays, and DM and DOC are accepted afterwards.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_5_0_database_keeps_its_favorites_and_takes_dm_and_doc(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let released = migrator(&[
        (
            1,
            include_str!("../../../database/migrations/0001_initial.sql"),
        ),
        (
            2,
            include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
        ),
        (
            3,
            include_str!("../../../database/migrations/0003_after_v0_3_1.sql"),
        ),
        (
            4,
            include_str!("../../../database/migrations/0004_after_v0_4_1.sql"),
        ),
    ]);
    run_migrator(&pool, &released, "penfii").await.unwrap();
    let (user, ws, folder) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::query("INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ($1, 'f@x.test', 'f@x.test', 'F')")
        .bind(user).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ($1, 'W', 'Asia/Seoul')",
    )
    .bind(ws)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.favorite_folders (id, user_id, workspace_id, name, position) VALUES ($1, $2, $3, 'Keep', 1024)")
        .bind(folder).bind(user).bind(ws).execute(&pool).await.unwrap();
    for (n, kind) in ["PROJECT", "TEAM", "TICKET", "VIEW", "CHANNEL"]
        .iter()
        .enumerate()
    {
        sqlx::query("INSERT INTO penfii.favorites (user_id, workspace_id, kind, target_id, position, folder_id) VALUES ($1, $2, $3, $4, $5, $6)")
            .bind(user).bind(ws).bind(kind).bind(Uuid::new_v4()).bind((n as i64 + 1) * 1024)
            .bind((n % 2 == 0).then_some(folder))
            .execute(&pool).await.unwrap();
    }
    let refused = sqlx::query("INSERT INTO penfii.favorites (user_id, workspace_id, kind, target_id, position) VALUES ($1, $2, 'DOC', $3, 1)")
        .bind(user).bind(ws).bind(Uuid::new_v4()).execute(&pool).await;
    assert!(refused.is_err(), "v0.5.0 had no DOC favorites");
    let before: Vec<(String, i64, Option<Uuid>)> =
        sqlx::query_as("SELECT kind, position, folder_id FROM penfii.favorites ORDER BY position")
            .fetch_all(&pool)
            .await
            .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    let after: Vec<(String, i64, Option<Uuid>)> =
        sqlx::query_as("SELECT kind, position, folder_id FROM penfii.favorites ORDER BY position")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(after, before);
    for kind in ["DM", "DOC"] {
        sqlx::query("INSERT INTO penfii.favorites (user_id, workspace_id, kind, target_id, position) VALUES ($1, $2, $3, $4, 9000)")
            .bind(user).bind(ws).bind(kind).bind(Uuid::new_v4()).execute(&pool).await.unwrap();
    }
    let error = sqlx::query("INSERT INTO penfii.favorites (user_id, workspace_id, kind, target_id, position) VALUES ($1, $2, 'MESSAGE', $3, 1)")
        .bind(user).bind(ws).bind(Uuid::new_v4()).execute(&pool).await.expect_err("unknown kind");
    assert!(
        error.to_string().contains("favorites_kind_check"),
        "{error}"
    );
}

/// A v0.5.1 database (history 0001-0005) upgrades in place: 0006 only adds the table of Ticket origins, empty,
/// so no existing Ticket is given an origin.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_5_1_database_takes_ticket_origins_without_guessing_any(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let released = migrator(&[
        (
            1,
            include_str!("../../../database/migrations/0001_initial.sql"),
        ),
        (
            2,
            include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
        ),
        (
            3,
            include_str!("../../../database/migrations/0003_after_v0_3_1.sql"),
        ),
        (
            4,
            include_str!("../../../database/migrations/0004_after_v0_4_1.sql"),
        ),
        (
            5,
            include_str!("../../../database/migrations/0005_after_v0_5_0.sql"),
        ),
    ]);
    run_migrator(&pool, &released, "penfii").await.unwrap();
    assert!(!exists(&pool, "penfii.ticket_origins").await);
    apply_migrations(&pool).await.expect("upgrade");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    assert!(exists(&pool, "penfii.ticket_origins").await);
    let origins: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_origins")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(origins, 0);
}

/// PFI-095: the upgrade (0008, the Markdown conversion, then the back-reference rebuild of `admin-cli migrate`) builds the
/// backreference index from what older releases stored. The rows are written by hand as they were
/// (Doc bodies and Ticket descriptions in the `penfii.doc` format, comments in rich text) on a database at 0007, then the upgrade runs: native references and in-app links give rows, external URLs, plain ids, deleted comments, purged Tickets,
/// another Workspace and the page itself do not.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_backreference_index_is_rebuilt_from_converted_legacy_documents_by_the_upgrade(
    pool: PgPool,
) {
    use serde_json::{Value, json};
    use uuid::Uuid;
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let released = migrator(&[
        (
            1,
            include_str!("../../../database/migrations/0001_initial.sql"),
        ),
        (
            2,
            include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
        ),
        (
            3,
            include_str!("../../../database/migrations/0003_after_v0_3_1.sql"),
        ),
        (
            4,
            include_str!("../../../database/migrations/0004_after_v0_4_1.sql"),
        ),
        (
            5,
            include_str!("../../../database/migrations/0005_after_v0_5_0.sql"),
        ),
        (
            6,
            include_str!("../../../database/migrations/0006_after_v0_5_1.sql"),
        ),
        (
            7,
            include_str!("../../../database/migrations/0007_after_v0_5_2.sql"),
        ),
    ]);
    run_migrator(&pool, &released, "penfii").await.unwrap();
    assert!(!exists(&pool, "penfii.doc_backrefs").await);

    let (ws, other_ws, project, user) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let target = Uuid::new_v4();
    let reference = |id: Uuid| {
        json!({"schema":"penfii.doc","version":1,"blocks":[{"id":"a","type":"paragraph","props":{},
        "content":[{"type":"reference","props":{"kind":"DOC","id":id}}],"children":[]}]})
    };
    let link = |href: String| {
        json!({"schema":"penfii.doc","version":1,"blocks":[{"id":"a","type":"paragraph","props":{},
        "content":[{"type":"link","href":href,"content":[{"type":"text","text":"x","styles":{}}]}],"children":[]}]})
    };
    let plain = |text: String| {
        json!({"schema":"penfii.doc","version":1,"blocks":[{"id":"a","type":"paragraph","props":{},
        "content":[{"type":"text","text":text,"styles":{}}],"children":[]}]})
    };
    let rich = |id: Uuid| json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"reference","attrs":{"kind":"DOC","id":id}}]}]});

    // The rows are legacy fixtures: foreign keys are not what is under test, so they are not enforced while inserting.
    let mut conn = pool.acquire().await.unwrap();
    // The tickets' creator exists, as in a real database: 0008 gives every Ticket a requester (its creator) with a foreign key.
    sqlx::query("INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ($1, 'legacy@x.test', 'legacy@x.test', 'Legacy')")
        .bind(user)
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("SET session_replication_role = replica")
        .execute(&mut *conn)
        .await
        .unwrap();
    let doc = |id: Uuid, workspace: Uuid, title: &str, content: Value| {
        sqlx::query("INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content,content_schema_version,content_hash,created_by) VALUES($1,$2,$3,'WORKSPACE',$4,1,'h',$5)")
            .bind(id).bind(workspace).bind(title.to_owned()).bind(content).bind(user)
    };
    let ids: Vec<Uuid> = (0..8).map(|_| Uuid::new_v4()).collect();
    doc(target, ws, "target", reference(target))
        .execute(&mut *conn)
        .await
        .unwrap(); // itself: not listed
    doc(ids[0], ws, "native", reference(target))
        .execute(&mut *conn)
        .await
        .unwrap();
    doc(
        ids[1],
        ws,
        "in-app link",
        link(format!("/w/{ws}/docs?doc={target}&x=1")),
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    doc(
        ids[2],
        ws,
        "external url",
        link(format!("https://example.com/w/{ws}/docs?doc={target}")),
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    doc(ids[3], ws, "plain id", plain(format!("see {target}")))
        .execute(&mut *conn)
        .await
        .unwrap();
    doc(ids[4], ws, "comment only", plain("nothing".into()))
        .execute(&mut *conn)
        .await
        .unwrap();
    doc(ids[5], ws, "deleted comment only", plain("nothing".into()))
        .execute(&mut *conn)
        .await
        .unwrap();
    doc(ids[6], other_ws, "other workspace", reference(target))
        .execute(&mut *conn)
        .await
        .unwrap();
    for (page, deleted) in [(ids[4], false), (ids[5], true)] {
        sqlx::query("INSERT INTO penfii.doc_comments(id,page_id,author_id,body,deleted_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END)")
            .bind(Uuid::new_v4()).bind(page).bind(user).bind(rich(target)).bind(deleted)
            .execute(&mut *conn).await.unwrap();
    }
    let ticket = |n: i64, description: Value, purged: bool| {
        let id = Uuid::new_v4();
        (id, sqlx::query("INSERT INTO penfii.tickets(id,workspace_id,project_id,public_key,title,hierarchy_kind,status_id,created_by,description,project_sequence,purged_at) VALUES($1,$2,$3,$4,$5,'TASK',$6,$7,$8,$9,CASE WHEN $10 THEN now() END)")
            .bind(id).bind(ws).bind(project).bind(format!("OLD-{n}")).bind(format!("old ticket {n}")).bind(Uuid::new_v4()).bind(user).bind(description).bind(n).bind(purged))
    };
    let (k1, q) = ticket(1, reference(target), false);
    q.execute(&mut *conn).await.unwrap();
    let (k2, q) = ticket(2, link(format!("/w/{ws}/docs?doc={target}")), false);
    q.execute(&mut *conn).await.unwrap();
    let (k3, q) = ticket(3, plain("comment only".into()), false);
    q.execute(&mut *conn).await.unwrap();
    let (_, q) = ticket(4, plain(format!("{target}")), false);
    q.execute(&mut *conn).await.unwrap();
    let (_, q) = ticket(5, reference(target), true);
    q.execute(&mut *conn).await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.ticket_comments(id,ticket_id,author_id,body) VALUES($1,$2,$3,$4)",
    )
    .bind(Uuid::new_v4())
    .bind(k3)
    .bind(user)
    .bind(rich(target))
    .execute(&mut *conn)
    .await
    .unwrap();
    // What v0.5.4 left of a deleted comment (`{}`), and a comment its API took as a block document: both must convert.
    let blanked = Uuid::new_v4();
    let blocks = Uuid::new_v4();
    for (id, body, deleted) in [
        (blanked, json!({}), true),
        (blocks, plain("block comment".into()), false),
    ] {
        sqlx::query("INSERT INTO penfii.ticket_comments(id,ticket_id,author_id,body,deleted_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END)")
            .bind(id).bind(k3).bind(user).bind(body).bind(deleted)
            .execute(&mut *conn).await.unwrap();
    }
    sqlx::query("SET session_replication_role = DEFAULT")
        .execute(&mut *conn)
        .await
        .unwrap();
    drop(conn);

    apply_migrations(&pool).await.expect("upgrade");
    let report =
        penfii_core::markdown_migration::run(&pool, &penfii_core::markdown_migration::Legacy, 100)
            .await
            .unwrap();
    assert!(report.is_clean(), "{:?}", report.failures);
    for (id, text) in [(blanked, ""), (blocks, "block comment")] {
        let md: String =
            sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE id=$1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(md.trim(), text);
    }
    penfii_core::docs::backrefs::rebuild_all(&pool)
        .await
        .unwrap();
    let rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT source_kind, source_id FROM penfii.doc_backrefs WHERE target_doc_id=$1",
    )
    .bind(target)
    .fetch_all(&pool)
    .await
    .unwrap();
    let mut got: Vec<(String, Uuid)> = rows;
    got.sort();
    let mut want = vec![
        ("DOC".to_string(), ids[0]),
        ("DOC".to_string(), ids[1]),
        ("DOC".to_string(), ids[4]),
        ("TICKET".to_string(), k1),
        ("TICKET".to_string(), k2),
        ("TICKET".to_string(), k3),
    ];
    want.sort();
    assert_eq!(got, want);
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_backrefs")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(total, 6, "nothing else is indexed");
}

/// The migrations a development build between v0.6.0 and the v0.6.1 release recorded: this build's 0001 to 0008,
/// then the two split files (fixtures, byte for byte as that build had them).
fn split_0009_build() -> Migrator {
    let file = |version: i64, description: &'static str, sql: &'static str| {
        Migration::new(
            version,
            Cow::Borrowed(description),
            MigrationType::Simple,
            Cow::Borrowed(sql),
            false,
        )
    };
    let mut migrations: Vec<Migration> = v0_6_0_build().migrations.into_owned();
    migrations.push(file(
        9,
        "after v0 6 0",
        include_str!("fixtures/split_0009/0009_after_v0_6_0.sql"),
    ));
    migrations.push(file(
        10,
        "share scope one query",
        include_str!("fixtures/split_0009/0010_share_scope_one_query.sql"),
    ));
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

/// What v0.6.0 shipped: this build's 0001 to 0008.
fn v0_6_0_build() -> Migrator {
    let file = |version: i64, description: &'static str, sql: &'static str| {
        Migration::new(
            version,
            Cow::Borrowed(description),
            MigrationType::Simple,
            Cow::Borrowed(sql),
            false,
        )
    };
    Migrator {
        migrations: Cow::Owned(vec![
            file(
                1,
                "initial",
                include_str!("../../../database/migrations/0001_initial.sql"),
            ),
            file(
                2,
                "after v0 1 0",
                include_str!("../../../database/migrations/0002_after_v0_1_0.sql"),
            ),
            file(
                3,
                "after v0 3 1",
                include_str!("../../../database/migrations/0003_after_v0_3_1.sql"),
            ),
            file(
                4,
                "after v0 4 1",
                include_str!("../../../database/migrations/0004_after_v0_4_1.sql"),
            ),
            file(
                5,
                "after v0 5 0",
                include_str!("../../../database/migrations/0005_after_v0_5_0.sql"),
            ),
            file(
                6,
                "after v0 5 1",
                include_str!("../../../database/migrations/0006_after_v0_5_1.sql"),
            ),
            file(
                7,
                "after v0 5 2",
                include_str!("../../../database/migrations/0007_after_v0_5_2.sql"),
            ),
            file(
                8,
                "after v0 5 4",
                include_str!("../../../database/migrations/0008_after_v0_5_4.sql"),
            ),
        ]),
        ..Migrator::DEFAULT
    }
}

/// The checksum this build has for its 0009.
fn consolidated_0009_checksum() -> Vec<u8> {
    use sha2::Digest;
    sha2::Sha384::digest(
        include_str!("../../../database/migrations/0009_after_v0_6_0.sql").as_bytes(),
    )
    .to_vec()
}

/// Every object of the `penfii` schema, one line each: columns, constraints, indexes, functions (whole
/// definitions), triggers, views and the rights on tables. Two databases with the same lines have the same schema.
async fn schema_lines(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT line FROM (
             SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' '
                    || coalesce(column_default, '') AS line
               FROM information_schema.columns WHERE table_schema = 'penfii' AND table_name <> '_sqlx_migrations'
             UNION ALL
             SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
               FROM pg_constraint WHERE connamespace = 'penfii'::regnamespace
             UNION ALL
             SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'penfii'
             UNION ALL
             SELECT 'function ' || pg_get_functiondef(oid)
               FROM pg_proc WHERE pronamespace = 'penfii'::regnamespace AND prokind IN ('f', 'p')
             UNION ALL
             SELECT 'trigger ' || pg_get_triggerdef(t.oid)
               FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
              WHERE c.relnamespace = 'penfii'::regnamespace AND NOT t.tgisinternal
             UNION ALL
             SELECT 'view ' || viewname || ' ' || definition FROM pg_views WHERE schemaname = 'penfii'
             UNION ALL
             SELECT 'rights ' || relname || ' ' || coalesce(relacl::text, '')
               FROM pg_class WHERE relnamespace = 'penfii'::regnamespace AND relkind IN ('r', 'v', 'S')
                 AND relname <> '_sqlx_migrations'
         ) lines ORDER BY line",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

/// A development database that applied the split 0009 and 0010 (with rows in what 0009 made): `admin-cli migrate`
/// rewrites its history to the consolidated 0009 without running anything again, the rows stay, the schema is exactly
/// the one a new installation gets, the build accepts the history, and a second run has nothing to do.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_split_0009_history_becomes_the_consolidated_0009_with_the_schema_of_a_new_installation(
    pool: PgPool,
) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    // A new installation, for comparison; then the schema goes, history and all.
    apply_migrations(&pool).await.expect("new installation");
    let fresh = schema_lines(&pool).await;
    sqlx::query("DROP SCHEMA penfii CASCADE")
        .execute(&pool)
        .await
        .unwrap();

    run_migrator(&pool, &split_0009_build(), "penfii")
        .await
        .unwrap();
    assert_eq!(
        recorded(&pool, "penfii").await,
        vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    );
    let error = penfii_core::require_current_schema(&pool)
        .await
        .unwrap_err();
    assert!(error.contains("split migrations 0009-0010"), "{error}");
    // A row in a table 0009 made.
    let (user, ws) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ('{user}', 'a@x.test', 'a@x.test', 'A');
         INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Split', 'Asia/Seoul');
         INSERT INTO penfii.recent_visit_settings (user_id, workspace_id) VALUES ('{user}', '{ws}');"
    ))
    .execute(&pool)
    .await
    .unwrap();
    let before = history(&pool).await;

    let run = apply_migrations(&pool).await.expect("consolidation");
    assert!(run.consolidated_split_0009);
    assert!(!run.consolidated_split_0003 && !run.consolidated_split_0004);
    let after = history(&pool).await;
    // The consolidated 0009 stands in for the two split files.
    assert_eq!(after.len(), HISTORY.len());
    assert_eq!(after[..8], before[..8], "0001 to 0008 are untouched");
    assert_eq!(after[8].0, 9);
    assert_eq!(after[8].1, "after v0 6 0");
    assert_eq!(after[8].2, consolidated_0009_checksum());
    penfii_core::require_current_schema(&pool)
        .await
        .expect("the build accepts the consolidated history");
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.recent_visit_settings")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, 1);
    assert_eq!(
        schema_lines(&pool).await,
        fresh,
        "the split files made the schema of the consolidated 0009"
    );

    let again = apply_migrations(&pool).await.expect("second run");
    assert!(!again.consolidated_split_0009);
    assert_eq!(history(&pool).await, after);
}

/// A history with the split 0009 alone (a build before 0010), one whose 0010 has another checksum, and one whose
/// `in_share_scope` still calls `has_project_role` are refused and left exactly as they were.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_incomplete_or_changed_split_0009_history_is_refused_untouched(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    let full = split_0009_build();
    let partial = Migrator {
        migrations: Cow::Owned(full.migrations[..9].to_vec()),
        ..Migrator::DEFAULT
    };
    run_migrator(&pool, &partial, "penfii").await.unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("0010 is missing");
    assert!(
        error
            .to_string()
            .contains("not [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]"),
        "{error}"
    );
    assert_eq!(history(&pool).await, before);

    // Completed, then 0010's checksum differs from the split build's.
    run_migrator(&pool, &full, "penfii").await.unwrap();
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = '\\x00'::bytea WHERE version = 10")
        .execute(&pool)
        .await
        .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("a changed file");
    assert!(error.to_string().contains("migration 10"), "{error}");
    assert_eq!(history(&pool).await, before);

    // The checksums are right, but `in_share_scope` is 0009's calling version again.
    sqlx::query("UPDATE penfii._sqlx_migrations SET checksum = decode($1, 'hex') WHERE version = 10")
        .bind("52298e162ebe82a689b7410018655d20e16fcc68407b2e7b445991d8ad9a6bfbc9d7e7e78ea28c1619a311cfb80e9c2d")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "CREATE OR REPLACE FUNCTION penfii.in_share_scope(p_project uuid, p_team uuid, p_user uuid) RETURNS boolean
             LANGUAGE sql STABLE
             AS $$ SELECT p_project IS NOT NULL AND penfii.has_project_role(p_project, p_user) $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    let before = history(&pool).await;
    let error = apply_migrations(&pool).await.expect_err("0010 undone");
    assert!(error.to_string().contains("missing"), "{error}");
    assert_eq!(history(&pool).await, before);
}

/// A v0.6.0 database (history 1 to 8) is upgraded by the consolidated 0009 alone: its Doc visits become Recent visits,
/// the build accepts the history, and `in_share_scope` is the one query.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_6_0_database_upgrades_through_the_consolidated_0009(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &v0_6_0_build(), "penfii")
        .await
        .unwrap();
    let (user, ws, page) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ('{user}', 'a@x.test', 'a@x.test', 'A');
         INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul');
         INSERT INTO penfii.doc_pages (id, workspace_id, title, visibility, content_hash, content_md, created_by)
             VALUES ('{page}', '{ws}', 'Plan', 'WORKSPACE', 'h', 'Plan', '{user}');
         INSERT INTO penfii.doc_views (user_id, workspace_id, page_id, view_count) VALUES ('{user}', '{ws}', '{page}', 3);"
    ))
    .execute(&pool)
    .await
    .unwrap();

    let run = apply_migrations(&pool).await.expect("upgrade");
    assert!(
        !run.consolidated_split_0003
            && !run.consolidated_split_0004
            && !run.consolidated_split_0009
    );
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    assert_eq!(history(&pool).await[8].2, consolidated_0009_checksum());
    penfii_core::require_current_schema(&pool).await.unwrap();
    let visits: Vec<(Uuid, String, i32)> =
        sqlx::query_as("SELECT target_id, kind, visit_count FROM penfii.recent_visits")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(visits, vec![(page, "DOC".to_string(), 3)]);
    let body: String = sqlx::query_scalar(
        "SELECT prosrc FROM pg_proc WHERE oid = 'penfii.in_share_scope(uuid, uuid, uuid)'::regprocedure",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!body.contains("has_project_role"), "{body}");
}

/// What v0.6.1 shipped: this build's 0001 to 0009.
fn v0_6_1_build() -> Migrator {
    let mut migrations = v0_6_0_build().migrations.into_owned();
    migrations.push(Migration::new(
        9,
        Cow::Borrowed("after v0 6 0"),
        MigrationType::Simple,
        Cow::Borrowed(include_str!(
            "../../../database/migrations/0009_after_v0_6_0.sql"
        )),
        false,
    ));
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

fn v0_7_0_build() -> Migrator {
    let mut migrations = v0_6_1_build().migrations.into_owned();
    migrations.push(Migration::new(
        10,
        Cow::Borrowed("after v0 6 1"),
        MigrationType::Simple,
        Cow::Borrowed(include_str!(
            "../../../database/migrations/0010_after_v0_6_1.sql"
        )),
        false,
    ));
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

/// The history of v0.7.1 and of v0.7.2, which added no migration.
fn v0_7_2_build() -> Migrator {
    let mut migrations = v0_7_0_build().migrations.into_owned();
    migrations.push(Migration::new(
        11,
        Cow::Borrowed("after v0 7 0"),
        MigrationType::Simple,
        Cow::Borrowed(include_str!(
            "../../../database/migrations/0011_after_v0_7_0.sql"
        )),
        false,
    ));
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

/// A v0.7.2 database is upgraded by 0012 alone: the released rows of the history stay as they are, the schema is the one
/// of a new installation, and a push subscription made before the upgrade is kept and belongs to no sign-in yet.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_7_2_database_upgrades_through_0012_and_keeps_its_push_subscriptions(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    apply_migrations(&pool).await.expect("new installation");
    let installed = schema_lines(&pool).await;
    sqlx::raw_sql("DROP SCHEMA penfii CASCADE")
        .execute(&pool)
        .await
        .unwrap();

    run_migrator(&pool, &v0_7_2_build(), "penfii")
        .await
        .unwrap();
    let released = history(&pool).await;
    let (user, subscription) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ('{user}', 'push@example.test', 'push@example.test', 'Push');
         INSERT INTO penfii.push_subscriptions (id, user_id, endpoint, p256dh, auth)
             VALUES ('{subscription}', '{user}', 'https://push.example.test/1', 'key', 'auth');"
    ))
    .execute(&pool)
    .await
    .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    let upgraded = history(&pool).await;
    assert_eq!(upgraded[..released.len()], released[..]);
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    assert_eq!(schema_lines(&pool).await, installed);
    let kept: Vec<(Uuid, Uuid, Option<Uuid>)> =
        sqlx::query_as("SELECT id, user_id, session_id FROM penfii.push_subscriptions")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(kept, [(subscription, user, None)]);
}

fn v0_8_0_build() -> Migrator {
    let mut migrations = v0_7_2_build().migrations.into_owned();
    migrations.push(Migration::new(
        12,
        Cow::Borrowed("after v0 7 2"),
        MigrationType::Simple,
        Cow::Borrowed(include_str!(
            "../../../database/migrations/0012_after_v0_7_2.sql"
        )),
        false,
    ));
    Migrator {
        migrations: Cow::Owned(migrations),
        ..Migrator::DEFAULT
    }
}

/// A v0.8.0 database takes the one file of this release: its rows stay, history gets the names of the apps that can still
/// be told, and nothing is guessed about what was made before.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_8_0_database_upgrades_through_0013_and_keeps_its_rows(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &v0_8_0_build(), "penfii")
        .await
        .unwrap();
    let [user, ws, project, state, ticket, page, app, call, event] =
        std::array::from_fn(|_| Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ('{user}', 'a@x.test', 'a@x.test', 'A');
         INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul');
         INSERT INTO penfii.projects (id, workspace_id, name, ticket_prefix) VALUES ('{project}', '{ws}', 'P', 'PA');
         INSERT INTO penfii.workflows (project_id) VALUES ('{project}');
         INSERT INTO penfii.workflow_statuses (id, project_id, name, category, position, is_initial)
             VALUES ('{state}', '{project}', 'To do', 'NOT_STARTED', 0, true);
         INSERT INTO penfii.tickets (id, workspace_id, project_id, public_key, title, hierarchy_kind, status_id, created_by, requester_id, project_sequence, revision_no, description_md)
             VALUES ('{ticket}', '{ws}', '{project}', 'PA-1', 'Kept', 'TASK', '{state}', '{user}', '{user}', 1, 2, 'text');
         INSERT INTO penfii.oauth_clients (id, client_id, kind, client_name, redirect_uris) VALUES ('{app}', 'c', 'dcr', 'An app', '[]');
         INSERT INTO penfii.mcp_call_log (id, user_id, client_pk, tool, operation, risk_class, request_id, outcome)
             VALUES ('{call}', '{user}', '{app}', 'ticket_update', 'ticket.update', 'write', 'r', 'ok');
         INSERT INTO penfii.ticket_revisions (ticket_id, revision_no, actor_kind, actor_user_id, command_id, snapshot_schema_version, snapshot)
             VALUES ('{ticket}', 1, 'USER', '{user}', gen_random_uuid(), 1, '{{}}'),
                    ('{ticket}', 2, 'USER', '{user}', '{call}', 1, '{{}}');
         INSERT INTO penfii.doc_pages (id, workspace_id, title, visibility, content_hash, content_md, created_by)
             VALUES ('{page}', '{ws}', 'Plan', 'WORKSPACE', 'h', 'Plan', '{user}');
         INSERT INTO penfii.doc_versions (page_id, version_no, title, content_hash, source_revision_no, created_by, content_md)
             VALUES ('{page}', 1, 'Plan', 'h', 1, '{user}', 'Plan');
         INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
             VALUES ('{event}', '{ws}', 'TICKET', '{ticket}', 'ticket.updated', 'USER', '{call}');
         INSERT INTO penfii.outbox (event_id) VALUES ('{event}');"
    ))
    .execute(&pool)
    .await
    .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    assert_eq!(recorded(&pool, "penfii").await, HISTORY);
    penfii_core::require_current_schema(&pool).await.unwrap();
    let kept: Vec<(i64, Option<String>, String, String, i64)> = sqlx::query_as(
        "SELECT r.revision_no, r.via, t.title, t.description_md, p.change_floor
         FROM penfii.ticket_revisions r JOIN penfii.tickets t ON t.id = r.ticket_id
         JOIN penfii.projects p ON p.id = t.project_id ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let row = |revision, via: Option<&str>| {
        let via = via.map(str::to_owned);
        (revision, via, "Kept".to_owned(), "text".to_owned(), 0)
    };
    assert_eq!(kept, [row(1, None), row(2, Some("An app"))]);
    let version: (String, String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT title, content_md, via, origin FROM penfii.doc_versions")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(version, ("Plan".into(), "Plan".into(), None, None));
    let waits: bool = sqlx::query_scalar(
        "SELECT o.dispatched_at IS NULL AND o.seq = e.seq
         FROM penfii.outbox o JOIN penfii.domain_events e USING (event_id)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(waits);
}

/// Counts how often each event reaches it.
#[derive(Default)]
struct Deliveries(std::sync::Mutex<std::collections::BTreeMap<Uuid, u32>>);

impl penfii_core::events::PgConsumer for Deliveries {
    fn name(&self) -> &'static str {
        "deliveries"
    }
    fn accepts(&self, _kind: &str) -> bool {
        true
    }
    fn handle<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        event: &'a penfii_core::events::EventRow,
    ) -> penfii_core::events::HandlerFuture<'a> {
        *self.0.lock().unwrap().entry(event.event_id).or_default() += 1;
        Box::pin(async { Ok(()) })
    }
}

/// PFI-292: a v0.8.0 database with events that were not fanned out yet delivers each of them once after the upgrade, one
/// that is not due only when it is, and one that was delivered not again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_8_0_database_delivers_its_waiting_events_once(pool: PgPool) {
    use penfii_core::events::{Registry, run_until_idle};
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &v0_8_0_build(), "penfii")
        .await
        .unwrap();
    let ws = Uuid::new_v4();
    let [delivered, first, second, later, old_server] = std::array::from_fn(|_| Uuid::new_v4());
    let event = |id: Uuid| {
        format!(
            "INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
             VALUES ('{id}', '{ws}', 'TICKET', '{id}', 'ticket.updated', 'SYSTEM', '{id}');"
        )
    };
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul');
         {} {} {} {}
         INSERT INTO penfii.outbox (event_id, available_at, dispatched_at) VALUES
             ('{second}', now(), NULL),
             ('{first}', now(), NULL),
             ('{later}', now() + interval '1 hour', NULL),
             ('{delivered}', now(), now());",
        event(delivered),
        event(first),
        event(second),
        event(later),
    ))
    .execute(&pool)
    .await
    .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    let copied: Vec<(Uuid, bool)> = sqlx::query_as(
        "SELECT o.event_id, o.seq IS NOT DISTINCT FROM e.seq
         FROM penfii.outbox o JOIN penfii.domain_events e USING (event_id)",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    for (id, same) in copied {
        assert_eq!(same, id != delivered, "only what waits has its seq");
    }
    // Written after the migration by a server of the old release that was still running.
    sqlx::raw_sql(&format!(
        "{} INSERT INTO penfii.outbox (event_id) VALUES ('{old_server}')",
        event(old_server)
    ))
    .execute(&pool)
    .await
    .unwrap();

    let deliveries = std::sync::Arc::new(Deliveries::default());
    let registry = Registry {
        pg: vec![deliveries.clone()],
        ..Default::default()
    };
    let seen = || deliveries.0.lock().unwrap().clone();
    run_until_idle(&pool, &registry).await.unwrap();
    assert_eq!(seen(), [(first, 1), (second, 1), (old_server, 1)].into());
    sqlx::query("UPDATE penfii.outbox SET available_at = now() WHERE dispatched_at IS NULL")
        .execute(&pool)
        .await
        .unwrap();
    run_until_idle(&pool, &registry).await.unwrap();
    assert_eq!(
        seen(),
        [(first, 1), (second, 1), (old_server, 1), (later, 1)].into()
    );
}

/// PFI-219: the receipts of a v0.7.0 database that still have work get their event's `seq`, and those in backoff are
/// marked as waiting. DONE receipts are not rewritten.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_7_0_database_gets_the_seq_of_its_unfinished_receipts(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &v0_7_0_build(), "penfii")
        .await
        .unwrap();
    let ws = Uuid::new_v4();
    let [done, due, backoff, dead, running] = std::array::from_fn(|_| Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul');
         INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
             SELECT id, '{ws}', 'TICKET', id, 'ticket.updated', 'SYSTEM', id
             FROM unnest(ARRAY['{done}', '{due}', '{backoff}', '{dead}', '{running}']::uuid[]) AS id;
         INSERT INTO penfii.consumer_receipts (event_id, consumer, state, available_at) VALUES
             ('{done}', 'inbox', 'DONE', now()),
             ('{due}', 'inbox', 'PENDING', now()),
             ('{backoff}', 'inbox', 'PENDING', now() + interval '1 hour'),
             ('{dead}', 'inbox', 'DEAD', now()),
             ('{running}', 'inbox', 'RUNNING', now());"
    ))
    .execute(&pool)
    .await
    .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    let rows: Vec<(Uuid, bool, bool)> = sqlx::query_as(
        "SELECT r.event_id, r.seq IS NOT DISTINCT FROM e.seq, r.waiting
         FROM penfii.consumer_receipts r JOIN penfii.domain_events e USING (event_id)",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let row = |id: Uuid| {
        let found = rows.iter().find(|r| r.0 == id).unwrap();
        (found.1, found.2)
    };
    assert_eq!(row(done), (false, false));
    assert_eq!(row(due), (true, false));
    assert_eq!(row(backoff), (true, true));
    assert_eq!(row(dead), (true, false));
    assert_eq!(row(running), (true, false));
}

/// A v0.6.1 database already holds deleted Doc pages. 0010 gives the pages that one delete moved a batch of their own
/// (so a restore brings back what went with the page and nothing else), names the person from the delete events, and
/// leaves live pages and the deleted pages' text alone. Nothing is erased: no page is marked as purged.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_v0_6_1_database_keeps_its_deleted_docs_as_trash_batches(pool: PgPool) {
    let _turn = crate::common::MIGRATING.acquire().await.unwrap();
    run_migrator(&pool, &v0_6_1_build(), "penfii")
        .await
        .unwrap();
    let (user, ws, other_ws) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let [live, root, below, later, elsewhere] = std::array::from_fn(|_| Uuid::new_v4());
    sqlx::raw_sql(&format!(
        "INSERT INTO penfii.users (id, email, email_key, display_name) VALUES ('{user}', 'a@x.test', 'a@x.test', 'A');
         INSERT INTO penfii.workspaces (id, name, time_zone) VALUES ('{ws}', 'Upgrade', 'Asia/Seoul'), ('{other_ws}', 'Other', 'Asia/Seoul');
         INSERT INTO penfii.doc_pages (id, workspace_id, title, visibility, content_hash, content_md, created_by, deleted_at)
             VALUES ('{live}', '{ws}', 'Live', 'WORKSPACE', 'h', 'live text', '{user}', NULL),
                    ('{root}', '{ws}', 'Root', 'WORKSPACE', 'h', 'root text', '{user}', '2026-05-01 10:00:00+00'),
                    ('{below}', '{ws}', 'Below', 'WORKSPACE', 'h', 'below text', '{user}', '2026-05-01 10:00:00+00'),
                    ('{later}', '{ws}', 'Later', 'WORKSPACE', 'h', 'later text', '{user}', '2026-05-02 10:00:00+00'),
                    ('{elsewhere}', '{other_ws}', 'Elsewhere', 'WORKSPACE', 'h', 'else text', '{user}', '2026-05-01 10:00:00+00');
         INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, actor_user_id, command_id)
             VALUES ('{}', '{ws}', 'DOC', '{root}', 'doc.deleted', 'USER', '{user}', '{}');",
        Uuid::new_v4(),
        Uuid::new_v4(),
    ))
    .execute(&pool)
    .await
    .unwrap();

    apply_migrations(&pool).await.expect("upgrade");
    penfii_core::require_current_schema(&pool).await.unwrap();
    type Row = (Uuid, Option<Uuid>, Option<Uuid>, bool, String);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT id, trash_batch_id, trashed_by, purged_at IS NOT NULL, content_md FROM penfii.doc_pages",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let row = |id: Uuid| rows.iter().find(|r| r.0 == id).unwrap().clone();
    assert_eq!(row(live).1, None, "a live page is in no batch");
    assert_eq!(row(live).2, None);
    // The pages one delete moved share a batch, and the person of the event is the person of the batch.
    assert!(row(root).1.is_some());
    assert_eq!(row(root).1, row(below).1);
    assert_eq!(row(root).2, Some(user));
    assert_eq!(
        row(below).2,
        Some(user),
        "a page without its own event takes the person of its batch"
    );
    // Another time and another Workspace are other batches, with nobody named when no event says who.
    assert!(row(later).1.is_some() && row(later).1 != row(root).1);
    assert!(
        row(elsewhere).1.is_some()
            && row(elsewhere).1 != row(root).1
            && row(elsewhere).1 != row(later).1
    );
    assert_eq!(row(later).2, None);
    // Nothing is erased, and the text is as it was.
    assert!(rows.iter().all(|r| !r.3));
    assert_eq!(row(root).4, "root text");
    // The trash and a purge are allowed after the upgrade: a row marked purged needs `deleted_at`.
    let refused = sqlx::query("UPDATE penfii.doc_pages SET purged_at = now() WHERE id = $1")
        .bind(live)
        .execute(&pool)
        .await;
    assert!(
        refused.is_err(),
        "only a page in the trash can be marked as erased"
    );
    // The Versions of an erased page may be deleted; those of any other page may not.
    sqlx::query("INSERT INTO penfii.doc_versions (page_id, version_no, title, content, content_schema_version, content_hash, content_md, source_revision_no, created_by) VALUES ($1, 1, 'v', '{}', 1, 'h', 'x', 1, $2)")
        .bind(root)
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
    let blocked = sqlx::query("DELETE FROM penfii.doc_versions WHERE page_id = $1")
        .bind(root)
        .execute(&pool)
        .await;
    assert!(
        blocked.is_err(),
        "a Version of a page that is not erased is immutable"
    );
    sqlx::query("UPDATE penfii.doc_pages SET purged_at = now() WHERE id = $1")
        .bind(root)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.doc_versions WHERE page_id = $1")
        .bind(root)
        .execute(&pool)
        .await
        .expect("the Versions of an erased page can be removed");
}
