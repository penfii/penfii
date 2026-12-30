//! `migrate` and `db-provision`, the commands that change the database itself, with their own credentials, and
//! `after-restore`, the step a restored one needs.

use super::{DRY_RUN_NOTE, explain, fail};
use penfii_core::{apply_migrations, connect};
use sqlx::Connection;

pub(crate) fn print_markdown_report(report: &penfii_core::markdown_migration::Report) {
    for (table, count) in &report.converted {
        println!("markdown: {table}: {count} converted");
    }
    for (kind, count) in &report.losses {
        println!("markdown: expression not kept: {kind} x{count}");
    }
    if !report.unmaterialised_pages.is_empty() {
        eprintln!(
            "markdown: {} pages have co-editing changes that were never saved to the page; nothing was converted. Open each once in v0.5.4 so it saves, or inspect with v0.5.4's `docs-collab-status`: {}",
            report.unmaterialised_pages.len(),
            report.unmaterialised_pages.join(", ")
        );
    }
    if !report.failures.is_empty() {
        eprintln!(
            "markdown: {} rows could not be converted (first 200):",
            report.failures.len()
        );
        for failure in report.failures.iter().take(200) {
            eprintln!("  {} {}: {}", failure.table, failure.key, failure.reason);
        }
    }
}

/// The last step of the Markdown release, after a complete conversion: the Doc and Ticket back-references are rebuilt from
/// the Markdown, then the old JSON columns are dropped (nothing is dropped while any row still lacks its Markdown). A
/// repeated run finds nothing to do.
async fn finish_markdown_release(pool: &sqlx::PgPool) {
    use penfii_core::markdown_migration::{Dropped, drop_legacy_columns, legacy_columns_present};
    let present = legacy_columns_present(pool)
        .await
        .unwrap_or_else(|error| fail(format!("migrate: {error}")));
    if present {
        let sources = penfii_core::docs::backrefs::rebuild_all(pool)
            .await
            .unwrap_or_else(|error| fail(format!("migrate: back-references: {error:?}")));
        println!("markdown: back-references rebuilt from {sources} Docs and Tickets");
    }
    match drop_legacy_columns(pool)
        .await
        .unwrap_or_else(|error| fail(format!("migrate: dropping the old columns: {error}")))
    {
        Dropped::Done => println!("markdown: the old JSON body columns are dropped"),
        Dropped::AlreadyDone => {}
        Dropped::Refused(missing) => {
            for (table, rows) in missing {
                eprintln!("markdown: {table}: {rows} rows still have no Markdown");
            }
            fail("migrate: the old columns were not dropped; run `admin-cli migrate` again");
        }
    }
}

