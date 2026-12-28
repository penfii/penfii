//! A change of who may write or manage something is told to the browsers of the people it concerns (PFI-201): they hold
//! answers as current for minutes, and read them again only when their user socket says so. Each test changes the right
//! through the API as the owner and listens on the user socket of the person concerned.
//!
//! An `Access` notice closes that socket (close code 1000); a `Space` notice is a `space.changed` frame. An Inbox notice
//! sent after the command is the sentinel: the command publishes before it answers, so whatever it sends comes first.

use super::board_realtime::{Live, Ws, next_frame, open_user};
use super::inbox::member;
use super::{World, call, new_project, workspace};
use axum::http::StatusCode;
use penfii_core::ChangeNotice;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// One command of the owner, who is never the person listening.
async fn run(world: &World, live: &Live, method: &str, path: &str, body: Option<Value>) -> Value {
    let (status, value, _) = call(
        &live.app,
        method,
        path,
        Some(&world.owner_cookie),
        None,
        body,
    )
    .await;
    assert!(status.is_success(), "{method} {path}: {status} {value}");
    value
}

fn sentinel(live: &Live, person: Uuid) {
    live.changes
        .send(ChangeNotice::Inbox { user_id: person })
        .unwrap();
}

/// The person's socket was closed for a change of access, and a `Space` notice was published for them as well.
async fn assert_access_told(
    live: &Live,
    sent: &mut tokio::sync::broadcast::Receiver<ChangeNotice>,
    ws: &mut Ws,
    person: Uuid,
    what: &str,
) {
    sentinel(live, person);
    let first = next_frame(ws).await;
    assert!(
        first.is_none(),
        "{what}: the socket closes first: {first:?}"
    );
    let mut space = false;
    while let Ok(notice) = sent.try_recv() {
        space |= matches!(notice, ChangeNotice::Space { user_id } if user_id == person);
    }
    assert!(space, "{what}: a Space notice as well");
}

async fn assert_not_told(live: &Live, ws: &mut Ws, person: Uuid, what: &str) {
    sentinel(live, person);
    let first = next_frame(ws).await.map(|frame| frame["type"].clone());
    assert_eq!(first, Some(json!("inbox.changed")), "{what}: nothing");
}

