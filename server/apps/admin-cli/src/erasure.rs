//! The commands about erased content: `scrub-erased` and `erasures apply`, with the schema owner's credential.

use super::{explain, fail};
use penfii_core::{connect, require_current_schema};
use sqlx::PgPool;

/// The schema owner's connection, for the commands that change old audit entries.
async fn open_as_owner() -> PgPool {
    let Some(url) = penfii_core::migration_url_from_env() else {
        fail("PENFII_MIGRATION_DATABASE_URL is required (the owner role's connection string)");
    };
    let pool = connect(&url)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    require_current_schema(&pool)
        .await
        .unwrap_or_else(|error| fail(format!("schema: {error}")));
    pool
}

pub(crate) const DRY_RUN_NOTE: &str =
    "dry run: nothing was changed; run again with --apply to make these changes";

/// `admin-cli scrub-erased`.
pub(crate) async fn run_scrub_erased(apply: bool, json: bool) {
    let pool = open_as_owner().await;
    let done = penfii_core::erasure::operator::scrub(&pool, apply)
        .await
        .unwrap_or_else(|error| fail(format!("scrub-erased: {}", explain(&error))));
    if json {
        println!("{}", done.to_json());
        return;
    }
    for class in penfii_core::erasure::operator::SCRUBBED {
        let counts = done.left_behind.get(class);
        let total: u64 = counts.map_or(0, |c| c.values().sum());
        println!("{class}: {total}");
        for (kind, rows) in counts.into_iter().flatten() {
            println!("  {kind}: {rows}");
        }
    }
    if !apply {
        println!("{DRY_RUN_NOTE}");
    }
}

/// `admin-cli erasures apply`. Exits with 1 when something had to be left.
pub(crate) async fn run_erasures_apply(file: std::path::PathBuf, apply: bool, json: bool) {
    let list = std::fs::read_to_string(&file)
        .unwrap_or_else(|error| fail(format!("{}: {error}", file.display())));
    let pool = open_as_owner().await;
    let done = penfii_core::erasure::operator::apply(&pool, &list, apply)
        .await
        .unwrap_or_else(|error| fail(format!("erasures apply: {}", explain(&error))));
    if json {
        println!("{}", done.to_json());
    } else {
        for (kind, counts) in &done.kinds {
            for (outcome, count) in counts {
                println!("{kind} {outcome}: {count}");
            }
        }
        if done.kinds.is_empty() {
            println!("the list is empty");
        }
        if !apply {
            println!("{DRY_RUN_NOTE}");
        }
    }
    if !done.held.is_empty() {
        for held in &done.holding {
            let key = held.key.as_deref().map(|key| format!(" ({key})"));
            eprintln!(
                "project {} still holds {} {}{}, which the list does not name",
                held.project_id,
                held.kind,
                held.id,
                key.unwrap_or_default()
            );
        }
        let ids: Vec<String> = done.held.iter().map(ToString::to_string).collect();
        fail(format!(
            "not erased: {}. A Project is held while it has something the list does not name (move that out or delete it in the web app), a private channel while Tickets are bound to it (move or delete those). Keep the service closed to others and run this again until nothing is held",
            ids.join(", ")
        ));
    }
}
