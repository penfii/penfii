//! Every read made of several statements sees one state, or says why it does not: PostgreSQL gives each statement of an
//! ordinary transaction its own snapshot, so rights checked by one of them can be gone when the next one reads.

use std::path::Path;

use penfii_core::oauth::policy::{self, PolicyDefaults};
use penfii_core::{CoreError, files, invitations};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

use super::World;

/// The functions of `core` that use a pool outside `db::read_snapshot` (take a connection of it, run more than one
/// statement on it, or use it before their snapshot) and are not [`WRITERS`], with the reason. A function that reads
/// what people wrote, or who may see it, does not belong here: give it the snapshot.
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
        "composes reads that each take their own snapshot; only status and person names are read on their own",
    ),
    (
        "automation/runner.rs::hold_tickets",
        "takes row locks, which a read-only transaction refuses",
    ),
    (
        "automation/schedule.rs::occurrences",
        "date arithmetic in the database, no rows",
    ),
    (
        "automation/schedule.rs::targets",
        "composes reads that each take their own snapshot, and reads the candidates and the days of timestamps on their own; the step checks its rights again when it writes",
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
        "composes reads that each take their own snapshot, and reads the candidates and the days of timestamps on their own; the step checks its rights again when it writes",
    ),
    ("collation.rs::require_collation", "a start-up check"),
    (
        "conversation/shared_rights.rs::read",
        "one statement answers; the second connection is for sending the same one again after it failed",
    ),
    (
        "docs/live.rs::handle",
        "an event consumer: it only chooses who hears of a change, and each of them reads again",
    ),
    (
        "docs/place.rs::preview_move",
        "runs the move and rolls it back: it needs the writes and row locks of the move itself",
    ),
    ("doctor.rs::database", "an operator check"),
    ("doctor.rs::mail", "an operator check"),
    ("doctor.rs::push", "an operator check"),
    ("doctor.rs::schema", "an operator check"),
    ("doctor.rs::search", "an operator check"),
    ("doctor.rs::storage", "an operator check"),
    (
        "files/cleanup.rs::handle",
        "calls out of the database between statements",
    ),
    (
        "files/mod.rs::locate_readable",
        "finds which attachments name the file, ids only; each is then located in its own snapshot",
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
    (
        "metrics.rs::sample",
        "one statement: how long its connection took to get is what is measured",
    ),
    (
        "identity/external.rs::admin_identities",
        "an administrator's view of an account's sign-in methods, no content of a space",
    ),
    (
        "identity/mfa.rs::open_secret",
        "opens a sealed secret with the keys it may have",
    ),
    (
        "identity/mfa.rs::sealing_key",
        "the instance key, made on first use",
    ),
    (
        "identity/mfa.rs::totp_step",
        "authentication: it compares a code",
    ),
    (
        "invitations/accept.rs::prepare_acceptance",
        "reads before the slow password hash; the acceptance compares the account again under a lock",
    ),
    ("markdown_migration.rs::run", "an operator migration"),
    (
        "markdown_migration.rs::unmaterialised_pages",
        "an operator migration",
    ),
    (
        "oauth/server.rs::consent_view",
        "writes on first use: it binds the authorization request to the person, then reads it",
    ),
    (
        "search/mod.rs::search",
        "asks OpenSearch between the statements: a snapshot would be held over the network",
    ),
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
    (
        "work/move_project.rs::resolve_key",
        "finds the id of a key; the Ticket itself is read by get_ticket in its own snapshot",
    ),
    (
        "work/work_live.rs::handle_batch",
        "one query for the batch or, when that fails, one for each event on its own",
    ),
    (
        "conversation/reads.rs::get_conversation_read",
        "makes the person's own read position on first use and returns only that",
    ),
    (
        "conversation/reads.rs::get_thread_read",
        "makes the person's own read position on first use and returns only that",
    ),
    (
        "automation/actions.rs::assignee_failure",
        "writes nothing: after a refused command, it reads why the assignee was refused",
    ),
    (
        "automation/actions.rs::create",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "automation/actions.rs::mirror",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "automation/actions.rs::move_ticket",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "automation/actions.rs::notify",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "automation/actions.rs::remove_link",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "automation/actions.rs::send_message",
        "a step of a rule: each command it composes checks the right and writes in its own transaction",
    ),
    (
        "push.rs::send_job",
        "a delivery worker: calls out of the database between statements",
    ),
    (
        "push.rs::send_one",
        "a delivery worker: calls out of the database between statements",
    ),
    (
        "search/drift.rs::count",
        "an operator check: calls out of the database between statements",
    ),
    (
        "search/index.rs::another_document",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/index.rs::backfill",
        "the indexer: no rights of a person, and calls out of the database between statements",
    ),
    (
        "search/index.rs::build",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/index.rs::owner_id",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/index.rs::refresh",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/index.rs::state",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/index.rs::targets",
        "the indexer: no rights of a person, and what it indexes only proposes hits, which the search checks again",
    ),
    (
        "search/verify.rs::build",
        "an operator check: builds the documents as the indexer does, and looks at every difference again",
    ),
    (
        "search/verify.rs::verify_between",
        "an operator check: calls out of the database between statements",
    ),
    (
        "work/mirror.rs::shown_on_board",
        "only whether a placement exists is read before the snapshot, to answer the usual no in one statement",
    ),
];