async fn new_team(world: &World, live: &Live, ws: Uuid) -> String {
    let team = run(
        world,
        live,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        Some(json!({"name": "Crew", "members": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    team["id"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_given_a_project_role_or_another_one_tells_its_people(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = &Live::start(world, 256).await;
    let ws = workspace(world, &format!("notice-{}", Uuid::new_v4())).await;
    let (person, cookie) = member(world, ws, "inteam").await;
    let (outsider, outside_cookie) = member(world, ws, "outsider").await;
    let (project, _) = new_project(world, ws, "ntc").await;
    let team = new_team(world, live, ws).await;
    run(
        world,
        live,
        "PUT",
        &format!("/v1/workspaces/{ws}/teams/{team}/members/{person}"),
        Some(json!({"role": "MEMBER"})),
    )
    .await;
    run(
        world,
        live,
        "PUT",
        &format!("/v1/projects/{project}/teams/{team}"),
        None,
    )
    .await;
    let path = &format!("/v1/projects/{project}/teams/{team}/participation");
    let mut bystander = open_user(live, &outside_cookie).await;
    for (what, role, changed) in [
        ("given", json!("EDITOR"), true),
        ("lowered EDITOR to VIEWER", json!("VIEWER"), true),
        ("the same role", json!("VIEWER"), false),
        ("raised", json!("ADMIN"), true),
        ("ended", json!(null), true),
        ("none again", json!(null), false),
    ] {
        let mut socket = open_user(live, &cookie).await;
        let mut sent = live.changes.subscribe();
        run(world, live, "PUT", path, Some(json!({"role": role}))).await;
        if changed {
            assert_access_told(live, &mut sent, &mut socket, person, what).await;
        } else {
            assert_not_told(live, &mut socket, person, what).await;
        }
    }
    assert_not_told(live, &mut bystander, outsider, "outside the Team").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_designation_tells_the_person(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = &Live::start(world, 256).await;
    let ws = workspace(world, &format!("notice-{}", Uuid::new_v4())).await;
    let (person, cookie) = member(world, ws, "editor").await;
    let (project, _) = new_project(world, ws, "ntc").await;
    run(
        world,
        live,
        "PUT",
        &format!("/v1/projects/{project}/grants/{person}"),
        Some(json!({"role": "EDITOR"})),
    )
    .await;
    let path = &format!("/v1/projects/{project}/members/{person}/designation");
    for (what, pins, changed) in [
        ("given", true, true),
        ("the same", true, false),
        ("taken", false, true),
    ] {
        let mut socket = open_user(live, &cookie).await;
        let mut sent = live.changes.subscribe();
        let body = json!({"canWaiveDependencies": false, "canManagePins": pins});
        run(world, live, "PUT", path, Some(body)).await;
        if changed {
            assert_access_told(live, &mut sent, &mut socket, person, what).await;
        } else {
            assert_not_told(live, &mut socket, person, what).await;
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_role_made_manager_or_member_tells_the_person(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = &Live::start(world, 256).await;
    let ws = workspace(world, &format!("notice-{}", Uuid::new_v4())).await;
    let (person, cookie) = member(world, ws, "inteam").await;
    let team = new_team(world, live, ws).await;
    let path = &format!("/v1/workspaces/{ws}/teams/{team}/members/{person}");
    run(world, live, "PUT", path, Some(json!({"role": "MEMBER"}))).await;
    for (what, role, changed) in [
        ("made manager", "MANAGER", true),
        ("the same role", "MANAGER", false),
        ("made member", "MEMBER", true),
    ] {
        let mut socket = open_user(live, &cookie).await;
        let mut sent = live.changes.subscribe();
        run(world, live, "PUT", path, Some(json!({"role": role}))).await;
        if changed {
            assert_access_told(live, &mut sent, &mut socket, person, what).await;
        } else {
            assert_not_told(live, &mut socket, person, what).await;
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_members_may_invite_switch_tells_the_channels_members(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = &Live::start(world, 256).await;
    let ws = workspace(world, &format!("notice-{}", Uuid::new_v4())).await;
    let (person, cookie) = member(world, ws, "inchannel").await;
    let (outsider, outside_cookie) = member(world, ws, "outsider").await;
    let channel = run(
        world,
        live,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(json!({"name": "switch", "visibility": "PRIVATE", "teamId": null, "projectId": null})),
    )
    .await;
    let channel = channel["id"].as_str().unwrap();
    run(
        world,
        live,
        "PUT",
        &format!("/v1/channels/{channel}/members/{person}"),
        Some(json!({})),
    )
    .await;
    let path = &format!("/v1/channels/{channel}");
    let was = run(
        world,
        live,
        "GET",
        &format!("/v1/conversations/{channel}"),
        None,
    )
    .await;
    let was = was["channel"]["allowMemberInvites"]
        .as_bool()
        .expect("the switch");
    let mut socket = open_user(live, &cookie).await;
    let mut bystander = open_user(live, &outside_cookie).await;
    for (what, allow, changed) in [
        ("switched", !was, true),
        ("the same", !was, false),
        ("switched back", was, true),
    ] {
        run(
            world,
            live,
            "PATCH",
            path,
            Some(json!({"allowMemberInvites": allow})),
        )
        .await;
        if changed {
            sentinel(live, person);
            for expected in ["space.changed", "inbox.changed"] {
                let frame = next_frame(&mut socket)
                    .await
                    .map(|frame| frame["type"].clone());
                assert_eq!(frame, Some(json!(expected)), "{what}");
            }
        } else {
            assert_not_told(live, &mut socket, person, what).await;
        }
    }
    assert_not_told(live, &mut bystander, outsider, "not in the channel").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_recovered_project_admin_is_told(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = &Live::start(world, 256).await;
    let ws = workspace(world, &format!("notice-{}", Uuid::new_v4())).await;
    let (person, cookie) = member(world, ws, "newadmin").await;
    let (project, _) = new_project(world, ws, "ntc").await;
    // A Project left without an admin, which no command does.
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id = $1")
        .bind(Uuid::parse_str(&project).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let mut socket = open_user(live, &cookie).await;
    let mut sent = live.changes.subscribe();
    let (status, value, _) = call(
        &live.app,
        "POST",
        &format!("/v1/projects/{project}/admin-recovery"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"userId": person})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_access_told(live, &mut sent, &mut socket, person, "recovered").await;
}

/// Every function of core that writes a table (or a column) that decides who may read or write, with what tells the
/// browsers of the people concerned. A new one fails [`every_writer_of_access_says_what_it_tells`] until it is named
/// here: decide then who holds an answer it makes wrong, and send them a notice after the commit. `A` closes the
/// person's sockets and marks everything they hold; `S` marks it. "Own write" means the only person concerned is the one
/// acting, whose tab marks its own writes. This names the decision; the tests above and the commands' own prove it.
const WRITERS: &[(&str, &str)] = &[
    (
        "admin.rs::apply_role_change",
        "A to the person (route). admin-cli: none, another process",
    ),
    ("admin.rs::remove_member", "A to the person (route)"),
    (
        "accounts.rs::set_account_disabled",
        "Session and A to the person on disabling (route)",
    ),
    (
        "accounts.rs::operator_set_account_disabled",
        "none, another process: the sockets' session check",
    ),
    ("teams/mod.rs::add_team_member", "A and S to the person"),
    (
        "teams/mod.rs::remove_team_member_reporting",
        "A and S to the person and those cleared from channels",
    ),
    ("conversation/mod.rs::insert_channel", "own write"),
    (
        "conversation/mod.rs::update_channel",
        "visibility: S (A when private) to non-members; invitations switch: S to members",
    ),
    ("conversation/mod.rs::join_channel", "own write"),
    ("conversation/mod.rs::add_channel_member", "S to the person"),
    (
        "conversation/mod.rs::set_channel_member_role",
        "S to the person",
    ),
    (
        "conversation/mod.rs::leave_channel",
        "A and S to the person, S to the actor",
    ),
    (
        "conversation/mod.rs::create_dm",
        "none: gain only, a message tells",
    ),
    (
        "conversation/recovery.rs::clear_memberships",
        "its caller's: A to the person removed or disabled",
    ),
    (
        "conversation/recovery.rs::clear_lost_participation",
        "its caller's: Lost::notices, A and S to each cleared",
    ),
    (
        "conversation/recovery.rs::recover_manager",
        "S to the new manager",
    ),
    ("directory/mod.rs::seed_dev", "none: development seed"),
    ("docs/create.rs::create_once", "own write; others gain only"),
    (
        "docs/sharing.rs::change_sharing",
        "S to every member for the share, to those added and removed for the people (doc_live)",
    ),
    ("docs/delete.rs::delete", "the open page (doc_live)"),
    (
        "docs/recovery.rs::recover_manager",
        "S to the new manager (doc_live)",
    ),
    ("docs/trash.rs::restore", "the open page (doc_live)"),
    ("docs/trash.rs::purge_in_tx", "none: already out of sight"),
    (
        "docs/trash.rs::erase_restored",
        "none, another process: before a restored service opens",
    ),
    ("identity/external.rs::act", "own write"),
    ("identity/mod.rs::insert_owned_workspace", "own write"),
    (
        "membership.rs::revoke_explicit_access",
        "its caller's: A to the person removed",
    ),
    ("membership.rs::join_workspace", "own write"),
    (
        "teams/mod.rs::set_team_archived",
        "S to the Team's and its channels' people (team_live)",
    ),
    ("invitations/accept.rs::place_invited_team", "own write"),
    ("teams/mod.rs::create_team_keyed", "none: gain only"),
    (
        "organization/mod.rs::create_project_keyed",
        "none: gain only",
    ),
    ("project_access.rs::set_grant", "A and S to the person"),
    ("personal.rs::set_designation", "A and S to the person"),
    (
        "project_access.rs::remove_grant",
        "A and S to the person and those cleared from channels",
    ),
    (
        "project_access.rs::link_team",
        "none: a link without a role gives nothing",
    ),
    (
        "project_access.rs::unlink_team",
        "A and S to the Team's people and those cleared",
    ),
    (
        "project_access.rs::set_team_participation",
        "A and S to the Team's people when the role changes",
    ),
    (
        "project_access.rs::recover_admin",
        "A and S to the new admin",
    ),
    (
        "space_lifecycle.rs::project_command",
        "S to every member, A to participants on trash and restore",
    ),
    (
        "space_lifecycle.rs::channel_command",
        "S to those who see it, A on trash and restore",
    ),
    (
        "space_purge/delete.rs::delete_channels",
        "none: already out of sight",
    ),
    (
        "space_purge/delete.rs::delete_docs",
        "none: already out of sight",
    ),
    (
        "space_purge/delete.rs::delete_project_rows",
        "none: already out of sight",
    ),
    (
        "work/ticket_lifecycle.rs::trash_ticket",
        "the Project's Board sockets; others by the heartbeat's version",
    ),
    (
        "work/ticket_lifecycle.rs::restore_from_trash",
        "the Project's Board sockets; others by the heartbeat's version",
    ),
    (
        "work/ticket_lifecycle.rs::erase_restored",
        "none, another process: before a restored service opens",
    ),
    (
        "work/move_project.rs::execute",
        "both Projects' Board sockets; others by the heartbeat's version",
    ),
];

/// The tables whose every write decides access, and of the others the columns that do (as in the 0008 and 0009 triggers).
const GATED: &[(&str, &[&str])] = &[
    ("workspace_members", &[]),
    ("channel_members", &[]),
    ("dm_members", &[]),
    ("team_members", &[]),
    ("groups", &[]),
    ("group_members", &[]),
    ("project_user_grants", &[]),
    ("project_group_grants", &[]),
    ("project_teams", &[]),
    ("doc_page_participants", &[]),
    ("users", &["disabled_at"]),
    ("teams", &["archived_at"]),
    ("projects", &["archived_at", "trashed_at"]),
    (
        "channels",
        &[
            "visibility",
            "archived_at",
            "trashed_at",
            "allow_member_invites",
            "team_id",
            "project_id",
        ],
    ),
    ("tickets", &["trashed_at", "project_id", "channel_id"]),
    (
        "doc_pages",
        &[
            "visibility",
            "scope_project_id",
            "scope_team_id",
            "deleted_at",
        ],
    ),
];

/// The file without its `#[cfg(test)]` modules; what follows one is read like the rest.
pub(super) fn without_test_modules(file: &str) -> String {
    let mut parts = file.split("\n#[cfg(test)]\nmod ");
    let mut kept = parts.next().unwrap().to_owned();
    for part in parts {
        let head = part.split('\n').next().unwrap();
        // `mod name;` ends on its line, an inline module at the first brace in the first column.
        let end = if head.ends_with(';') { "\n" } else { "\n}\n" };
        if let Some((_, after)) = part.split_once(end) {
            kept.push('\n');
            kept.push_str(after);
        }
    }
    kept
}

/// The `file::function` of every statement in `dir` that writes what [`GATED`] names. It reads the SQL as text: a table
/// name put together at run time would escape it.
fn writers(
    root: &std::path::Path,
    dir: &std::path::Path,
    found: &mut std::collections::BTreeSet<String>,
) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            writers(root, &path, found);
            continue;
        }
        if path.extension().is_none_or(|extension| extension != "rs") {
            continue;
        }
        let file = std::fs::read_to_string(&path).unwrap();
        let text = without_test_modules(&file)
            .split_whitespace()
            .filter(|word| *word != "\\")
            .collect::<Vec<_>>()
            .join(" ");
        for (table, columns) in GATED {
            for verb in ["INSERT INTO", "UPDATE", "DELETE FROM"] {
                let statement = format!("{verb} penfii.{table}");
                for (at, _) in text.match_indices(&statement) {
                    let rest = &text[at + statement.len()..];
                    if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
                        continue;
                    }
                    // Of a table with named columns only an UPDATE that sets one counts: its rows are not access.
                    if !columns.is_empty() {
                        let set = rest
                            .split(" WHERE ")
                            .next()
                            .unwrap()
                            .split("\",")
                            .next()
                            .unwrap();
                        let sets = |column: &&str| {
                            set.contains(&format!("{column}="))
                                || set.contains(&format!("{column} ="))
                        };
                        if verb != "UPDATE" || !columns.iter().any(sets) {
                            continue;
                        }
                    }
                    let name = text[..at].rsplit_once("fn ").expect("a function").1;
                    let name = name
                        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                        .next()
                        .unwrap();
                    let relative = path.strip_prefix(root).unwrap().to_str().unwrap();
                    found.insert(format!("{relative}::{name}"));
                }
            }
        }
    }
}

#[test]
fn every_writer_of_access_says_what_it_tells() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../crates/core/src");
    let mut found = std::collections::BTreeSet::new();
    writers(&root, &root, &mut found);
    let named: std::collections::BTreeSet<String> = WRITERS
        .iter()
        .map(|(writer, _)| (*writer).to_owned())
        .collect();
    let unnamed: Vec<_> = found.difference(&named).collect();
    assert!(
        unnamed.is_empty(),
        "name these in WRITERS with the notice they send: {unnamed:?}"
    );
    let gone: Vec<_> = named.difference(&found).collect();
    assert!(
        gone.is_empty(),
        "no longer writers, remove them from WRITERS: {gone:?}"
    );
}
