//! PFI-137: the access version. `GET /v1/me` and the user socket's `user.ready` carry a digest of the access counters of
//! the Workspaces a person belongs to; a counter goes up, once, when a transaction that changed who may read or write in
//! the Workspace commits. The web client reads everything that depends on access again only when the two versions differ.

use std::collections::BTreeSet;

use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use uuid::Uuid;

use crate::common::{Env, Person};

async fn version(pool: &PgPool, user: Uuid) -> String {
    sqlx::query_scalar("SELECT penfii.user_access_version($1)")
        .bind(user)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn counter(pool: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT coalesce((SELECT version FROM penfii.workspace_access_versions WHERE workspace_id=$1), 0)")
        .bind(ws)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn marks(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.access_change_marks")
        .fetch_one(pool)
        .await
        .unwrap()
}

fn id(value: &Value) -> Uuid {
    value["id"].as_str().unwrap().parse().unwrap()
}

async fn made(env: &Env, who: &Person, path: &str, body: Value) -> Value {
    let reply = env.call(who, "POST", path, Some(body)).await;
    assert!(reply.status.is_success(), "{path}: {}", reply.body);
    reply.body
}

/// What a test needs to change the rows of every table the permission gate watches.
struct World {
    env: Env,
    member: Person,
    other: Person,
    project: Uuid,
    team: Uuid,
    channel: Uuid,
    ticket: Uuid,
    doc: Uuid,
    group: Uuid,
    dm: Uuid,
}

async fn world(pool: PgPool) -> World {
    let env = Env::new(pool).await;
    let ws = env.ws;
    let member = env.person("member", "MEMBER").await;
    let other = env.person("other", "MEMBER").await;
    let project = id(&made(
        &env,
        &env.owner,
        &format!("/v1/workspaces/{ws}/projects"),
        json!({"name": "Access", "teamIds": []}),
    )
    .await);
    let team = id(&made(
        &env,
        &env.owner,
        &format!("/v1/workspaces/{ws}/teams"),
        json!({"name": "Crew", "members": [{"userId": env.owner.id, "role": "MANAGER"}]}),
    )
    .await);
    let channel = id(&made(
        &env,
        &env.owner,
        &format!("/v1/workspaces/{ws}/channels"),
        json!({"name": "access-room", "visibility": "PRIVATE"}),
    )
    .await);
    let ticket = id(&made(
        &env,
        &env.owner,
        &format!("/v1/projects/{project}/tickets"),
        json!({"title": "Before"}),
    )
    .await);
    let doc = id(&made(
        &env,
        &env.owner,
        &format!("/v1/workspaces/{ws}/docs"),
        json!({"title": "Page", "visibility": "RESTRICTED", "contentMd": "x"}),
    )
    .await);
    let group = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.groups(id, workspace_id, name) VALUES ($1, $2, 'g')")
        .bind(group)
        .bind(ws)
        .execute(&env.pool)
        .await
        .unwrap();
    let dm = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.conversations(id, workspace_id, kind) VALUES ($1, $2, 'DM')")
        .bind(dm)
        .bind(ws)
        .execute(&env.pool)
        .await
        .unwrap();
    World {
        env,
        member,
        other,
        project,
        team,
        channel,
        ticket,
        doc,
        group,
        dm,
    }
}

/// One write to each table the permission gate (migration 0008) and the Doc access list (0009) watch, as plain SQL: the
/// triggers are the net under every writer, present and future.
fn writes(w: &World) -> Vec<(&'static str, Vec<String>)> {
    let (m, o) = (w.member.id, w.other.id);
    let (p, t, c, g, d, dm) = (w.project, w.team, w.channel, w.group, w.doc, w.dm);
    let (ws, admin) = (w.env.ws, w.env.owner.id);
    vec![
        (
            "workspace_members",
            vec![format!(
                "UPDATE penfii.workspace_members SET role='ADMIN' WHERE user_id='{o}'"
            )],
        ),
        (
            "channel_members",
            vec![format!(
                "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES ('{c}','{o}','MEMBER')"
            )],
        ),
        (
            "dm_members",
            vec![format!(
                "INSERT INTO penfii.dm_members(conversation_id,user_id) VALUES ('{dm}','{o}')"
            )],
        ),
        (
            "project_user_grants",
            vec![format!(
                "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ('{p}','{o}','VIEWER')"
            )],
        ),
        (
            "project_group_grants",
            vec![format!(
                "INSERT INTO penfii.project_group_grants(project_id,group_id,role) VALUES ('{p}','{g}','VIEWER')"
            )],
        ),
        (
            "project_teams",
            vec![format!(
                "INSERT INTO penfii.project_teams(project_id,team_id) VALUES ('{p}','{t}')"
            )],
        ),
        (
            "team_members",
            vec![format!(
                "INSERT INTO penfii.team_members(team_id,user_id,role) VALUES ('{t}','{o}','MEMBER')"
            )],
        ),
        (
            "group_members",
            vec![format!(
                "INSERT INTO penfii.group_members(group_id,user_id) VALUES ('{g}','{o}')"
            )],
        ),
        (
            "groups",
            vec![format!(
                "UPDATE penfii.groups SET deleted_at=now() WHERE id='{g}'"
            )],
        ),
        (
            "teams",
            vec![format!(
                "UPDATE penfii.teams SET archived_at=now() WHERE id='{t}'"
            )],
        ),
        (
            "projects",
            vec![format!(
                "UPDATE penfii.projects SET archived_at=now() WHERE id='{p}'"
            )],
        ),
        // PFI-156 (Project and channel lifecycle): each mark is a column of its own, and each way in and out of it moves the
        // version. The Project is put back before the Ticket below is written (an archived Project takes no writes).
        (
            "projects:unarchived",
            vec![format!(
                "UPDATE penfii.projects SET archived_at=NULL, archived_by=NULL WHERE id='{p}'"
            )],
        ),
        (
            "projects:trashed_at",
            vec![format!(
                "UPDATE penfii.projects SET trashed_at=now(), trashed_by='{admin}' WHERE id='{p}'"
            )],
        ),
        (
            "projects:restored",
            vec![format!(
                "UPDATE penfii.projects SET trashed_at=NULL, trashed_by=NULL WHERE id='{p}'"
            )],
        ),
        (
            "channels",
            vec![format!(
                "UPDATE penfii.channels SET visibility='PUBLIC' WHERE id='{c}'"
            )],
        ),
        (
            "channels:archived_at",
            vec![format!(
                "UPDATE penfii.channels SET archived_at=now(), archived_by='{admin}' WHERE id='{c}'"
            )],
        ),
        (
            "channels:unarchived",
            vec![format!(
                "UPDATE penfii.channels SET archived_at=NULL, archived_by=NULL WHERE id='{c}'"
            )],
        ),
        (
            "channels:trashed_at",
            vec![format!(
                "UPDATE penfii.channels SET trashed_at=now(), trashed_by='{admin}' WHERE id='{c}'"
            )],
        ),
        (
            "channels:restored",
            vec![format!(
                "UPDATE penfii.channels SET trashed_at=NULL, trashed_by=NULL WHERE id='{c}'"
            )],
        ),
        (
            "tickets",
            vec![format!(
                "UPDATE penfii.tickets SET trashed_at=now() WHERE id='{}'",
                w.ticket
            )],
        ),
        (
            "users",
            vec![format!(
                "UPDATE penfii.users SET disabled_at=now() WHERE id='{o}'"
            )],
        ),
        (
            "doc_page_participants",
            vec![format!(
                "INSERT INTO penfii.doc_page_participants(page_id,user_id,access_role) VALUES ('{d}','{o}','VIEWER')"
            )],
        ),
        (
            "doc_pages",
            vec![format!(
                "UPDATE penfii.doc_pages SET visibility='WORKSPACE' WHERE id='{d}'"
            )],
        ),
        // A person who leaves: their own version changes with the rows too (the Workspace is no longer in it).
        (
            "(leaving)",
            vec![format!(
                "DELETE FROM penfii.workspace_members WHERE user_id='{m}' AND workspace_id='{ws}'"
            )],
        ),
    ]
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_table_the_permission_gate_watches_moves_the_version_of_a_member(pool: PgPool) {
    let w = world(pool.clone()).await;
    // The tables with a trigger are exactly the tables this test writes to: a trigger added for a new table fails here
    // until it has a write above.
    let watched: BTreeSet<String> = sqlx::query_scalar(
        "SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE t.tgname IN ('permission_gate', 'access_version') AND NOT t.tgisinternal",
    )
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .collect();
    let written: BTreeSet<String> = writes(&w)
        .iter()
        .filter(|(table, _)| !table.starts_with('('))
        .map(|(table, _)| table.split(':').next().unwrap().to_string())
        .collect();
    assert_eq!(
        watched, written,
        "the tables with a permission trigger and the tables written below"
    );
    // The lifecycle columns of PFI-156 are inside what the triggers watch: a Project's trigger names both marks (it fires on
    // a column, so a new column is not watched until it is named), a channel's fires on every update.
    let project_trigger: String = sqlx::query_scalar(
        "SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t
          WHERE t.tgrelid = 'penfii.projects'::regclass AND t.tgname = 'permission_gate'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    for column in ["archived_at", "trashed_at"] {
        assert!(project_trigger.contains(column), "{project_trigger}");
    }
    let channel_trigger: String = sqlx::query_scalar(
        "SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t
          WHERE t.tgrelid = 'penfii.channels'::regclass AND t.tgname = 'permission_gate'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!channel_trigger.contains(" WHEN "), "{channel_trigger}");

    for (table, statements) in writes(&w) {
        let before = version(&pool, w.other.id).await;
        let counter_before = counter(&pool, w.env.ws).await;
        for statement in &statements {
            sqlx::query(statement)
                .execute(&pool)
                .await
                .unwrap_or_else(|e| panic!("{table}: {statement}: {e}"));
        }
        let after = version(&pool, w.other.id).await;
        if table == "(leaving)" {
            // Leaving: the leaver's own set of Workspaces changed.
            assert_ne!(version(&pool, w.member.id).await, before);
            continue;
        }
        assert_ne!(
            before, after,
            "a write to {table} left the version as it was"
        );
        assert_eq!(
            counter(&pool, w.env.ws).await,
            counter_before + 1,
            "{table}: the counter goes up by one for one change"
        );
    }
    assert_eq!(marks(&pool).await, 0, "no mark is left behind");
}

/// A channel row also holds what describes it. The gate of migration 0008 still takes its lock for every update of the row,
/// but only a change of something that decides access marks the Workspace.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_channel_edit_that_describes_it_leaves_the_version_and_each_access_column_moves_it(
    pool: PgPool,
) {
    let w = world(pool.clone()).await;
    let (ws, channel, project, team) = (w.env.ws, w.channel, w.project, w.team);

    // Name, description and topic, written as SQL and through the web route: nothing moves, nothing is marked.
    // (The route changes the description only: the name of a channel has no route in this version.)
    let (before, counter_before) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    sqlx::query(
        "UPDATE penfii.channels SET name='renamed', description='d', topic='t' WHERE id=$1",
    )
    .bind(channel)
    .execute(&pool)
    .await
    .unwrap();
    let renamed = w
        .env
        .call(
            &w.env.owner,
            "PATCH",
            &format!("/v1/channels/{channel}"),
            Some(json!({"description": "described through the route"})),
        )
        .await;
    assert!(renamed.status.is_success(), "{}", renamed.body);
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (before, counter_before),
        "a description edit moved the version"
    );
    assert_eq!(marks(&pool).await, 0);

    // The gate's own lock is still taken by an update that does not mark: a writer that holds the lock exclusively (a step)
    // makes it wait, and it goes on when the lock is released.
    let mut step = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(penfii.permission_gate_key($1))")
        .bind(ws)
        .execute(&mut *step)
        .await
        .unwrap();
    let mut edit = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout = '200ms'")
        .execute(&mut *edit)
        .await
        .unwrap();
    let waited = sqlx::query("UPDATE penfii.channels SET topic='waits' WHERE id=$1")
        .bind(channel)
        .execute(&mut *edit)
        .await;
    assert!(
        waited.is_err(),
        "an update of the description did not wait for the exclusive lock of the Workspace"
    );
    edit.rollback().await.unwrap();
    step.rollback().await.unwrap();

    // Through the route, a change of the visibility is counted by the row trigger: the command only takes the gate.
    for visibility in ["PUBLIC", "PRIVATE"] {
        let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
        let changed = w
            .env
            .call(
                &w.env.owner,
                "PATCH",
                &format!("/v1/channels/{channel}"),
                Some(json!({"visibility": visibility})),
            )
            .await;
        assert!(changed.status.is_success(), "{}", changed.body);
        assert_ne!(version(&pool, w.other.id).await, before, "{visibility}");
        assert_eq!(counter(&pool, ws).await, counter_before + 1, "{visibility}");
    }

    // Each column that decides access, one at a time, moves the version by one step.
    let statements = [
        (
            "visibility",
            format!("UPDATE penfii.channels SET visibility='PUBLIC' WHERE id='{channel}'"),
        ),
        (
            "project_id",
            format!("UPDATE penfii.channels SET project_id='{project}' WHERE id='{channel}'"),
        ),
        (
            "team_id",
            format!("UPDATE penfii.channels SET team_id='{team}' WHERE id='{channel}'"),
        ),
        (
            "archived_at",
            format!("UPDATE penfii.channels SET archived_at=now() WHERE id='{channel}'"),
        ),
        (
            "archived_at cleared",
            format!("UPDATE penfii.channels SET archived_at=NULL WHERE id='{channel}'"),
        ),
        (
            "allow_member_invites",
            format!("UPDATE penfii.channels SET allow_member_invites=true WHERE id='{channel}'"),
        ),
    ];
    for (column, statement) in statements {
        let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
        sqlx::query(&statement)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{column}: {statement}: {e}"));
        assert_ne!(
            version(&pool, w.other.id).await,
            before,
            "a change of {column} left the version as it was"
        );
        assert_eq!(counter(&pool, ws).await, counter_before + 1, "{column}");
    }

    // A change of an access column together with a rename is one change that marks.
    let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
    sqlx::query("UPDATE penfii.channels SET name='both', visibility='PRIVATE' WHERE id=$1")
        .bind(channel)
        .execute(&pool)
        .await
        .unwrap();
    assert_ne!(version(&pool, w.other.id).await, before);
    assert_eq!(counter(&pool, ws).await, counter_before + 1);

    // A delete always marks.
    let gone = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.conversations(id, workspace_id, kind) VALUES ($1, $2, 'CHANNEL')",
    )
    .bind(gone)
    .bind(ws)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.channels(id, name, visibility) VALUES ($1, 'gone', 'PUBLIC')")
        .bind(gone)
        .execute(&pool)
        .await
        .unwrap();
    let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
    sqlx::query("DELETE FROM penfii.channels WHERE id=$1")
        .bind(gone)
        .execute(&pool)
        .await
        .unwrap();
    assert_ne!(version(&pool, w.other.id).await, before);
    assert_eq!(counter(&pool, ws).await, counter_before + 1);
    assert_eq!(marks(&pool).await, 0);
}

/// An update of `statement` waits for a writer that holds the Workspace's gate exclusively (an Automation step): the gate of
/// migration 0008 is taken by every change of a watched row, also by one that is not counted.
async fn waits_for_the_gate(pool: &PgPool, workspace: Uuid, statement: &str) -> bool {
    let mut step = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(penfii.permission_gate_key($1))")
        .bind(workspace)
        .execute(&mut *step)
        .await
        .unwrap();
    let mut edit = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout = '200ms'")
        .execute(&mut *edit)
        .await
        .unwrap();
    let waited = sqlx::query(statement).execute(&mut *edit).await.is_err();
    edit.rollback().await.unwrap();
    step.rollback().await.unwrap();
    waited
}

/// A group's name decides nobody's access; its deletion and the Team that holds its members do (the grants of a group read
/// both).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_group_rename_leaves_the_version_and_the_columns_that_decide_access_move_it(
    pool: PgPool,
) {
    let w = world(pool.clone()).await;
    let (ws, group, team) = (w.env.ws, w.group, w.team);
    let (before, counter_before) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let rename = format!("UPDATE penfii.groups SET name='renamed' WHERE id='{group}'");
    sqlx::query(&rename).execute(&pool).await.unwrap();
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (before, counter_before),
        "a group rename moved the version"
    );
    assert_eq!(marks(&pool).await, 0);
    assert!(
        waits_for_the_gate(&pool, ws, &rename.replace("renamed", "again")).await,
        "a group rename did not wait for the exclusive lock of the Workspace"
    );

    for (column, statement) in [
        (
            "system_team_id",
            format!("UPDATE penfii.groups SET system_team_id='{team}' WHERE id='{group}'"),
        ),
        (
            "system_team_id cleared",
            format!("UPDATE penfii.groups SET system_team_id=NULL WHERE id='{group}'"),
        ),
        (
            "deleted_at",
            format!("UPDATE penfii.groups SET deleted_at=now() WHERE id='{group}'"),
        ),
        (
            "deleted_at cleared",
            format!("UPDATE penfii.groups SET deleted_at=NULL WHERE id='{group}'"),
        ),
        (
            "rename with deleted_at",
            format!("UPDATE penfii.groups SET name='both', deleted_at=now() WHERE id='{group}'"),
        ),
    ] {
        let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
        sqlx::query(&statement)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{column}: {statement}: {e}"));
        assert_ne!(
            version(&pool, w.other.id).await,
            before,
            "a change of {column} left the version as it was"
        );
        assert_eq!(counter(&pool, ws).await, counter_before + 1, "{column}");
    }

    let (before, counter_before) = (version(&pool, w.other.id).await, counter(&pool, ws).await);
    sqlx::query("DELETE FROM penfii.groups WHERE id=$1")
        .bind(group)
        .execute(&pool)
        .await
        .unwrap();
    assert_ne!(version(&pool, w.other.id).await, before);
    assert_eq!(counter(&pool, ws).await, counter_before + 1);
    assert_eq!(marks(&pool).await, 0);
}