/// Writers that take the pool without one snapshot: they change rows, so a read-only transaction cannot hold them, and
/// what they return is checked by the write itself. A function that only reads does not belong here.
const WRITERS: &[&str] = &[
    "accounts.rs::operator_set_account_disabled",
    "accounts.rs::set_account_disabled",
    "admin.rs::change_member_role",
    "admin.rs::operator_set_member_role",
    "admin.rs::remove_member",
    "after_restore.rs::run_with",
    "automation/history.rs::retry_run",
    "automation/manual.rs::run_manual",
    "automation/retention.rs::purge",
    "automation/rules.rs::activate_rule",
    "automation/rules.rs::create_rule_keyed",
    "automation/rules.rs::deactivate_rule",
    "automation/rules.rs::delete_rule",
    "automation/rules.rs::duplicate_rule_keyed",
    "automation/rules.rs::enable_rule",
    "automation/rules.rs::reapprove_rule",
    "automation/rules.rs::restore_version_as_draft",
    "automation/rules.rs::sweep_all",
    "automation/rules.rs::sweep_approvals",
    "automation/rules.rs::update_rule",
    "automation/rules.rs::validate_rule",
    "automation/runner.rs::claim",
    "automation/runner.rs::execute",
    "automation/runner.rs::finish",
    "automation/runner.rs::record_committed_steps",
    "automation/runner.rs::run_pending",
    "automation/runner.rs::suspend_rule",
    "automation/runner.rs::work",
    "automation/schedule.rs::one_rule",
    "automation/schedule.rs::queue_occurrence",
    "automation/schedule.rs::run_due",
    "automation/templates.rs::create_from_template_keyed",
    "calendar.rs::put_calendar",
    "conversation/messages.rs::delete_message",
    "conversation/messages.rs::edit_message",
    "conversation/messages.rs::send_message",
    "conversation/messages.rs::set_reaction",
    "conversation/mod.rs::add_channel_member",
    "conversation/mod.rs::create_channel",
    "conversation/mod.rs::create_dm",
    "conversation/mod.rs::join_channel",
    "conversation/mod.rs::leave_channel",
    "conversation/mod.rs::set_channel_member_role",
    "conversation/mod.rs::update_channel",
    "conversation/reads.rs::manual_unread",
    "conversation/reads.rs::update_read",
    "conversation/recovery.rs::recover_manager",
    "directory/mod.rs::seed_dev",
    "docs/attachments.rs::attach_file",
    "docs/backrefs.rs::rebuild_all",
    "docs/comments.rs::create_comment",
    "docs/comments.rs::delete_comment",
    "docs/comments.rs::edit_comment_versioned",
    "docs/create.rs::create_once",
    "docs/delete.rs::delete",
    "docs/edit.rs::patch",
    "docs/history.rs::create_version_keyed",
    "docs/history.rs::restore",
    "docs/history.rs::save_source",
    "docs/home.rs::clear_views",
    "docs/home.rs::delete_view",
    "docs/place.rs::move_to",
    "docs/project_conflicts.rs::repair",
    "docs/records.rs::delete",
    "docs/records.rs::purge_expired",
    "docs/records.rs::purge_page",
    "docs/recovery.rs::recover_manager",
    "docs/sharing.rs::set_access",
    "docs/sharing.rs::set_participants",
    "docs/sharing.rs::set_visibility",
    "docs/templates.rs::create_template",
    "docs/templates.rs::delete_template",
    "docs/templates.rs::update_template",
    "docs/trash.rs::purge",
    "docs/trash.rs::restore",
    "drafts.rs::close_draft",
    "drafts.rs::save_draft",
    "erasure/operator.rs::apply",
    "erasure/operator.rs::scrub",
    "events.rs::fan_out",
    "events.rs::handle_claimed",
    "events.rs::report_batch",
    "events.rs::run_external_consumer",
    "events.rs::run_pg_consumer",
    "events.rs::run_until_idle",
    "events.rs::spawn",
    "files/mod.rs::begin_upload",
    "files/mod.rs::delete_upload",
    "files/mod.rs::finish_upload",
    "files/mod.rs::sweep_unbound",
    "identity/email_change.rs::confirm",
    "identity/email_change.rs::operator_set_email",
    "identity/email_change.rs::request",
    "identity/external.rs::act",
    "identity/external.rs::admin_set_password",
    "identity/external.rs::callback",
    "identity/external.rs::remove_method",
    "identity/external.rs::start",
    "identity/external.rs::sync_providers",
    "identity/mfa.rs::begin_setup",
    "identity/mfa.rs::check_code_for_action",
    "identity/mfa.rs::confirm_setup",
    "identity/mfa.rs::disable",
    "identity/mfa.rs::operator_reset",
    "identity/mfa.rs::regenerate_recovery_codes",
    "identity/mfa.rs::verify_and_spend",
    "identity/mod.rs::audit_lock_reached",
    "identity/mod.rs::authenticate_with",
    "identity/mod.rs::bootstrap",
    "identity/mod.rs::clear_avatar",
    "identity/mod.rs::create_account",
    "identity/mod.rs::login_with_code",
    "identity/mod.rs::logout",
    "identity/mod.rs::set_avatar",
    "identity/mod.rs::update_profile",
    "identity/mod.rs::update_public_profile",
    "identity/reset.rs::confirm",
    "identity/reset.rs::try_process",
    "identity/session.rs::apply_long_session_policy",
    "identity/session.rs::authenticate_session_with",
    "identity/session.rs::end_all_sessions",
    "identity/session.rs::reauth_with_password",
    "identity/session.rs::revoke_other_sessions",
    "identity/session.rs::revoke_session",
    "identity/session.rs::verify_account_password",
    "identity/throttle.rs::reserve",
    "inbox.rs::command",
    "inbox.rs::read_all",
    "invitations/accept.rs::accept_invitation",
    "invitations/accept.rs::accept_prepared",
    "invitations/delivery.rs::deliver",
    "invitations/mod.rs::create_invitation",
    "invitations/mod.rs::reissue_invitation",
    "invitations/mod.rs::revoke_invitation",
    "markdown_migration.rs::convert_table",
    "markdown_migration.rs::drop_legacy_columns",
    "membership.rs::join_workspace_as_operator",
    "membership.rs::operator_add_member",
    "membership.rs::operator_create_member",
    "migrate.rs::run",
    "oauth/client.rs::fetch_within_budget",
    "oauth/client.rs::resolve",
    "oauth/policy.rs::set",
    "oauth/retention.rs::purge",
    "oauth/server.rs::authenticate_bearer",
    "oauth/server.rs::authorization_code_grant",
    "oauth/server.rs::begin_authorization",
    "oauth/server.rs::decide",
    "oauth/server.rs::refresh_grant",
    "oauth/server.rs::register_client",
    "oauth/server.rs::revoke_all_grants",
    "oauth/server.rs::revoke_grant",
    "oauth/server.rs::revoke_token",
    "oauth/server.rs::token",
    "organization/departments.rs::create_department_keyed",
    "organization/departments.rs::delete_department",
    "organization/departments.rs::place_team",
    "organization/departments.rs::update_department_with",
    "organization/mod.rs::create_project_keyed",
    "organization/mod.rs::create_workspace",
    "organization/mod.rs::update_project_estimate_unit",
    "organization/mod.rs::update_workspace",
    "personal.rs::add_favorite",
    "personal.rs::add_later",
    "personal.rs::add_pin",
    "personal.rs::create_folder",
    "personal.rs::delete_folder",
    "personal.rs::move_favorite",
    "personal.rs::move_pin",
    "personal.rs::order_favorites",
    "personal.rs::order_folders",
    "personal.rs::remove_favorite",
    "personal.rs::remove_pin",
    "personal.rs::set_designation",
    "personal.rs::update_later",
    "planning/dependencies.rs::add_dependency",
    "planning/dependencies.rs::remove_dependency",
    "planning/dependencies.rs::set_waiver",
    "planning/milestones.rs::create_milestone",
    "planning/milestones.rs::delete_milestone",
    "planning/milestones.rs::set_milestones",
    "planning/milestones.rs::update_milestone",
    "planning/sprint_archive.rs::cancel_archive",
    "planning/sprint_archive.rs::reschedule_archive",
    "planning/sprint_archive.rs::run_due_notices",
    "planning/sprints.rs::assign_sprint",
    "planning/sprints.rs::create_sprint",
    "planning/sprints.rs::delete_sprint",
    "planning/sprints.rs::sprint_command",
    "planning/sprints.rs::update_sprint",
    "planning/views.rs::create_view",
    "planning/views.rs::delete_view",
    "planning/views.rs::update_view",
    "preferences.rs::save",
    "preferences.rs::set_mute",
    "project_access.rs::link_team",
    "project_access.rs::recover_admin",
    "project_access.rs::remove_grant",
    "project_access.rs::set_grant",
    "project_access.rs::set_team_participation",
    "project_access.rs::unlink_team",
    "push.rs::subscribe",
    "recent.rs::clear",
    "recent.rs::record",
    "recent.rs::remove",
    "recent.rs::sweep",
    "recent.rs::update_settings",
    "reminders.rs::cancel",
    "reminders.rs::fire_due",
    "reminders.rs::set",
    "retention.rs::purge",
    "scope.rs::bulk_change",
    "scope.rs::change_one",
    "scope.rs::apply",
    "scope.rs::recorded_item",
    "scope.rs::record_result",
    "short_text_migration.rs::run",
    "space_lifecycle.rs::channel_command",
    "space_lifecycle.rs::project_command",
    "space_purge/purge.rs::purge",
    "space_purge/sweep.rs::run_one",
    "space_purge/sweep.rs::set_trash_settings",
    "space_purge/sweep.rs::sweep",
    "teams/mod.rs::add_team_member",
    "teams/mod.rs::create_team_keyed",
    "teams/mod.rs::remove_team_member_reporting",
    "teams/mod.rs::set_team_archived",
    "teams/mod.rs::update_team",
    "transfers.rs::issue_download",
    "transfers.rs::issue_upload",
    "watch.rs::set",
    "webhooks.rs::create_webhook",
    "webhooks.rs::post_webhook",
    "webhooks.rs::revoke_webhook",
    "webhooks.rs::rotate_webhook",
    "webhooks.rs::sweep_receipts",
    "work/board.rs::create_project_label_keyed",
    "work/comments.rs::create_comment",
    "work/comments.rs::delete_comment_reporting",
    "work/comments.rs::edit_comment_versioned",
    "work/copy.rs::copy_ticket",
    "work/label_groups.rs::create_group",
    "work/label_groups.rs::delete_group",
    "work/label_groups.rs::move_label",
    "work/label_groups.rs::update_group",
    "work/mirror.rs::add_mirror",
    "work/mirror.rs::place_mirror",
    "work/mirror.rs::remove_mirror",
    "work/move_project.rs::move_to_project",
    "work/restore.rs::restore_ticket",
    "work/states.rs::create_state_keyed",
    "work/states.rs::delete_state",
    "work/states.rs::update_state",
    "work/templates.rs::create_template",
    "work/templates.rs::delete_template",
    "work/templates.rs::update_template",
    "work/ticket_fields.rs::put",
    "work/ticket_files.rs::attach_body",
    "work/ticket_files.rs::detach_body",
    "work/ticket_lifecycle.rs::archive_ticket_checked",
    "work/ticket_lifecycle.rs::purge_expired",
    "work/ticket_lifecycle.rs::purge_ticket",
    "work/ticket_lifecycle.rs::restore_from_trash",
    "work/ticket_lifecycle.rs::trash_ticket",
    "work/ticket_lifecycle.rs::unarchive_ticket",
    "work/ticket_watchers.rs::add",
    "work/ticket_watchers.rs::remove",
    "work/tickets.rs::create_ticket",
    "work/tickets.rs::move_ticket_with",
    "work/tickets.rs::transition_ticket",
    "work/tickets.rs::update_ticket",
    "work/workflow_definition.rs::apply",
    "work/workflow_definition.rs::delete_draft",
    "work/workflow_definition.rs::save_draft",
];

