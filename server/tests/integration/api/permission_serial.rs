//! PFI-334: commands that change who may do what run one at a time per Workspace, and check the caller's rights only
//! after they have their turn. A request that started while the caller's role was being taken away is refused.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::api::access_notices::without_test_modules;
use crate::api::{World, call, channel, invite_member, new_project};
use crate::mcp_oauth;

type Request = (&'static str, String, String, Option<Value>);

fn request(method: &'static str, path: String, cookie: &str, body: Value) -> Request {
    let body = (!body.is_null()).then_some(body);
    (method, path, cookie.to_owned(), body)
}

async fn run(world: &World, request: Request) -> Value {
    let (method, path, cookie, body) = request;
    let (status, value, _) = call(&world.app, method, &path, Some(&cookie), None, body).await;
    assert!(status.is_success(), "{method} {path}: {status} {value}");
    value
}

fn start(world: &World, request: Request) -> tokio::task::JoinHandle<(StatusCode, Value)> {
    let app = world.app.clone();
    tokio::spawn(async move {
        let (method, path, cookie, body) = request;
        let (status, value, _) = call(&app, method, &path, Some(&cookie), None, body).await;
        (status, value)
    })
}

/// Waits until `count` sessions of this database wait for a lock, or `done` says the request ended without waiting.
async fn waiting(pool: &PgPool, count: i64, done: impl Fn() -> bool) {
    for _ in 0..2000 {
        let found: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if found >= count || done() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    panic!("never saw {count} waiting sessions");
}

/// Runs `revoke` up to the point where it records what it did (the Audit and event tables are held), starts `target`
/// while the revocation is uncommitted, waits until that too has stopped, and lets both go. Answers `target`.
async fn overlapping(world: &World, revoke: Request, target: Request) -> (StatusCode, Value) {
    let mut held = world.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.audit_entries, penfii.domain_events IN EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    let revoke = start(world, revoke);
    waiting(&world.pool, 1, || revoke.is_finished()).await;
    assert!(
        !revoke.is_finished(),
        "the revocation did not stop before its commit"
    );
    let target = start(world, target);
    waiting(&world.pool, 2, || target.is_finished()).await;
    held.commit().await.unwrap();
    let (status, value) = revoke.await.unwrap();
    assert!(status.is_success(), "the revocation: {status} {value}");
    target.await.unwrap()
}

async fn count(world: &World, sql: &str, id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

/// A Workspace member who is made `role` of the Workspace.
async fn person(world: &World, role: &str) -> (Uuid, String) {
    let (id, cookie) = invite_member(world, world.workspace_id, "MEMBER").await;
    sqlx::query(
        "UPDATE penfii.workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2",
    )
    .bind(world.workspace_id)
    .bind(id)
    .bind(role)
    .execute(&world.pool)
    .await
    .unwrap();
    (id, cookie)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_admin_being_lowered_cannot_change_the_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((admin, cookie), (other, _)) =
        (person(world, "MEMBER").await, person(world, "MEMBER").await);
    let (project, _) = new_project(world, world.workspace_id, "Serial").await;
    let grant = |user: Uuid| format!("/v1/projects/{project}/grants/{user}");
    let owner = &world.owner_cookie;
    run(
        world,
        request("PUT", grant(admin), owner, json!({"role": "ADMIN"})),
    )
    .await;

    let (status, value) = overlapping(
        world,
        request("PUT", grant(admin), owner, json!({"role": "VIEWER"})),
        request("PUT", grant(other), &cookie, json!({"role": "ADMIN"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.project_user_grants WHERE user_id = $1";
    assert_eq!(count(world, sql, other).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_manager_being_lowered_cannot_add_members(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((manager, cookie), (other, _)) =
        (person(world, "MEMBER").await, person(world, "MEMBER").await);
    let ws = world.workspace_id;
    let owner = &world.owner_cookie;
    let team = run(
        world,
        request(
            "POST",
            format!("/v1/workspaces/{ws}/teams"),
            owner,
            json!({"name": "Serial", "members": [
                {"userId": manager, "role": "MANAGER"}, {"userId": world.owner_id, "role": "MANAGER"}]}),
        ),
    )
    .await;
    let team = team["id"].as_str().unwrap();
    let member = |user: Uuid| format!("/v1/workspaces/{ws}/teams/{team}/members/{user}");

    let (status, value) = overlapping(
        world,
        request("PUT", member(manager), owner, json!({"role": "MEMBER"})),
        request("PUT", member(other), &cookie, json!({"role": "MANAGER"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.team_members WHERE user_id = $1";
    assert_eq!(count(world, sql, other).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_workspace_owner_being_lowered_cannot_change_roles_or_invite(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((second, cookie), (other, _)) =
        (person(world, "OWNER").await, person(world, "MEMBER").await);
    let ws = world.workspace_id;
    let owner = &world.owner_cookie;
    let member = |user: Uuid| format!("/v1/workspaces/{ws}/members/{user}");
    let lowered = || request("PATCH", member(second), owner, json!({"role": "MEMBER"}));

    let (status, value) = overlapping(
        world,
        lowered(),
        request("PATCH", member(other), &cookie, json!({"role": "ADMIN"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql =
        "SELECT count(*) FROM penfii.workspace_members WHERE user_id = $1 AND role = 'MEMBER'";
    assert_eq!(count(world, sql, other).await, 1);

    run(
        world,
        request("PATCH", member(second), owner, json!({"role": "OWNER"})),
    )
    .await;
    let email = format!("late-{}@penfii.test", Uuid::new_v4());
    let (status, value) = overlapping(
        world,
        lowered(),
        request(
            "POST",
            format!("/v1/workspaces/{ws}/invitations"),
            &cookie,
            json!({"email": email, "role": "MEMBER"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let invited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workspace_invitations WHERE email_key = $1",
    )
    .bind(email)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(invited, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_channel_manager_being_lowered_cannot_change_members_or_make_a_webhook(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((manager, cookie), (other, _)) =
        (person(world, "MEMBER").await, person(world, "MEMBER").await);
    let owner = &world.owner_cookie;
    let channel = channel(world, world.workspace_id, "serial", "PRIVATE").await;
    let member = |user: Uuid| format!("/v1/channels/{channel}/members/{user}");
    for user in [manager, other] {
        run(world, request("PUT", member(user), owner, Value::Null)).await;
    }
    let role = |user: Uuid, role: &str, cookie: &str| {
        request("PATCH", member(user), cookie, json!({"role": role}))
    };
    run(world, role(manager, "MANAGER", owner)).await;

    let (status, value) = overlapping(
        world,
        role(manager, "MEMBER", owner),
        role(other, "MANAGER", &cookie),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.channel_members WHERE user_id = $1 AND role = 'MEMBER'";
    assert_eq!(count(world, sql, other).await, 1);

    run(world, role(manager, "MANAGER", owner)).await;
    let (status, value) = overlapping(
        world,
        role(manager, "MEMBER", owner),
        request(
            "POST",
            format!("/v1/channels/{channel}/webhooks"),
            &cookie,
            json!({"name": "late", "authMode": "URL_SECRET", "displayName": "Late"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.webhooks WHERE channel_id = $1";
    assert_eq!(count(world, sql, channel).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_manager_being_removed_cannot_change_who_takes_part(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((manager, cookie), (other, _)) =
        (person(world, "MEMBER").await, person(world, "MEMBER").await);
    let owner = &world.owner_cookie;
    let ws = world.workspace_id;
    let page = run(
        world,
        request(
            "POST",
            format!("/v1/workspaces/{ws}/docs"),
            owner,
            json!({"title": "Serial", "visibility": "RESTRICTED"}),
        ),
    )
    .await;
    let page = page["id"].as_str().unwrap();
    let path = format!("/v1/docs/{page}/participants");
    let people = |list: &[(Uuid, &str)]| -> Value {
        list.iter()
            .map(|(user, role)| json!({"userId": user, "role": role}))
            .collect()
    };
    let both = [(world.owner_id, "MANAGER"), (manager, "MANAGER")];
    run(
        world,
        request(
            "PUT",
            path.clone(),
            owner,
            json!({"participants": people(&both), "expectedParticipants": people(&both[..1])}),
        ),
    )
    .await;

    // Removal from the Workspace takes the manager right away without touching the page first. (A change of the
    // participants themselves already queued on the page's row.)
    // The manager hands the page to someone else and leaves the list.
    let added = [both[0], (other, "MANAGER")];
    let (status, value) = overlapping(
        world,
        request(
            "DELETE",
            format!("/v1/workspaces/{ws}/members/{manager}"),
            owner,
            Value::Null,
        ),
        request(
            "PUT",
            path.clone(),
            &cookie,
            json!({"participants": people(&added), "expectedParticipants": people(&both)}),
        ),
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{status} {value}"
    );
    let sql = "SELECT count(*) FROM penfii.doc_page_participants WHERE user_id = $1";
    assert_eq!(count(world, sql, other).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_account_being_disabled_cannot_change_roles(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((second, cookie), (other, _)) =
        (person(world, "OWNER").await, person(world, "MEMBER").await);
    let ws = world.workspace_id;

    let (status, value) = overlapping(
        world,
        request(
            "PUT",
            format!("/v1/workspaces/{ws}/members/{second}/account"),
            &world.owner_cookie,
            json!({"disabled": true}),
        ),
        request(
            "PATCH",
            format!("/v1/workspaces/{ws}/members/{other}"),
            &cookie,
            json!({"role": "OWNER"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.workspace_members WHERE user_id = $1 AND role = 'OWNER'";
    assert_eq!(count(world, sql, other).await, 0);
}

/// Disabling an account asks who does it before its first lock too; the answer can change while it waits.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_owner_being_lowered_cannot_disable_an_account(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((second, cookie), (other, _)) =
        (person(world, "OWNER").await, person(world, "MEMBER").await);
    let ws = world.workspace_id;

    let (status, value) = overlapping(
        world,
        request(
            "PATCH",
            format!("/v1/workspaces/{ws}/members/{second}"),
            &world.owner_cookie,
            json!({"role": "MEMBER"}),
        ),
        request(
            "PUT",
            format!("/v1/workspaces/{ws}/members/{other}/account"),
            &cookie,
            json!({"disabled": true}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    let sql = "SELECT count(*) FROM penfii.users WHERE id = $1 AND disabled_at IS NOT NULL";
    assert_eq!(count(world, sql, other).await, 0);
}

/// The same through a tool: its token was good when the call came in.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_account_being_disabled_cannot_change_roles_through_a_tool(pool: PgPool) {
    let env = mcp_oauth::setup(pool).await;
    let cookie = mcp_oauth::add_member(&env, "admin@penfii.test", "MEMBER").await;
    mcp_oauth::add_member(&env, "other@penfii.test", "MEMBER").await;
    let admin = crate::mcp_support::user_id(&env, "admin@penfii.test").await;
    let other = crate::mcp_support::user_id(&env, "other@penfii.test").await;
    let ws = env.workspace_id;
    let owner = &env.owner_cookie;
    let project = mcp_oauth::rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        owner,
        None,
        Some(json!({"name": "Serial", "teamIds": []})),
    )
    .await;
    let project = project.body["id"].as_str().unwrap().to_owned();
    let granted = mcp_oauth::rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{admin}"),
        owner,
        None,
        Some(json!({"role": "ADMIN"})),
    )
    .await;
    assert!(granted.status.is_success(), "{}", granted.body);
    crate::mcp_support::set_policy(&env, true, true, true).await;
    let token = mcp_oauth::token_for(&env, &cookie, "project:read project:manage").await;

    let mut held = env.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.audit_entries, penfii.domain_events IN EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    let pool = env.pool.clone();
    let disable = tokio::spawn(async move {
        penfii_core::accounts::operator_set_account_disabled(&pool, "admin@penfii.test", true).await
    });
    waiting(&env.pool, 1, || disable.is_finished()).await;
    assert!(
        !disable.is_finished(),
        "the disable did not stop before its commit"
    );
    let app = env.app.clone();
    let args = json!({"projectId": project, "userId": other, "role": "ADMIN"});
    let call = tokio::spawn(async move {
        mcp_oauth::modern_call(&app, &token, "project_grant_set", args).await
    });
    waiting(&env.pool, 2, || call.is_finished()).await;
    held.commit().await.unwrap();
    disable.await.unwrap().unwrap();
    let reply = call.await.unwrap();
    assert_eq!(mcp_oauth::error_code(&reply), "forbidden", "{}", reply.body);
    let grants: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.project_user_grants WHERE user_id = $1")
            .bind(other)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(grants, 0);
}

/// Somebody who may not archive a Project is refused before anything that can wait, so they cannot make every other
/// permission change wait behind them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stranger_does_not_hold_up_revocations_while_a_project_is_being_written(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((admin, _), (_, stranger)) =
        (person(world, "MEMBER").await, person(world, "MEMBER").await);
    let (project, _) = new_project(world, world.workspace_id, "Busy").await;
    let grant = format!("/v1/projects/{project}/grants/{admin}");
    let owner = &world.owner_cookie;
    run(
        world,
        request("PUT", grant.clone(), owner, json!({"role": "ADMIN"})),
    )
    .await;

    // A write of the Project that is not committed yet holds what every writer holds.
    let mut writer = world.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock_shared(penfii.project_state_key($1::uuid))")
        .bind(&project)
        .execute(&mut *writer)
        .await
        .unwrap();
    let archive = start(
        world,
        request(
            "POST",
            format!("/v1/projects/{project}/commands/archive"),
            &stranger,
            json!({"expectedState": "ACTIVE"}),
        ),
    );
    waiting(&world.pool, 1, || archive.is_finished()).await;
    run(
        world,
        request("PUT", grant, owner, json!({"role": "VIEWER"})),
    )
    .await;
    let (status, value) = archive.await.unwrap();
    assert_eq!(status, StatusCode::NOT_FOUND, "{value}");
    writer.commit().await.unwrap();
}

/// The same where the wait would be for the row a long deletion holds: whoever may not do it is answered while the row
/// is still held.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stranger_is_refused_without_waiting_for_the_row(pool: PgPool) {
    let world = &World::new(pool).await;
    let (stranger_id, stranger) = person(world, "MEMBER").await;
    let owner = &world.owner_cookie;
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, "Held").await;
    let channel = channel(world, ws, "held", "PRIVATE").await;
    let webhook = run(
        world,
        request(
            "POST",
            format!("/v1/channels/{channel}/webhooks"),
            owner,
            json!({"name": "held", "authMode": "URL_SECRET", "displayName": "Held"}),
        ),
    )
    .await;
    let webhook = webhook["webhook"]["id"].as_str().unwrap().to_owned();
    let page = run(
        world,
        request(
            "POST",
            format!("/v1/workspaces/{ws}/docs"),
            owner,
            json!({"title": "Held", "visibility": "RESTRICTED"}),
        ),
    )
    .await;
    let page = page["id"].as_str().unwrap().to_owned();

    let mut held = world.pool.begin().await.unwrap();
    for (table, id) in [
        ("projects", project.clone()),
        ("channels", channel.to_string()),
        ("webhooks", webhook.clone()),
        ("doc_pages", page.clone()),
    ] {
        sqlx::query(&format!(
            "SELECT 1 FROM penfii.{table} WHERE id = $1::uuid FOR UPDATE"
        ))
        .bind(id)
        .execute(&mut *held)
        .await
        .unwrap();
    }
    let body = json!({"userId": stranger_id});
    for (method, path, body) in [
        (
            "POST",
            format!("/v1/channels/{channel}/commands/archive"),
            json!({"expectedState": "ACTIVE"}),
        ),
        (
            "PATCH",
            format!("/v1/channels/{channel}"),
            json!({"description": "late"}),
        ),
        (
            "POST",
            format!("/v1/webhooks/{webhook}/rotate"),
            Value::Null,
        ),
        (
            "POST",
            format!("/v1/webhooks/{webhook}/revoke"),
            Value::Null,
        ),
        (
            "PUT",
            format!("/v1/docs/{page}/participants"),
            json!({"participants": [{"userId": stranger_id, "role": "MANAGER"}]}),
        ),
        (
            "POST",
            format!("/v1/channels/{channel}/manager-recovery"),
            body.clone(),
        ),
        (
            "POST",
            format!("/v1/docs/{page}/manager-recovery"),
            body.clone(),
        ),
        (
            "POST",
            format!("/v1/projects/{project}/admin-recovery"),
            body.clone(),
        ),
    ] {
        let pending = start(world, request(method, path.clone(), &stranger, body));
        waiting(&world.pool, 1, || pending.is_finished()).await;
        assert!(pending.is_finished(), "{method} {path} waited for the row");
        let (status, value) = pending.await.unwrap();
        assert!(
            status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
            "{method} {path}: {status} {value}"
        );
    }
    held.commit().await.unwrap();
}

/// Someone who may not disable accounts is answered before the locks of the other person's Workspaces, one of which
/// somebody else holds here.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_member_asking_to_disable_an_account_does_not_wait_for_its_other_workspaces(
    pool: PgPool,
) {
    let env = mcp_oauth::setup(pool).await;
    let cookie = mcp_oauth::add_member(&env, "asks@penfii.test", "MEMBER").await;
    mcp_oauth::add_member(&env, "both@penfii.test", "MEMBER").await;
    let both = crate::mcp_support::user_id(&env, "both@penfii.test").await;
    let mut held = env.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('penfii.permission_change:' || workspace_id::text, 0))
         FROM penfii.workspace_members WHERE user_id = $1 AND workspace_id <> $2",
    )
    .bind(both)
    .bind(env.workspace_id)
    .execute(&mut *held)
    .await
    .unwrap();
    let (app, ws) = (env.app.clone(), env.workspace_id);
    let pending = tokio::spawn(async move {
        let path = format!("/v1/workspaces/{ws}/members/{both}/account");
        call(
            &app,
            "PUT",
            &path,
            Some(&cookie),
            None,
            Some(json!({"disabled": true})),
        )
        .await
    });
    waiting(&env.pool, 1, || pending.is_finished()).await;
    assert!(pending.is_finished(), "waited for the other Workspace");
    assert_eq!(pending.await.unwrap().0, StatusCode::FORBIDDEN);
    held.commit().await.unwrap();
}

/// A DM's id answers the channel recovery as an unknown id does.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_dm_id_is_unknown_to_the_channel_recovery(pool: PgPool) {
    let world = &World::new(pool).await;
    let ((first, first_cookie), (second, _), (third, stranger)) = (
        person(world, "MEMBER").await,
        person(world, "MEMBER").await,
        person(world, "MEMBER").await,
    );
    let ws = world.workspace_id;
    let dm = run(
        world,
        request(
            "POST",
            format!("/v1/workspaces/{ws}/dms"),
            &first_cookie,
            json!({"userIds": [first, second]}),
        ),
    )
    .await;
    let dm: Uuid = dm["conversationId"]
        .as_str()
        .or(dm["id"].as_str())
        .unwrap()
        .parse()
        .unwrap();
    for id in [dm, Uuid::new_v4()] {
        let path = format!("/v1/channels/{id}/manager-recovery");
        let (status, value) = start(
            world,
            request("POST", path, &stranger, json!({"userId": third})),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::NOT_FOUND, "{value}");
    }
}

/// The commands that change who may do what: roles, members, grants, Team links, visibility and sharing, and making an
/// invitation or a webhook (with what renews or ends one). Each takes its turn before it checks anyone's rights.
const COMMANDS: &[&str] = &[
    "accounts.rs::set_account_disabled",
    "accounts.rs::operator_set_account_disabled",
    "admin.rs::change_member_role",
    "admin.rs::operator_set_member_role",
    "admin.rs::remove_member",
    "conversation/mod.rs::create_channel",
    "conversation/mod.rs::update_channel",
    "conversation/mod.rs::join_channel",
    "conversation/mod.rs::add_channel_member",
    "conversation/mod.rs::set_channel_member_role",
    "conversation/mod.rs::leave_channel",
    "conversation/mod.rs::create_dm",
    "conversation/recovery.rs::recover_manager",
    "docs/recovery.rs::recover_manager",
    "docs/sharing.rs::change_sharing",
    "docs/sharing.rs::set_visibility",
    "docs/sharing.rs::set_access",
    "docs/sharing.rs::set_participants",
    "invitations/mod.rs::create_invitation",
    "invitations/mod.rs::reissue_invitation",
    "invitations/mod.rs::revoke_invitation",
    "organization/mod.rs::create_project_keyed",
    "personal.rs::set_designation",
    "oauth/policy.rs::set",
    "project_access.rs::admin_of",
    "project_access.rs::set_grant",
    "project_access.rs::remove_grant",
    "project_access.rs::link_team",
    "project_access.rs::unlink_team",
    "project_access.rs::set_team_participation",
    "project_access.rs::recover_admin",
    "space_lifecycle.rs::project_command",
    "space_lifecycle.rs::channel_command",
    "teams/mod.rs::create_team_keyed",
    "teams/mod.rs::set_team_archived",
    "teams/mod.rs::add_team_member",
    "teams/mod.rs::remove_team_member_reporting",
    "webhooks.rs::create_webhook",
    "webhooks.rs::rotate_webhook",
    "webhooks.rs::revoke_webhook",
];

/// Functions that take the permission gate or write a table that holds rights, and are not such commands, with why.
const EXCEPTIONS: &[(&str, &str)] = &[
    (
        "erasure/operator.rs::apply",
        "permanent erasure by the operator; it takes the gate before any row lock, for the lock order, and checks nobody's rights",
    ),
    (
        "platform/permission_gate.rs::permission_change_gate",
        "the gate itself",
    ),
    (
        "platform/permission_gate.rs::permission_admin_lock",
        "the lock itself",
    ),
    (
        "platform/permission_gate.rs::permission_admin_gate",
        "gate and lock",
    ),
    (
        "platform/permission_gate.rs::permission_admin_gate_of_account",
        "gate and lock, per Workspace",
    ),
    (
        "platform/permission_gate.rs::permission_change_lock",
        "the gate alone",
    ),
    ("platform/mod.rs::", "their re-export"),
    (
        "admin.rs::apply_role_change",
        "the write of change_member_role and operator_set_member_role",
    ),
    (
        "conversation/mod.rs::insert_channel",
        "the write of create_channel and of a new Project's channel",
    ),
    (
        "conversation/recovery.rs::clear_lost_participation",
        "follows a command that took access away",
    ),
    (
        "conversation/recovery.rs::clear_memberships",
        "follows the end of a Workspace membership",
    ),
    (
        "membership.rs::revoke_explicit_access",
        "follows the end of a Workspace membership",
    ),
    (
        "membership.rs::join_workspace",
        "joining by one's own invitation or account: nobody's role is checked",
    ),
    (
        "invitations/accept.rs::accept_prepared",
        "accepting one's own invitation",
    ),
    (
        "invitations/accept.rs::place_invited_team",
        "the Team step of an invitation that was checked when it was made",
    ),
    (
        "identity/external.rs::act",
        "sign-up by one's own invitation",
    ),
    (
        "identity/mod.rs::insert_owned_workspace",
        "the owner of a new Workspace",
    ),
    ("directory/mod.rs::seed_dev", "the development seed"),
    (
        "docs/create.rs::create_once",
        "the first participants of a page that did not exist",
    ),
    (
        "invitations/delivery.rs::deliver",
        "records that the mail was sent",
    ),
    ("docs/trash.rs::purge_in_tx", "permanent erasure"),
    (
        "space_purge/delete.rs::delete_channels",
        "permanent erasure",
    ),
    ("space_purge/delete.rs::delete_docs", "permanent erasure"),
    (
        "space_purge/delete.rs::delete_project_rows",
        "permanent erasure",
    ),
    (
        "space_purge/purge.rs::erase_restored",
        "permanent erasure runs long; a revocation must not wait for it",
    ),
    (
        "space_purge/purge.rs::purge_channel",
        "permanent erasure runs long; a revocation must not wait for it",
    ),
    (
        "space_purge/purge.rs::purge_project",
        "permanent erasure runs long; a revocation must not wait for it",
    ),
    (
        "work/move_project.rs::move_to_project",
        "a Ticket's move changes no one's rights to anything else",
    ),
    (
        "work/ticket_lifecycle.rs::trash_ticket",
        "a Ticket's trash changes no one's role",
    ),
    (
        "work/ticket_lifecycle.rs::restore_from_trash",
        "a Ticket's restore changes no one's role",
    ),
    (
        "work/ticket_lifecycle.rs::purge_ticket",
        "permanent erasure of one Ticket",
    ),
    (
        "work/ticket_lifecycle.rs::purge_expired",
        "permanent erasure by the clean-up",
    ),
    (
        "teams/mod.rs::update_team",
        "a Team's name and description decide no access",
    ),
];

/// Commands that also check before their turn, so that someone who may not run them does not wait for another
/// Workspace's lock while holding this one's. They have to check again after it.
const EARLY: &[&str] = &["accounts.rs::set_account_disabled"];

/// What a command calls that takes the lock for it.
const TAKEN: &[&str] = &[
    "permission_admin_gate",
    "permission_admin_lock",
    "admin_of(",
    "change_sharing(",
];

/// The tables whose rows give someone rights.
const RIGHTS_TABLES: &[&str] = &[
    "workspace_members",
    "team_members",
    "group_members",
    "project_user_grants",
    "project_group_grants",
    "project_teams",
    "channel_members",
    "dm_members",
    "doc_page_participants",
    "workspace_invitations",
    "webhooks",
];

/// Whether the SQL of `body` writes one of [`RIGHTS_TABLES`], or who can see a channel or a Doc.
fn writes_rights(body: &str) -> bool {
    body.contains("SET visibility")
        || RIGHTS_TABLES.iter().any(|table| {
            ["INSERT INTO", "UPDATE", "DELETE FROM"].iter().any(|verb| {
                body.split(&format!("{verb} penfii.{table}"))
                    .skip(1)
                    .any(|after| !after.starts_with(|c: char| c.is_alphanumeric() || c == '_'))
            })
        })
}

/// What a rights check, or a row lock taken on the way to one, looks like.
const CHECKS: &[&str] = &[
    "require_",
    "lock_readable(",
    "standing(",
    "lock_project_writes(",
    "FOR UPDATE",
    "FOR NO KEY UPDATE",
    "FOR SHARE",
    "workspace_role(",
    "project_role",
    "rights_of(",
    "doc_rights(",
    "channel_authority(",
    "load_conversation(",
    "replay",
    "locked_active_member(",
];

/// Every function of core, by `file::name`, with its body.
fn functions(root: &Path, dir: &Path, found: &mut BTreeMap<String, String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            functions(root, &path, found);
            continue;
        }
        if path.extension().is_none_or(|extension| extension != "rs") {
            continue;
        }
        let file = path
            .strip_prefix(root)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let text = without_test_modules(&std::fs::read_to_string(&path).unwrap());
        let mut name = String::new();
        for line in text.lines() {
            let code = line.trim_start();
            if code.starts_with("//") {
                continue;
            }
            // A function of the file or of an `impl`; its body is every line up to the next one.
            if let Some(after) = ["pub ", "pub(crate) ", "pub(super) ", ""]
                .iter()
                .find_map(|vis| code.strip_prefix(vis))
                .map(|rest| rest.strip_prefix("async ").unwrap_or(rest))
                .and_then(|rest| rest.strip_prefix("fn "))
            {
                name = after
                    .split(|c: char| !c.is_alphanumeric() && c != '_')
                    .next()
                    .unwrap()
                    .to_owned();
            }
            let body = found.entry(format!("{file}::{name}")).or_default();
            body.push_str(code);
            body.push('\n');
        }
    }
}

#[test]
fn permission_commands_queue_before_they_check() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../crates/core/src");
    let mut found = BTreeMap::new();
    functions(&root, &root, &mut found);

    let mut late = Vec::new();
    for command in COMMANDS {
        let body = found
            .get(*command)
            .unwrap_or_else(|| panic!("{command} is gone"));
        // The signature is not the body: a `require_...` function's own name is no check.
        let body = body.split_once('{').map_or("", |(_, body)| body);
        // `require_label` reads an argument, not anyone's rights.
        let body = body.replace("require_label(", "");
        let lock = TAKEN.iter().filter_map(|t| body.find(t)).min();
        let check = CHECKS.iter().filter_map(|c| body.find(c)).min();
        let checked_in_turn = |lock: usize| {
            if EARLY.contains(command) {
                // Who asks, again: any other word of CHECKS would be met by a row lock of the target.
                ["require_manager(", "require_owner("]
                    .iter()
                    .any(|check| body[lock..].contains(check))
            } else {
                check.is_none_or(|check| lock < check)
            }
        };
        match lock {
            Some(lock) if checked_in_turn(lock) => {}
            _ => late.push(*command),
        }
    }
    assert!(
        late.is_empty(),
        "these check rights before (or without) taking their turn: {late:?}"
    );

    let commands: BTreeSet<&str> = COMMANDS.iter().copied().collect();
    let gate = [
        "permission_change_gate(",
        "permission_change_lock(",
        "permission_admin_gate",
        "permission_admin_lock(",
    ];
    let unnamed: Vec<&String> = found
        .iter()
        .filter(|(_, body)| gate.iter().any(|g| body.contains(g)) || writes_rights(body))
        .map(|(name, _)| name)
        .filter(|name| !commands.contains(name.as_str()))
        .filter(|name| !EXCEPTIONS.iter().any(|(named, _)| name.as_str() == *named))
        .collect();
    assert!(
        unnamed.is_empty(),
        "take the permission gate or write rights: name each in COMMANDS, or in EXCEPTIONS with why: {unnamed:?}"
    );
}