/// A Team's name and description decide nobody's access (the Team's own trigger fires on its archive only), and the command
/// that edits them takes the gate without counting a change.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_edit_through_the_route_leaves_the_version_and_its_archive_moves_it(pool: PgPool) {
    let w = world(pool.clone()).await;
    let (ws, team) = (w.env.ws, w.team);
    let (before, counter_before) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let edited = w
        .env
        .call(
            &w.env.owner,
            "PATCH",
            &format!("/v1/workspaces/{ws}/teams/{team}"),
            Some(json!({"name": "Crew renamed", "description": "what the crew does"})),
        )
        .await;
    assert!(edited.status.is_success(), "{}", edited.body);
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (before, counter_before),
        "a Team edit moved the version"
    );
    assert_eq!(marks(&pool).await, 0);

    for archive in ["archive", "restore"] {
        let (before, counter_before) =
            (version(&pool, w.member.id).await, counter(&pool, ws).await);
        let reply = w
            .env
            .call(
                &w.env.owner,
                "POST",
                &format!("/v1/workspaces/{ws}/teams/{team}/{archive}"),
                None,
            )
            .await;
        assert!(reply.status.is_success(), "{archive}: {}", reply.body);
        assert_ne!(version(&pool, w.member.id).await, before, "{archive}");
        assert_eq!(counter(&pool, ws).await, counter_before + 1, "{archive}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_write_that_decides_no_access_leaves_the_version_alone(pool: PgPool) {
    let w = world(pool.clone()).await;
    let ws = w.env.ws;
    let (before, counter_before) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let ticket = w.ticket;
    let steps = [
        format!("UPDATE penfii.tickets SET title='After', updated_at=now() WHERE id='{ticket}'"),
        format!(
            "UPDATE penfii.doc_pages SET content_md='saved', revision_no=revision_no+1, updated_at=now() WHERE id='{}'",
            w.doc
        ),
        format!(
            "UPDATE penfii.projects SET name='Renamed' WHERE id='{}'",
            w.project
        ),
        format!(
            "UPDATE penfii.users SET display_name='Someone' WHERE id='{}'",
            w.member.id
        ),
        format!(
            "UPDATE penfii.conversations SET last_message_seq = last_message_seq + 1 WHERE id='{}'",
            w.channel
        ),
    ];
    for step in steps {
        sqlx::query(&step)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("{step}: {e}"));
    }
    let posted = w
        .env
        .call(
            &w.owner(),
            "POST",
            &format!("/v1/conversations/{}/messages", w.channel),
            Some(json!({"bodyMd": "hello"})),
        )
        .await;
    assert!(posted.status.is_success(), "{}", posted.body);
    assert_eq!(version(&pool, w.member.id).await, before);
    assert_eq!(counter(&pool, ws).await, counter_before);
}