fn word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The names the signature gives its pool, and `pool` itself, which an `Option` is bound to where it is opened.
fn pool_names(head: &str) -> Vec<&str> {
    let head = head.split("->").next().unwrap();
    let head = head.split("->").next().unwrap();
    let mut names: Vec<&str> = head
        .match_indices("PgPool")
        .filter_map(|(at, _)| {
            // `&PgPool`, `&'a sqlx::PgPool`, `Option<&PgPool>`: the name stands before the last single colon.
            let before = head[..at].trim_end_matches("sqlx::");
            let before = before[..before.rfind(':')?].trim_end();
            let start = before.rfind(|c| !word(c)).map_or(0, |i| i + 1);
            Some(&before[start..])
        })
        .collect();
    if head.contains("PgPool") && !names.contains(&"pool") {
        names.push("pool");
    }
    names
}

/// How often `code` hands a pool on or calls it: a parameter by its name, or a `.pool` of a struct.
fn pool_uses(code: &str, names: &[&str]) -> usize {
    let passed = |at: usize, len: usize| {
        let before = code[..at].trim_end().chars().next_back();
        let after = code[at + len..].chars().next();
        matches!(before, Some('(' | ',' | '&' | '='))
            && matches!(after, Some(')' | ',' | '.' | '?'))
    };
    let parameters: usize = names
        .iter()
        .map(|name| {
            code.match_indices(name)
                .filter(|(at, _)| passed(*at, name.len()))
                .count()
        })
        .sum();
    let fields = code
        .match_indices(".pool")
        .filter(|(at, _)| !code[at + 5..].starts_with(word))
        .count();
    parameters + fields
}

