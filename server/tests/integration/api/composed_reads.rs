//! Every read made of several statements sees one state, or says why it does not: PostgreSQL gives each statement of an
//! ordinary transaction its own snapshot, so rights checked by one of them can be gone when the next one reads.

use std::path::Path;

use penfii_core::oauth::policy::{self, PolicyDefaults};
use penfii_core::{CoreError, files, invitations};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

use super::World;

/// The functions of `core` that take the pool without `db::read_snapshot` and either take a connection they never
/// commit on or run more than one statement on the pool itself, with the reason. A function that reads what people wrote, or who may see it, does not belong
/// here: give it the snapshot. A writer stands here when it leaves its statements to commit one by one, or commits
/// in a function it calls.
const NOT_ONE_SNAPSHOT: &[(&str, &str)] = &[
    (
        "work/ticket_lifecycle.rs::spawn_trash_sweeper",
        "a background loop: each pass is its own work",
    ),
    (
        "automation/schedule.rs::spawn",
        "a background loop: each pass is its own work",
    ),
    (
        "automation/history.rs::preview",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("automation/history.rs::retry_run", "writes"),
    ("automation/manual.rs::run_manual", "writes"),
    ("automation/rules.rs::sweep_all", "writes"),
    ("automation/runner.rs::execute", "writes"),
    (
        "automation/runner.rs::hold_tickets",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("automation/runner.rs::run_pending", "writes"),
    ("automation/runner.rs::work", "writes"),
    (
        "automation/schedule.rs::occurrences",
        "date arithmetic in the database, no rows",
    ),
    ("automation/schedule.rs::one_rule", "writes"),
    ("automation/schedule.rs::queue_occurrence", "writes"),
    ("automation/schedule.rs::run_due", "writes"),
    (
        "automation/schedule.rs::targets",
        "calls out of the database between statements",
    ),
    (
        "automation/templates.rs::create_from_template_keyed",
        "writes",
    ),
    (
        "automation/views.rs::load_sets",
        "composes reads that each take their own snapshot; the step checks its rights again when it writes",
    ),
    (
        "automation/views.rs::load_ticket",
        "composes reads that each take their own snapshot; the step checks its rights again when it writes",
    ),
    (
        "automation/views.rs::mirror_set",
        "composes reads that each take their own snapshot; the step checks its rights again when it writes",
    ),
    (
        "automation/views.rs::run_search",
        "calls out of the database between statements",
    ),
    ("collation.rs::require_collation", "a start-up check"),
    (
        "docs/delete.rs::trash_preview",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("docs/home.rs::clear_views", "writes"),
    ("docs/home.rs::delete_view", "writes"),
    (
        "docs/live.rs::handle",
        "an event consumer: it only chooses who hears of a change, and each of them reads again",
    ),
    (
        "docs/place.rs::preview_move",
        "runs the move and rolls it back: it needs the writes and row locks of the move itself",
    ),
    (
        "docs/trash.rs::purge_preview",
        "takes row locks, which a read-only transaction refuses",
    ),
    (
        "docs/trash.rs::restore_places",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("doctor.rs::database", "an operator check"),
    ("doctor.rs::mail", "an operator check"),
    ("doctor.rs::push", "an operator check"),
    ("doctor.rs::schema", "an operator check"),
    ("doctor.rs::search", "an operator check"),
    ("doctor.rs::storage", "an operator check"),
    ("events.rs::handle_claimed", "writes"),
    ("events.rs::report_batch", "writes"),
    ("events.rs::run_external_consumer", "writes"),
    ("events.rs::run_until_idle", "writes"),
    ("events.rs::spawn", "writes"),
    (
        "files/cleanup.rs::handle",
        "calls out of the database between statements",
    ),
    (
        "files/mod.rs::locate_readable",
        "takes row locks, which a read-only transaction refuses",
    ),
    (
        "files/usage.rs::server_storage",
        "operator counts of the whole server, no rights",
    ),
    (
        "files/verify.rs::references",
        "an operator check over every file",
    ),
    (
        "files/verify.rs::verify_with",
        "calls out of the database between statements",
    ),
    (
        "health.rs::read",
        "the health check: statements about the server, no rights and nobody's content",
    ),
    ("identity/email_change.rs::request", "writes"),
    ("identity/external.rs::act", "writes"),
    (
        "identity/external.rs::admin_identities",
        "an administrator's view of an account's sign-in methods, no content of a space",
    ),
    ("identity/external.rs::callback", "writes"),
    ("identity/external.rs::start", "writes"),
    ("identity/external.rs::sync_providers", "writes"),
    ("identity/mfa.rs::begin_setup", "writes"),
    ("identity/mfa.rs::check_code_for_action", "writes"),
    ("identity/mfa.rs::confirm_setup", "writes"),
    ("identity/mfa.rs::disable", "writes"),
    (
        "identity/mfa.rs::open_secret",
        "opens a sealed secret with the keys it may have",
    ),
    ("identity/mfa.rs::operator_reset", "writes"),
    ("identity/mfa.rs::regenerate_recovery_codes", "writes"),
    (
        "identity/mfa.rs::sealing_key",
        "the instance key, made on first use",
    ),
    (
        "identity/mfa.rs::totp_step",
        "authentication: it compares a code",
    ),
    ("identity/mfa.rs::verify_and_spend", "writes"),
    ("identity/mod.rs::audit_lock_reached", "writes"),
    ("identity/mod.rs::authenticate_with", "writes"),
    ("identity/mod.rs::login_with_code", "writes"),
    ("identity/mod.rs::set_avatar", "writes"),
    ("identity/mod.rs::update_profile", "writes"),
    ("identity/mod.rs::update_public_profile", "writes"),
    ("identity/reset.rs::try_process", "writes"),
    ("identity/session.rs::apply_long_session_policy", "writes"),
    ("identity/session.rs::authenticate_session_with", "writes"),
    ("identity/session.rs::reauth_with_password", "writes"),
    ("identity/session.rs::verify_account_password", "writes"),
    ("inbox.rs::read_all", "writes"),
    ("invitations/accept.rs::accept_invitation", "writes"),
    (
        "invitations/accept.rs::prepare_acceptance",
        "calls out of the database between statements",
    ),
    ("invitations/delivery.rs::deliver", "writes"),
    ("markdown_migration.rs::run", "an operator migration"),
    (
        "markdown_migration.rs::unmaterialised_pages",
        "an operator migration",
    ),
    ("migrate.rs::run", "writes"),
    ("oauth/client.rs::fetch_within_budget", "writes"),
    ("oauth/client.rs::resolve", "writes"),
    ("oauth/policy.rs::set", "writes"),
    ("oauth/retention.rs::purge", "writes"),
    ("oauth/server.rs::authenticate_bearer", "writes"),
    ("oauth/server.rs::begin_authorization", "writes"),
    (
        "oauth/server.rs::consent_view",
        "writes on first use: it binds the authorization request to the person, then reads it",
    ),
    ("oauth/server.rs::decide", "writes"),
    ("oauth/server.rs::register_client", "writes"),
    ("oauth/server.rs::revoke_token", "writes"),
    ("oauth/server.rs::token", "writes"),
    ("recent.rs::clear", "writes"),
    ("recent.rs::remove", "writes"),
    ("recent.rs::sweep", "writes"),
    ("retention.rs::purge", "writes"),
    ("scope.rs::bulk_change", "writes"),
    ("scope.rs::change_one", "writes"),
    (
        "search/results.rs::display",
        "calls out of the database between statements",
    ),
    (
        "search/mod.rs::search",
        "asks OpenSearch between the statements: a snapshot would be held over the network",
    ),
    (
        "search/results.rs::visible_candidates",
        "calls out of the database between statements",
    ),
    (
        "space_lifecycle.rs::channel_state",
        "takes row locks, which a read-only transaction refuses",
    ),
    (
        "space_lifecycle.rs::join_guide",
        "calls out of the database between statements",
    ),
    (
        "space_purge/impact.rs::impact",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("space_purge/sweep.rs::sweep", "writes"),
    (
        "transfers.rs::load",
        "authentication of a transfer address; the transfer checks the right again",
    ),
    (
        "transfers.rs::open_upload",
        "authentication, then one row of the file",
    ),
    (
        "webhooks.rs::authenticate",
        "authentication: it compares a secret",
    ),
    ("webhooks.rs::post_webhook", "writes"),
    ("webhooks.rs::sweep_receipts", "writes"),
    (
        "work/move_project.rs::resolve_key",
        "finds the id of a key; the Ticket itself is read by get_ticket in its own snapshot",
    ),
    (
        "work/work_live.rs::handle_batch",
        "one query for the batch or, when that fails, one for each event on its own",
    ),
    (
        "work/transition_options.rs::transition_options",
        "takes row locks, which a read-only transaction refuses",
    ),
    ("work/workflow_definition.rs::apply", "writes"),
    (
        "work/workflow_definition.rs::validate",
        "takes row locks, which a read-only transaction refuses",
    ),
];

/// The `file::function` of every function in `dir` that takes the pool and composes statements without a commit or a
/// snapshot. It reads the text: a function ends at the first closing brace in the column its `fn` starts in.
fn composed(
    root: &Path,
    dir: &Path,
    found: &mut std::collections::BTreeSet<String>,
    holding: &mut std::collections::BTreeSet<String>,
) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            composed(root, &path, found, holding);
            continue;
        }
        if path.extension().is_none_or(|extension| extension != "rs") {
            continue;
        }
        let file =
            super::access_notices::without_test_modules(&std::fs::read_to_string(&path).unwrap());
        let lines: Vec<&str> = file.lines().collect();
        for (start, line) in lines.iter().enumerate() {
            let code = line.trim_start();
            let indent = &line[..line.len() - code.len()];
            let code = code
                .strip_prefix("pub(crate) ")
                .or_else(|| code.strip_prefix("pub(super) "));
            let code = code.unwrap_or_else(|| line.trim_start());
            let code = code.strip_prefix("pub ").unwrap_or(code);
            let Some(name) = code
                .strip_prefix("async fn ")
                .or_else(|| code.strip_prefix("fn "))
            else {
                continue;
            };
            let name: String = name
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            let end = format!("{indent}}}");
            let Some(length) = lines[start..].iter().position(|line| *line == end) else {
                continue;
            };
            let body: String = lines[start..start + length]
                .iter()
                .map(|line| line.split("//").next().unwrap().trim())
                .collect();
            let head = body.split('{').next().unwrap();
            if !head.contains("PgPool") {
                continue;
            }
            // The snapshot holds its connection to the end of the function: taking another one from the pool there
            // can leave every connection waiting for a second.
            if let Some((_, after)) = body.split_once("read_snapshot(") {
                if after
                    .split(|c: char| !(c.is_alphanumeric() || c == '_'))
                    .any(|word| word == "pool")
                {
                    let relative = path.strip_prefix(root).unwrap().to_str().unwrap();
                    holding.insert(format!("{relative}::{name}"));
                }
                continue;
            }
            let takes = body.contains("pool.acquire()") || body.contains("pool.begin()");
            let on_the_pool = ["(pool)", "(pool,", "(&pool)", "(&pool,"]
                .iter()
                .map(|call| body.matches(call).count())
                .sum::<usize>();
            // A commit ends the transaction a function began; statements it runs on the pool are still each their own.
            if (takes && !body.contains("commit()")) || on_the_pool > 1 {
                let relative = path.strip_prefix(root).unwrap().to_str().unwrap();
                found.insert(format!("{relative}::{name}"));
            }
        }
    }
}

#[test]
fn every_composed_read_sees_one_state_or_says_why_not() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../crates/core/src");
    let mut found = std::collections::BTreeSet::new();
    let mut holding = std::collections::BTreeSet::new();
    composed(&root, &root, &mut found, &mut holding);
    assert!(
        holding.is_empty(),
        "these use the pool while their snapshot holds a connection of it; read on the snapshot: {holding:?}"
    );
    let named: std::collections::BTreeSet<String> = NOT_ONE_SNAPSHOT
        .iter()
        .map(|(name, _)| (*name).to_owned())
        .collect();
    let unnamed: Vec<_> = found.difference(&named).collect();
    assert!(
        unnamed.is_empty(),
        "read these with db::read_snapshot, or name them in NOT_ONE_SNAPSHOT with the reason: {unnamed:?}"
    );
    let gone: Vec<_> = named.difference(&found).collect();
    assert!(
        gone.is_empty(),
        "remove them from NOT_ONE_SNAPSHOT: {gone:?}"
    );
}

/// With every connection in use, a read that held one and asked for a second would wait for itself.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_read_with_a_snapshot_needs_no_second_connection(pool: PgPool) {
    let world = &World::new(pool).await;
    let one = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .connect_with((*world.pool.connect_options()).clone())
        .await
        .unwrap();
    let (owner, workspace) = (world.owner_id, world.workspace_id);

    let got = policy::get(&one, PolicyDefaults::standard(), owner, workspace).await;
    assert!(got.is_ok(), "{got:?}");
    let role = invitations::invitation_role(&one, owner, workspace, Uuid::new_v4()).await;
    assert!(matches!(role, Ok(None)), "{role:?}");
    // A file in no Doc or Ticket, so it is looked up as the person's own; there is none with this id.
    let located = files::locate_owned(&one, owner, Uuid::new_v4()).await;
    assert!(
        matches!(located, Err(CoreError::NotFound)),
        "{:?}",
        located.err()
    );
}