impl World {
    fn owner(&self) -> Person {
        Person {
            id: self.env.owner.id,
            email: self.env.owner.email.clone(),
            cookie: self.env.owner.cookie.clone(),
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_in_another_workspace_does_not_move_the_version(pool: PgPool) {
    let w = world(pool.clone()).await;
    let before = version(&pool, w.member.id).await;
    // A second Workspace the member does not belong to, with a member of its own.
    let other_ws = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.workspaces(id, name, time_zone) VALUES ($1, 'Elsewhere', 'UTC')",
    )
    .bind(other_ws)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.workspace_members(workspace_id, user_id, role) VALUES ($1, $2, 'MEMBER')")
        .bind(other_ws)
        .bind(w.other.id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.workspace_members SET role='ADMIN' WHERE workspace_id=$1")
        .bind(other_ws)
        .execute(&pool)
        .await
        .unwrap();
    assert_ne!(counter(&pool, other_ws).await, 0);
    assert_eq!(version(&pool, w.member.id).await, before);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_counter_is_raised_once_at_commit_and_not_by_a_change_that_was_rolled_back(
    pool: PgPool,
) {
    let w = world(pool.clone()).await;
    let ws = w.env.ws;
    let (o, p) = (w.other.id, w.project);
    let (before, c0) = (version(&pool, w.member.id).await, counter(&pool, ws).await);

    // Rolled back: nothing counted, no mark left.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(p)
    .bind(o)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(
        (
            version(&pool, w.member.id).await,
            counter(&pool, ws).await,
            marks(&pool).await
        ),
        (before.clone(), c0, 0)
    );

    // A savepoint that is rolled back marks nothing; the rest of the transaction does.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SAVEPOINT s").execute(&mut *tx).await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(p)
    .bind(o)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("ROLLBACK TO s")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.tickets SET title='x' WHERE id=$1")
        .bind(w.ticket)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        (
            version(&pool, w.member.id).await,
            counter(&pool, ws).await,
            marks(&pool).await
        ),
        (before.clone(), c0, 0),
        "the savepoint's mark went with it"
    );

    // Many changes in one transaction: one step, and not before the commit is visible to anyone.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(p)
    .bind(o)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.team_members(team_id,user_id,role) VALUES ($1,$2,'MEMBER')")
        .bind(w.team)
        .bind(o)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.projects SET archived_at=now() WHERE id=$1")
        .bind(p)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (before.clone(), c0),
        "uncommitted changes are not in the version"
    );
    tx.commit().await.unwrap();
    assert_eq!(counter(&pool, ws).await, c0 + 1);
    assert_ne!(version(&pool, w.member.id).await, before);
    assert_eq!(marks(&pool).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_service_that_changes_access_without_a_watched_row_marks_it_through_the_platform(
    pool: PgPool,
) {
    use penfii_core::platform::{ChangeOf, access_changed, permission_change_gate};
    let w = world(pool.clone()).await;
    let ws = w.env.ws;
    let (before, c0) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let mut tx = pool.begin().await.unwrap();
    access_changed(&mut tx, ws).await.unwrap();
    access_changed(&mut tx, ws).await.unwrap();
    tx.commit().await.unwrap();
    let once = version(&pool, w.member.id).await;
    assert_ne!(once, before);
    assert_eq!(
        counter(&pool, ws).await,
        c0 + 1,
        "two marks in one transaction count once"
    );
    // The gate every service already calls first marks too, for each kind of parent, and a parent that is not there marks nothing.
    for of in [
        ChangeOf::Workspace(ws),
        ChangeOf::Project(w.project),
        ChangeOf::Conversation(w.channel),
        ChangeOf::Team(w.team),
        ChangeOf::Ticket(w.ticket),
        ChangeOf::Group(w.group),
    ] {
        let (version_before, counter_before) =
            (version(&pool, w.member.id).await, counter(&pool, ws).await);
        let mut tx = pool.begin().await.unwrap();
        permission_change_gate(&mut tx, of).await.unwrap();
        tx.commit().await.unwrap();
        assert_ne!(version(&pool, w.member.id).await, version_before, "{of:?}");
        assert_eq!(counter(&pool, ws).await, counter_before + 1, "{of:?}");
    }
    let (version_before, counter_before) =
        (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let mut tx = pool.begin().await.unwrap();
    permission_change_gate(&mut tx, ChangeOf::Project(Uuid::new_v4()))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (version_before, counter_before)
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_writers_that_commit_together_both_count_and_never_deadlock(pool: PgPool) {
    let w = world(pool.clone()).await;
    let ws = w.env.ws;
    let c0 = counter(&pool, ws).await;
    // Each transaction changes the rows of the other first (opposite order); the counter is locked last by both.
    let (a, b) = (w.member.id, w.other.id);
    let mut tx1 = pool.begin().await.unwrap();
    let mut tx2 = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(w.project)
    .bind(a)
    .execute(&mut *tx1)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(w.project)
    .bind(b)
    .execute(&mut *tx2)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.team_members(team_id,user_id,role) VALUES ($1,$2,'MEMBER')")
        .bind(w.team)
        .bind(b)
        .execute(&mut *tx1)
        .await
        .unwrap();
    sqlx::query("INSERT INTO penfii.team_members(team_id,user_id,role) VALUES ($1,$2,'MEMBER')")
        .bind(w.team)
        .bind(a)
        .execute(&mut *tx2)
        .await
        .unwrap();
    let (r1, r2) = tokio::join!(tx1.commit(), tx2.commit());
    r1.unwrap();
    r2.unwrap();
    assert_eq!(counter(&pool, ws).await, c0 + 2);
    assert_eq!(marks(&pool).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn me_and_user_ready_carry_the_version_and_a_change_made_through_the_api_moves_it(
    pool: PgPool,
) {
    let w = world(pool.clone()).await;
    let env = &w.env;
    let me = env.call(&w.member, "GET", "/v1/me", None).await;
    assert!(me.status.is_success(), "{}", me.body);
    assert_eq!(
        me.body["accessVersion"],
        json!(version(&pool, w.member.id).await)
    );
    assert_eq!(
        me.body["id"],
        json!(w.member.id),
        "the person is still in the same object"
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = env.app.clone();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let ready = |cookie: String| async move {
        let mut request = format!("ws://{addr}/v1/ws/user")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("cookie", cookie.parse().unwrap());
        request
            .headers_mut()
            .insert("origin", format!("http://{addr}").parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let frame = socket.next().await.unwrap().unwrap();
        let frame: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "user.ready");
        (frame["accessVersion"].as_str().unwrap().to_string(), socket)
    };
    let (first, mut socket) = ready(w.member.cookie.clone()).await;
    assert_eq!(first, me.body["accessVersion"].as_str().unwrap());

    // A change that has not committed is not in the version a socket opened now is told; the commit is.
    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES ($1,$2,'VIEWER')",
    )
    .bind(w.project)
    .bind(w.member.id)
    .execute(&mut *tx)
    .await
    .unwrap();
    let (during, _during_socket) = ready(w.member.cookie.clone()).await;
    assert_eq!(
        during, first,
        "the version of a transaction that is still open"
    );
    tx.commit().await.unwrap();
    let (after, _after_socket) = ready(w.member.cookie.clone()).await;
    assert_ne!(after, first);
    let me_after = env.call(&w.member, "GET", "/v1/me", None).await;
    assert_eq!(me_after.body["accessVersion"], json!(after));

    // And a role given through the web route (the owner's PUT) moves it for the person it concerns, and only for those in the Workspace.
    let granted = env
        .call(
            &env.owner,
            "PUT",
            &format!("/v1/projects/{}/grants/{}", w.project, w.other.id),
            Some(json!({"role": "EDITOR"})),
        )
        .await;
    assert!(granted.status.is_success(), "{}", granted.body);
    let other_after = env.call(&w.other, "GET", "/v1/me", None).await;
    assert_ne!(other_after.body["accessVersion"], json!(first));
    drop(socket.close(None).await);
}

/// PFI-156: archive, unarchive, trash and restore of a Project and of a channel, run as the web route runs them, each move
/// the version of the people of the Workspace by one step. The commands take `permission_change_gate` first (which marks) and
/// the triggers on `archived_at`/`trashed_at` mark again; the two count once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_lifecycle_commands_of_a_project_and_a_channel_move_the_version(pool: PgPool) {
    let w = world(pool.clone()).await;
    let env = &w.env;
    let ws = env.ws;
    let (project, channel) = (w.project, w.channel);
    for (kind, id, words) in [
        (
            "projects",
            project,
            ["archive", "unarchive", "trash", "restore-from-trash"],
        ),
        (
            "channels",
            channel,
            ["archive", "unarchive", "trash", "restore-from-trash"],
        ),
    ] {
        for word in words {
            let (before, counter_before) =
                (version(&pool, w.member.id).await, counter(&pool, ws).await);
            let reply = env
                .call(
                    &env.owner,
                    "POST",
                    &format!("/v1/{kind}/{id}/commands/{word}"),
                    None,
                )
                .await;
            assert!(reply.status.is_success(), "{kind} {word}: {}", reply.body);
            assert_ne!(
                version(&pool, w.member.id).await,
                before,
                "{kind} {word} left the version as it was"
            );
            assert_eq!(
                counter(&pool, ws).await,
                counter_before + 1,
                "{kind} {word}: one step"
            );
            let me = env.call(&w.member, "GET", "/v1/me", None).await;
            assert_ne!(me.body["accessVersion"], json!(before), "{kind} {word}");
        }
    }
    assert_eq!(marks(&pool).await, 0);
    // A command that is refused changes nothing.
    let (before, counter_before) = (version(&pool, w.member.id).await, counter(&pool, ws).await);
    let refused = env
        .call(
            &w.member,
            "POST",
            &format!("/v1/projects/{project}/commands/trash"),
            None,
        )
        .await;
    assert!(!refused.status.is_success(), "{}", refused.body);
    assert_eq!(
        (version(&pool, w.member.id).await, counter(&pool, ws).await),
        (before, counter_before)
    );
}