/// Whether `code` takes a connection or a transaction from a pool.
fn takes_from_pool(code: &str, names: &[&str]) -> bool {
    [".pool.acquire(", ".pool.begin("]
        .iter()
        .any(|call| code.contains(call))
        || names.iter().any(|name| {
            [
                format!("{name}.acquire("),
                format!("{name}.begin("),
                format!("acquire({name})"),
                format!("begin({name})"),
            ]
            .iter()
            .any(|call| code.contains(call.as_str()))
        })
}

/// The `file::function` of every function in `dir` that uses a pool and composes statements without a commit or a
/// snapshot: a connection of its own, more than one use of the pool, or a use besides the one its snapshot is taken
/// from. It reads the text: a function ends at the first closing brace in the column its `fn` starts in.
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
            // `pub`, `pub(crate)`, `pub(in crate::work)`.
            let code = match code.strip_prefix("pub(") {
                Some(rest) => rest.split_once(") ").map_or(code, |(_, rest)| rest),
                None => code.strip_prefix("pub ").unwrap_or(code),
            };
            let Some(name) = code
                .strip_prefix("async fn ")
                .or_else(|| code.strip_prefix("fn "))
            else {
                continue;
            };
            let name: String = name.chars().take_while(|c| word(*c)).collect();
            let end = format!("{indent}}}");
            let Some(length) = lines[start..].iter().position(|line| *line == end) else {
                continue;
            };
            let body: String = lines[start..start + length]
                .iter()
                .map(|line| line.split("//").next().unwrap().trim())
                .collect();
            let (head, code) = body.split_once('{').unwrap_or((&body, ""));
            let pools = pool_names(head);
            let relative = path.strip_prefix(root).unwrap().to_str().unwrap();
            let snapshot = code
                .split_once("read_snapshot(")
                .or_else(|| code.split_once("REPEATABLE READ"));
            if let Some((before, after)) = snapshot {
                // The snapshot holds its connection to the end of the function: taking another one from the pool there
                // can leave every connection waiting for a second.
                if pool_uses(after, &pools) > 0
                    || after.split(|c| !word(c)).any(|w| pools.contains(&w))
                {
                    holding.insert(format!("{relative}::{name}"));
                }
                // Anything on the pool before it was read in another state.
                if pool_uses(before, &pools) > 1 {
                    found.insert(format!("{relative}::{name}"));
                }
            } else if takes_from_pool(code, &pools) || pool_uses(code, &pools) > 1 {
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
        .chain(WRITERS.iter().map(|name| (*name).to_owned()))
        .collect();
    let unnamed: Vec<_> = found.difference(&named).collect();
    assert!(
        unnamed.is_empty(),
        "read these with db::read_snapshot; only a writer goes to WRITERS, and another to NOT_ONE_SNAPSHOT with the reason: {unnamed:?}"
    );
    let gone: Vec<_> = named.difference(&found).collect();
    assert!(
        gone.is_empty(),
        "remove them from WRITERS or NOT_ONE_SNAPSHOT: {gone:?}"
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