/// `admin-cli migrate`: the migration credential applies the pending migrations.
pub(crate) async fn run_migrate() {
    let Some(url) = penfii_core::migration_url_from_env() else {
        fail("PENFII_MIGRATION_DATABASE_URL is required (the owner role's connection string)");
    };
    let pool = connect(&url)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    let run = apply_migrations(&pool)
        .await
        .unwrap_or_else(|error| fail(format!("migrate: {error}")));
    if run.consolidated_split_0003 {
        println!(
            "migration history: the pre-release split migrations 0003-0007 are now recorded as the \
             consolidated 0003 (nothing was applied again)"
        );
    }
    if run.consolidated_split_0004 {
        println!(
            "migration history: the pre-release split migrations 0004-0005 are now recorded as the \
             consolidated 0004 (nothing was applied again)"
        );
    }
    if run.consolidated_split_0009 {
        println!(
            "migration history: the pre-release split migrations 0009-0010 are now recorded as the \
             consolidated 0009 (nothing was applied again)"
        );
    }
    penfii_core::protect_history(&pool)
        .await
        .unwrap_or_else(|error| fail(format!("migrate: {error}")));
    // The data step of the Markdown release: bodies stored as JSON get their Markdown (batched, repeatable). A body
    // that cannot be converted stops the release here, and the service refuses to start on it.
    let report =
        penfii_core::markdown_migration::run(&pool, &penfii_core::markdown_migration::Legacy, 500)
            .await
            .unwrap_or_else(|error| fail(format!("migrate: markdown conversion: {error}")));
    print_markdown_report(&report);
    if !report.is_clean() {
        fail(
            "migrate: the Markdown conversion is incomplete; fix the rows above and run `admin-cli migrate` again",
        );
    }
    finish_markdown_release(&pool).await;
    // The short text fields that were plain text become Markdown without changing what they show (one time, resumable).
    let short =
        penfii_core::short_text_migration::run(&pool, penfii_core::short_text_migration::BATCH)
            .await
            .unwrap_or_else(|error| fail(format!("migrate: short text fields: {error}")));
    for (step, rows) in short.rewritten {
        println!("markdown: {step}: {rows} rows written as literal Markdown");
    }
    let (count, latest): (i64, Option<i64>) =
        sqlx::query_as("SELECT count(*), max(version) FROM penfii._sqlx_migrations WHERE success")
            .fetch_one(&pool)
            .await
            .unwrap_or_else(|error| fail(format!("migrate: {error}")));
    println!(
        "schema is current: {count} migrations applied, the latest is {}",
        latest.unwrap_or(0)
    );
}

/// `admin-cli db-provision`.
pub(crate) async fn run_db_provision(owner_role: String, runtime_role: String) {
    let url = std::env::var("PENFII_PROVISION_DATABASE_URL").unwrap_or_else(|_| {
        fail("PENFII_PROVISION_DATABASE_URL is required (a privileged connection string)")
    });
    let password = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let plan = penfii_core::provision::Provision {
        owner_role,
        owner_password: password("PENFII_DB_OWNER_PASSWORD"),
        runtime_role,
        runtime_password: password("PENFII_DB_RUNTIME_PASSWORD"),
    };
    let options: sqlx::postgres::PgConnectOptions = url.parse().unwrap_or_else(|_| {
        fail("PENFII_PROVISION_DATABASE_URL is not a PostgreSQL connection string")
    });
    let mut conn = sqlx::PgConnection::connect_with(&options)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    // Before anything else writes: an index built with other sorting rules must be rebuilt first. `template1` too,
    // or PostgreSQL refuses to create databases from it.
    let database: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&mut conn)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    conn.close()
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    let mut databases = vec![database.as_str()];
    databases.extend(
        ["postgres", "template1"]
            .into_iter()
            .filter(|name| *name != database),
    );
    let reindexed = penfii_core::collation::reindex_changed(&options, &databases)
        .await
        .unwrap_or_else(|error| fail(format!("db-provision: {error}")));
    for done in reindexed {
        println!(
            "collation: {} {} -> {}, reindexed in {}s",
            done.database, done.old, done.new, done.seconds
        );
    }
    let mut conn = sqlx::PgConnection::connect_with(&options)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    match penfii_core::provision::provision(&mut conn, &plan).await {
        Ok(done) => {
            println!(
                "database {}: owner role {} ({}), runtime role {} ({})",
                done.database,
                plan.owner_role,
                if done.owner_created {
                    "created"
                } else {
                    "exists, left as it is"
                },
                plan.runtime_role,
                if done.runtime_created {
                    "created"
                } else {
                    "updated"
                },
            );
        }
        Err(error) => fail(format!("db-provision: {error}")),
    }
}

pub(crate) async fn after_restore(pool: &sqlx::PgPool, apply: bool) {
    let counted = penfii_core::after_restore::run(pool, apply)
        .await
        .unwrap_or_else(|error| fail(format!("after-restore: {}", explain(&error))));
    for (counter, rows) in counted {
        println!("{counter}: {rows}");
    }
    if apply {
        println!("moved on; the search index follows with `search-reindex`");
    } else {
        println!("{DRY_RUN_NOTE}");
    }
}
