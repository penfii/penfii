//! PFI-294: `admin-cli after-restore`. A backup here is a copy of every table, and restoring puts all of them back, so
//! what happens after the backup is lost exactly as with `pg_restore`, and what somebody still holds from it is real.

use std::collections::BTreeSet;

use super::automation_engine::{active_rule, move_to, retitle, runs, settle, status_of, ticket_in};
use super::board_realtime::{Live, connect, next_frame, open_board_after, ticket};
use super::project_change_locks::waiting_for_locks;
use super::{World, call, channel, get_as, invite_member, new_project, send};
use crate::mcp_oauth::{add_member, modern_call, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};
use axum::http::StatusCode;
use futures_util::SinkExt;
use penfii_core::CoreError;
use penfii_core::after_restore::{COMPARED, Steps, run, run_with};
use penfii_core::conversation::queries::list_changes;
use penfii_core::work::{RestoreInput, project_feed_head, restore_ticket};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::Duration;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

const NEVER: Duration = Duration::from_secs(100 * 3600);

async fn tables(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT relname::text FROM pg_class WHERE relnamespace = 'penfii'::regnamespace AND relkind = 'r' ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn back_up(pool: &PgPool) {
    let mut sql = "CREATE SCHEMA backup;".to_owned();
    for table in tables(pool).await {
        sql += &format!("CREATE TABLE backup.{table} AS TABLE penfii.{table};");
    }
    sqlx::raw_sql(&sql).execute(pool).await.unwrap();
}

async fn restore(pool: &PgPool) {
    let tables = tables(pool).await;
    // No trigger or foreign key takes part, as with a dump.
    let mut sql = format!(
        "BEGIN; SET LOCAL session_replication_role = replica; TRUNCATE {};",
        tables
            .iter()
            .map(|table| format!("penfii.{table}"))
            .collect::<Vec<_>>()
            .join(", ")
    );
    for table in tables {
        sql += &format!(
            "INSERT INTO penfii.{table} OVERRIDING SYSTEM VALUE SELECT * FROM backup.{table};"
        );
    }
    sqlx::raw_sql(&(sql + "COMMIT"))
        .execute(pool)
        .await
        .unwrap();
}

/// A digest of every row of every table. `moved`: the counters of the command read as that much lower, and the positions
/// are left out, so it is the digest from before the command exactly when nothing else changed.
async fn digest(pool: &PgPool, moved: Option<i64>) -> Vec<(String, i64, Option<String>)> {
    let mut digests = Vec::new();
    for table in tables(pool).await {
        let mut row = "to_jsonb(t)".to_owned();
        if let Some(step) = moved {
            if table == "workspace_access_versions" {
                continue;
            }
            row = format!(
                "({row} - '{{change_floor,last_change_seq,replay_floor_seq,last_message_seq}}'::text[])"
            );
            for compared in COMPARED.iter().filter(|c| c.table == table) {
                let column = compared.column;
                row = format!("({row} || jsonb_build_object('{column}', t.{column} - {step}))");
            }
        }
        let (rows, digest) = sqlx::query_as(&format!(
            "SELECT count(*), md5(string_agg(md5({row}::text), '' ORDER BY md5({row}::text))) FROM penfii.{table} t"
        ))
        .fetch_one(pool)
        .await
        .unwrap();
        digests.push((table, rows, digest));
    }
    digests
}

fn steps((changes, revisions): (i64, i64)) -> Steps {
    Steps::exactly(changes, revisions).unwrap()
}

/// What a tab or an app kept: positions in a conversation and in a Project, and the person's access version.
struct Held {
    conversation: i64,
    project: i64,
    access: Value,
}

struct Place<'a> {
    world: &'a World,
    live: Live,
    talk: Uuid,
    empty: Uuid,
    project: String,
}

impl Place<'_> {
    async fn work(&self, times: usize) {
        for _ in 0..times {
            let (status, body) = send(
                self.world,
                &self.world.owner_cookie,
                self.talk,
                "said",
                None,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            let key = Uuid::new_v4().to_string();
            ticket(self.world, &self.project, &key, json!({"title": "Done"})).await;
        }
    }

    async fn head(&self) -> i64 {
        project_feed_head(&self.world.pool, self.project.parse().unwrap())
            .await
            .unwrap()
    }

    async fn held(&self) -> Held {
        let (status, me) = get_as(self.world, &self.world.owner_cookie, "/v1/me").await;
        assert_eq!(status, StatusCode::OK, "{me}");
        let conversation =
            sqlx::query_scalar("SELECT last_change_seq FROM penfii.conversations WHERE id = $1")
                .bind(self.talk)
                .fetch_one(&self.world.pool)
                .await
                .unwrap();
        Held {
            conversation,
            project: self.head().await,
            access: me["accessVersion"].clone(),
        }
    }

    async fn conversation_socket(
        &self,
        conversation: Uuid,
        after: i64,
    ) -> super::board_realtime::Ws {
        let path = format!("/v1/ws?conversationId={conversation}");
        let mut ws = connect(&self.live, &self.world.owner_cookie, &path).await;
        let hello = json!({"v": 1, "type": "hello", "afterChangeSeq": after});
        ws.send(WsMessage::Text(hello.to_string().into()))
            .await
            .unwrap();
        ws
    }

    /// Everybody who comes back with what they held is told to read again.
    async fn reads_again(&self, held: &Held) {
        let mut ws = self.conversation_socket(self.talk, held.conversation).await;
        let frame = next_frame(&mut ws).await.expect("a frame");
        assert_eq!(frame["type"], "resync_required", "{frame}");
        let listed = list_changes(
            &self.world.pool,
            self.world.owner_id,
            self.talk,
            Some(held.conversation),
            None,
        )
        .await;
        assert!(
            matches!(
                listed,
                Err(CoreError::Conflict {
                    code: "resync_required",
                    ..
                })
            ),
            "{listed:?}"
        );
        let owner = &self.world.owner_cookie;
        let (_ws, before, ready) =
            open_board_after(&self.live, owner, &self.project, held.project).await;
        assert_eq!(before.len(), 1, "{before:?}");
        assert_eq!(before[0]["type"], "project.resync_required");
        assert_eq!(ready["headSeq"], self.head().await);
        assert_ne!(self.held().await.access, held.access);
    }
}

async fn positions_from_before(pool: PgPool, first: (i64, i64), second: (i64, i64)) {
    let world = &World::new(pool.clone()).await;
    let place = Place {
        world,
        live: Live::beating(world, NEVER).await,
        talk: channel(world, world.workspace_id, "talk", "PUBLIC").await,
        empty: channel(world, world.workspace_id, "empty", "PUBLIC").await,
        project: new_project(world, world.workspace_id, "Restored").await.0,
    };
    place.work(1).await;
    // As a Workspace in which access never changed.
    sqlx::query("DELETE FROM penfii.workspace_access_versions")
        .execute(&pool)
        .await
        .unwrap();
    let backup = place.held().await;
    back_up(&pool).await;
    place.work(3).await;
    let lost = place.held().await;

    // Without the command the numbers of the lost work are given again: nobody would notice.
    restore(&pool).await;
    assert_eq!(place.held().await.access, backup.access);
    run_with(&pool, true, steps(first)).await.unwrap();
    let start = place.head().await;
    assert_eq!(start, backup.project + 1 + first.0);
    place.work(5).await;
    place.reads_again(&lost).await;
    place.reads_again(&backup).await;
    // New changes follow each other, and whoever starts from the new number gets them.
    let owner = &world.owner_cookie;
    let (_ws, frames, _) = open_board_after(&place.live, owner, &place.project, start).await;
    let numbers: Vec<i64> = frames
        .iter()
        .map(|f| f["changeSeq"].as_i64().unwrap())
        .collect();
    assert_eq!(numbers, (start + 1..=start + 5).collect::<Vec<_>>());
    let after_first = place.held().await;

    // The same backup once more, with another step. Then the command twice in a row.
    restore(&pool).await;
    run_with(&pool, true, steps(second)).await.unwrap();
    place.work(5).await;
    place.reads_again(&lost).await;
    place.reads_again(&after_first).await;
    let after_second = place.held().await;
    run_with(&pool, true, steps(first)).await.unwrap();
    let start = place.head().await;
    place.reads_again(&after_second).await;
    place.work(1).await;
    assert_eq!(place.head().await, start + 1);

    // A reader with nothing stays connected to a conversation with nothing, and gets what is written then.
    let mut ws = place.conversation_socket(place.empty, 0).await;
    ws.send(WsMessage::Ping(vec![1].into())).await.unwrap();
    let pong = futures_util::StreamExt::next(&mut ws)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(pong, WsMessage::Pong(_)), "{pong:?}");
    let path = format!("/v1/conversations/{}/messages", place.empty);
    let body = json!({"bodyMd": "First", "threadRootId": null, "replyToId": null});
    let (status, body, _) = call(
        &place.live.app,
        "POST",
        &path,
        Some(owner),
        Some("first"),
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let frame = next_frame(&mut ws).await.expect("the message");
    assert_eq!(frame["type"], "conversation.change", "{frame}");
    place.live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn positions_from_before_a_restore_are_read_again(pool: PgPool) {
    positions_from_before(pool, (1 << 40, 100_000), ((1 << 41) - 1, 999_999)).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn positions_from_before_are_read_again_when_the_second_step_is_smaller(pool: PgPool) {
    positions_from_before(pool, ((1 << 41) - 1, 999_999), (1 << 40, 100_000)).await;
}

/// Somebody read a Ticket and a Doc that were changed after the backup. After the restore somebody else changes both as
/// often as they had been, so the same revisions would come again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revision_from_before_a_restore_overwrites_nothing(pool: PgPool) {
    let env = setup(pool.clone()).await;
    set_policy(&env, true, false, false).await;
    let scope =
        "workspace:read ticket:read ticket:write doc:read doc:write conversation:read project:read";
    let token = token_for(&env, &env.owner_cookie, scope).await;
    let web = async |method: &str, path: String, body: Value| {
        let key = Uuid::new_v4().to_string();
        rest(
            &env,
            method,
            &path,
            &env.owner_cookie,
            Some(&key),
            Some(body),
        )
        .await
    };
    let workspace = env.workspace_id;
    let made = web(
        "POST",
        format!("/v1/workspaces/{workspace}/projects"),
        json!({"name": "Restored", "teamIds": []}),
    )
    .await;
    let project = made.body["id"].as_str().unwrap().to_owned();
    let made = web(
        "POST",
        format!("/v1/workspaces/{workspace}/channels"),
        json!({"name": "restored", "visibility": "PUBLIC"}),
    )
    .await;
    let talk = made.body["id"].as_str().unwrap().to_owned();
    let made = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project, "title": "0"}),
    )
    .await;
    let ticket = made["id"].as_str().unwrap().to_owned();
    let text = |value: &str| json!({"format": "markdown", "value": value});
    let made = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": workspace, "title": "0", "content": text("0")}),
    )
    .await;
    let doc = made["id"].as_str().unwrap().to_owned();
    let say = async |times: usize| {
        for _ in 0..times {
            let body = json!({"bodyMd": "said", "threadRootId": null, "replyToId": null});
            let sent = web("POST", format!("/v1/conversations/{talk}/messages"), body).await;
            assert_eq!(sent.status, StatusCode::CREATED, "{:?}", sent.body);
        }
    };
    // Three edits of each; returns the revisions they end at.
    let edit = async |word: &str| {
        let ticket_path = format!("/v1/tickets/{ticket}");
        let doc_path = format!("/v1/docs/{doc}");
        let mut at = (0, 0);
        for n in 0..3 {
            let now = rest(&env, "GET", &ticket_path, &env.owner_cookie, None, None).await;
            let body =
                json!({"expectedRevision": now.body["revisionNo"], "title": format!("{word} {n}")});
            let saved = web("PATCH", ticket_path.clone(), body).await;
            assert_eq!(saved.status, StatusCode::OK, "{:?}", saved.body);
            at.0 = saved.body["revisionNo"].as_i64().unwrap();
            let now = rest(&env, "GET", &doc_path, &env.owner_cookie, None, None).await;
            let body = json!({"expectedRevisionNo": now.body["revisionNo"], "title": word, "contentMd": format!("{word} {n}")});
            let saved = web("PUT", format!("{doc_path}/content"), body).await;
            assert_eq!(saved.status, StatusCode::OK, "{:?}", saved.body);
            at.1 = saved.body["revisionNo"].as_i64().unwrap();
        }
        at
    };

    back_up(&pool).await;
    let (ticket_revision, doc_revision) = edit("lost").await;
    say(2).await;
    restore(&pool).await;
    // As the command runs it: the steps come from the system.
    run(&pool, true).await.unwrap();
    let now = edit("theirs").await;
    say(4).await;
    assert!(now.0 >= ticket_revision + 100_000 && now.1 >= doc_revision + 100_000);

    let stale = web(
        "PATCH",
        format!("/v1/tickets/{ticket}"),
        json!({"expectedRevision": ticket_revision, "title": "mine"}),
    )
    .await;
    assert_eq!(stale.body["code"], "version_conflict", "{:?}", stale.body);
    let stale = web(
        "PATCH",
        format!("/v1/tickets/{ticket}"),
        json!({"expectedRevision": ticket_revision, "descriptionMd": "mine"}),
    )
    .await;
    assert_eq!(stale.body["code"], "version_conflict", "{:?}", stale.body);
    let stale = web(
        "PUT",
        format!("/v1/docs/{doc}/content"),
        json!({"expectedRevisionNo": doc_revision, "title": "mine", "contentMd": "mine"}),
    )
    .await;
    assert_eq!(stale.body["code"], "version_conflict", "{:?}", stale.body);
    let refused = mcp_err(
        &env,
        &token,
        "ticket_update",
        json!({"ticketId": ticket, "expectedRevision": ticket_revision, "title": "mine"}),
    )
    .await;
    assert_eq!(refused, "version_conflict");
    let refused = mcp_err(
        &env,
        &token,
        "doc_save",
        json!({"docId": doc, "expectedRevision": doc_revision, "content": text("mine")}),
    )
    .await;
    assert_eq!(refused, "version_conflict");
    let refused = mcp_err(
        &env,
        &token,
        "conversation_changes_list",
        json!({"conversationId": talk, "afterSeq": 2}),
    )
    .await;
    assert_eq!(refused, "resync_required");

    let kept = mcp_ok(&env, &token, "ticket_get", json!({"ticketId": ticket})).await;
    assert_eq!(kept["title"], "theirs 2");
    let kept = modern_call(&env.app, &token, "doc_get", json!({"docId": doc})).await;
    assert!(kept.body.to_string().contains("theirs 2") && !kept.body.to_string().contains("mine"));
}

/// Rows of every kind that the command moves on, in one Project.
async fn fill(world: &World, project: &str, shown: Uuid) -> Uuid {
    let id: Uuid = project.parse().unwrap();
    let (own, _) = ticket_in(world, project, "Own").await;
    active_rule(
        world,
        project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed"},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "x"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let mut tx = world.pool.begin().await.unwrap();
    for sql in [
        "INSERT INTO penfii.sprints(id,workspace_id,project_id,name,starts_on,ends_on,time_zone,estimate_unit) VALUES ($2,$3,$1,'S','2026-01-01','2026-01-14','UTC','NONE')",
        "INSERT INTO penfii.sprint_archive_schedules(sprint_id,workspace_id,project_id,scheduled_by,due_at,time_zone) VALUES ($2,$3,$1,$4,'2030-01-01','UTC')",
        "INSERT INTO penfii.milestones(id,workspace_id,project_id,name) VALUES ($2,$3,$1,'M')",
        "INSERT INTO penfii.project_views(id,workspace_id,project_id,owner_id,scope,name,layout,definition) VALUES ($2,$3,$1,$4,'PROJECT','V','BOARD','{}')",
        "INSERT INTO penfii.workflow_drafts(project_id,author_id,base_version,body) SELECT $1,$4,1,'{}' WHERE $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL",
        "INSERT INTO penfii.ticket_templates(id,workspace_id,project_id,name,name_key,created_by) VALUES ($2,$3,$1,'T','t',$4)",
        "INSERT INTO penfii.label_groups(id,workspace_id,project_id,name,name_key,created_by) VALUES ($2,$3,$1,'G','g',$4)",
        "INSERT INTO penfii.project_calendars(project_id,time_zone,definition) SELECT $1,'UTC','{}' WHERE $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL AND $4::uuid IS NOT NULL
         ON CONFLICT DO NOTHING",
    ] {
        let sql = if sql.contains("$4") {
            sql.to_owned()
        } else {
            format!("WITH unused AS (SELECT $4::uuid) {sql}")
        };
        sqlx::query(&sql)
            .bind(id)
            .bind(own)
            .bind(world.workspace_id)
            .bind(world.owner_id)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|error| panic!("{error}: {sql}"));
    }
    sqlx::query(
        "INSERT INTO penfii.ticket_mirrors(id,workspace_id,ticket_id,project_id,status_id,sort_key,created_by)
         SELECT gen_random_uuid(),$2,$3,$1,id,1,$4 FROM penfii.workflow_statuses WHERE project_id=$1 AND is_initial",
    )
    .bind(id)
    .bind(world.workspace_id)
    .bind(shown)
    .bind(world.owner_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    own
}

/// A Workspace with rows of every kind, in an open Project, an archived one and one in the trash.
async fn full_world(pool: PgPool) -> World {
    let world = World::new(pool).await;
    let (home, _) = new_project(&world, world.workspace_id, "home").await;
    let (shown, _) = ticket_in(&world, &home, "Shown").await;
    for (name, command) in [
        ("open", None),
        ("old", Some("archive")),
        ("gone", Some("trash")),
    ] {
        let (project, _) = new_project(&world, world.workspace_id, name).await;
        fill(&world, &project, shown).await;
        if let Some(command) = command {
            let path = format!("/v1/projects/{project}/commands/{command}");
            let (status, body, _) = call(
                &world.app,
                "POST",
                &path,
                Some(&world.owner_cookie),
                None,
                None,
            )
            .await;
            assert!(status.is_success(), "{body}");
        }
    }
    let talk = channel(&world, world.workspace_id, "talk", "PUBLIC").await;
    let (status, body) = send(&world, &world.owner_cookie, talk, "said", None, None).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    for sql in [
        "INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content_hash,created_by) VALUES (gen_random_uuid(),$1,'D','WORKSPACE','',$2)",
        "INSERT INTO penfii.doc_templates(id,workspace_id,name,created_by) VALUES (gen_random_uuid(),$1,'D',$2)",
        "INSERT INTO penfii.workspace_ticket_fields(workspace_id,items,updated_by) VALUES ($1,'[]',$2)",
        "INSERT INTO penfii.workspace_mcp_policy(workspace_id,mcp_enabled,allow_write,allow_destructive,allow_administrative,updated_by) VALUES ($1,true,true,false,false,$2)",
        "INSERT INTO penfii.workspace_trash_settings(workspace_id,updated_by) VALUES ($1,$2)",
        "INSERT INTO penfii.project_views(id,workspace_id,owner_id,scope,target_kind,name,layout,definition) VALUES (gen_random_uuid(),$1,$2,'PERSONAL','WORKSPACE','W','BOARD','{}')",
    ] {
        sqlx::query(sql)
            .bind(world.workspace_id)
            .bind(world.owner_id)
            .execute(&world.pool)
            .await
            .unwrap_or_else(|error| panic!("{error}: {sql}"));
    }
    world
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_compared_value_moves_on_and_nothing_else_changes(pool: PgPool) {
    let world = &full_world(pool.clone()).await;
    let (whole, content) = (digest(&pool, None).await, digest(&pool, Some(0)).await);
    let counted = run(&pool, false).await.unwrap();
    assert_eq!(
        digest(&pool, None).await,
        whole,
        "a dry run changes nothing"
    );
    for (counter, rows) in &counted {
        assert!(*rows > 0, "{counter}: the test has no row of it");
    }

    let step = 123_456;
    let applied = run_with(&pool, true, steps((1 << 40, step))).await.unwrap();
    assert_eq!(applied, counted);
    assert_eq!(digest(&pool, Some(step)).await, content);
    // And a second time, on top.
    run_with(&pool, true, steps((1 << 40, step))).await.unwrap();
    assert_eq!(digest(&pool, Some(2 * step)).await, content);
    let (projects, floors): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE change_floor > 1::bigint << 41) FROM penfii.projects",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((projects, floors), (4, 4));
    // Closed Projects are closed to everybody else again.
    let refused =
        sqlx::query("UPDATE penfii.sprints SET version = version + 1 WHERE workspace_id = $1")
            .bind(world.workspace_id)
            .execute(&pool)
            .await;
    assert!(refused.is_err());
}

/// Ended halfway, the command has done nothing. Next to a write that is still open it waits, and moves what was written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_that_is_ended_halfway_changes_nothing_and_a_write_beside_it_is_moved_too(
    pool: PgPool,
) {
    let _world = full_world(pool.clone()).await;
    let start = || {
        let pool = pool.clone();
        tokio::spawn(async move { run_with(&pool, true, steps((1 << 40, 100_000))).await })
    };
    let before = digest(&pool, None).await;
    // The rules are the last of what is moved in an open Project.
    let mut write = pool.begin().await.unwrap();
    let written: (Uuid, i32) = sqlx::query_as(
        "UPDATE penfii.automation_rules SET draft_revision = draft_revision + 1
         WHERE project_id = (SELECT id FROM penfii.projects WHERE name = 'open') RETURNING id, draft_revision",
    )
    .fetch_one(&mut *write)
    .await
    .unwrap();
    let ended = start();
    waiting_for_locks(&pool, 1, &[&ended.abort_handle()]).await;
    ended.abort();
    assert!(ended.await.unwrap_err().is_cancelled());
    assert_eq!(digest(&pool, None).await, before);

    let command = start();
    waiting_for_locks(&pool, 1, &[&command.abort_handle()]).await;
    write.commit().await.unwrap();
    command.await.unwrap().unwrap();
    let now: i32 =
        sqlx::query_scalar("SELECT draft_revision FROM penfii.automation_rules WHERE id = $1")
            .bind(written.0)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(now, written.1 + 100_000);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_counter_near_its_end_refuses_the_whole_command(pool: PgPool) {
    let world = &full_world(pool.clone()).await;
    for (set, back, counter) in [
        (
            "UPDATE penfii.automation_rules SET draft_revision = 2147483647 - 999999 WHERE project_id = (SELECT id FROM penfii.projects WHERE name = 'open')",
            "UPDATE penfii.automation_rules SET draft_revision = 1 WHERE project_id = (SELECT id FROM penfii.projects WHERE name = 'open')",
            "automation_rules.draft_revision",
        ),
        (
            "UPDATE penfii.doc_pages SET revision_no = 9007199254740991 - 999999",
            "UPDATE penfii.doc_pages SET revision_no = 1",
            "doc_pages.revision_no",
        ),
        (
            "UPDATE penfii.projects SET change_floor = 9007199254740991 - (1::bigint << 41) WHERE name = 'open'",
            "UPDATE penfii.projects SET change_floor = 0",
            "projects.change_floor",
        ),
        (
            "UPDATE penfii.conversations SET last_message_seq = 9007199254740991 - (1::bigint << 41) WHERE last_message_seq > 0",
            "UPDATE penfii.conversations SET last_message_seq = 1 WHERE last_message_seq > 0",
            "conversations.last_message_seq",
        ),
    ] {
        sqlx::query(set).execute(&world.pool).await.unwrap();
        let before = digest(&pool, None).await;
        for apply in [false, true] {
            let refused = run(&pool, apply).await;
            let Err(CoreError::Conflict { code, message, .. }) = refused else {
                panic!("{counter}: {refused:?}");
            };
            assert_eq!(code, "counter_exhausted");
            assert!(message.starts_with(counter), "{message}");
            assert_eq!(digest(&pool, None).await, before, "{counter}");
        }
        sqlx::query(back).execute(&world.pool).await.unwrap();
    }
    run(&pool, true).await.unwrap();
}

/// Until the next edit the current revision has no row in the history; "current" is the newest row, and the edit after it
/// is compared with that row, in the history, the activity and the event a rule waits for.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn history_activity_restoring_and_rules_go_on_over_the_gap(pool: PgPool) {
    use penfii_core::work::{revision_detail, revisions, ticket_activity};
    let world = &World::new(pool.clone()).await;
    let owner = world.owner_id;
    let (project, _) = new_project(world, world.workspace_id, "Gap").await;
    let done = status_of(world, &project, "DONE").await;
    let changed = active_rule(
        world,
        &project,
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                "filter": {"field": "status", "operator": "changed"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"text": "was {{event.before.statusCategory}}"}}]}],
            "scope": {"projectIds": [project], "channelIds": []}
        }),
    )
    .await;
    let (ticket, first) = ticket_in(world, &project, "One").await;
    let last = retitle(world, ticket, first, "Two").await;
    settle(world).await;
    run_with(&pool, true, steps((1 << 40, 100_000)))
        .await
        .unwrap();
    let current = last + 100_000;

    let listed = revisions(&pool, owner, ticket, None, None).await.unwrap();
    assert_eq!(listed.items[0].revision_no, last);
    let shown = revision_detail(&pool, owner, ticket, current, false)
        .await
        .unwrap();
    assert_eq!(
        (shown.revision_no, shown.current_revision_no),
        (last, current)
    );
    assert!(shown.changes_to_current.is_empty());
    assert_eq!(shown.changes_from_previous[0].field, "title");
    let between = revision_detail(&pool, owner, ticket, current - 1, false).await;
    assert!(
        matches!(between, Err(CoreError::NotFound)),
        "only the current one"
    );

    let source = |source_revision| RestoreInput {
        source_revision,
        fields: vec!["title".into()],
    };
    let (same, _) = restore_ticket(&pool, owner, ticket, current, source(current), "gap-same")
        .await
        .unwrap();
    assert_eq!(same.ticket.revision_no, current, "nothing to put back");

    move_to(world, ticket, done).await;
    settle(world).await;
    let runs = runs(world, changed).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0].0, "SUCCEEDED", "{runs:?}");
    let activity = ticket_activity(&pool, owner, ticket, None, None)
        .await
        .unwrap();
    let moved = activity
        .items
        .iter()
        .find(|item| item.activity_kind == "ticket.status_changed")
        .unwrap();
    assert_eq!(moved.revision_no, Some(current + 1));
    assert_eq!(moved.changes[0].field, "status", "{:?}", moved.changes);
    let listed = revisions(&pool, owner, ticket, None, None).await.unwrap();
    assert_eq!(listed.items[0].revision_no, current + 1);
    assert_eq!(listed.items[0].changed_fields, ["status"]);
    assert_eq!(listed.items[1].revision_no, last);
    let shown = revision_detail(&pool, owner, ticket, current + 1, false)
        .await
        .unwrap();
    assert_eq!(shown.changes_from_previous[0].field, "status");
    let (back, _) = restore_ticket(
        &pool,
        owner,
        ticket,
        current + 1,
        source(first),
        "gap-first",
    )
    .await
    .unwrap();
    assert_eq!(
        (back.ticket.title.as_str(), back.ticket.revision_no),
        ("One", current + 2)
    );
}

/// An app read a DM up to message 7, of which the backup has 2. What is written after the restore is new to it, and the
/// number it held marks nothing as read that nobody saw.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_number_from_before_a_restore_hides_no_new_message(pool: PgPool) {
    let env = setup(pool.clone()).await;
    set_policy(&env, true, false, false).await;
    let mina = add_member(&env, "mina@penfii.test", "MEMBER").await;
    add_member(&env, "jun@penfii.test", "MEMBER").await;
    let scope = "workspace:read conversation:read conversation:write";
    let token = token_for(&env, &env.owner_cookie, scope).await;
    let dm = async |email: &str| {
        let with = user_id(&env, email).await;
        let path = format!("/v1/workspaces/{}/dms", env.workspace_id);
        let key = Uuid::new_v4().to_string();
        let body = json!({"userIds": [env.owner_id, with]});
        let made = rest(
            &env,
            "POST",
            &path,
            &env.owner_cookie,
            Some(&key),
            Some(body),
        )
        .await;
        made.body["id"].as_str().unwrap().to_owned()
    };
    let (talk, empty) = (dm("mina@penfii.test").await, dm("jun@penfii.test").await);
    let write = async |times: usize, word: &str| {
        for n in 0..times {
            let body =
                json!({"bodyMd": format!("{word} {n}"), "threadRootId": null, "replyToId": null});
            let path = format!("/v1/conversations/{talk}/messages");
            let key = Uuid::new_v4().to_string();
            let sent = rest(&env, "POST", &path, &mina, Some(&key), Some(body)).await;
            assert_eq!(sent.status, StatusCode::CREATED, "{:?}", sent.body);
        }
    };
    let after = async |seq: i64| {
        let args = json!({"conversationId": talk, "afterSeq": seq});
        let page = mcp_ok(&env, &token, "message_list", args).await;
        let messages = page["messages"].as_array().unwrap().clone();
        messages
            .iter()
            .map(|message| message["streamSeq"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    let shown = async |id: &str| {
        let args = json!({"workspaceId": env.workspace_id});
        let overview = mcp_ok(&env, &token, "workspace_overview", args).await;
        let dms = overview["dms"].as_array().unwrap();
        dms.iter().find(|dm| dm["id"] == id).unwrap().clone()
    };

    write(2, "kept").await;
    back_up(&pool).await;
    write(5, "lost").await;
    let held = after(0).await.into_iter().max().unwrap();
    assert_eq!(held, 7);
    restore(&pool).await;
    run(&pool, true).await.unwrap();
    assert_eq!(shown(&talk).await["unreadCount"], 2);
    write(4, "new").await;

    let new = after(held).await;
    assert_eq!(new.len(), 4, "{new:?}");
    let args = json!({"conversationId": talk});
    let state = mcp_ok(&env, &token, "conversation_read_state", args).await;
    let read =
        json!({"conversationId": talk, "generation": state["generation"], "readThroughSeq": held});
    mcp_ok(&env, &token, "conversation_mark_read", read).await;
    assert_eq!(
        shown(&talk).await["unreadCount"],
        4,
        "only the two of the backup are read"
    );
    // The older ones are still found from the new ones, over the gap.
    let args = json!({"conversationId": talk, "beforeSeq": new.iter().min()});
    let older = mcp_ok(&env, &token, "message_list", args).await;
    assert_eq!(older["messages"].as_array().unwrap().len(), 2, "{older}");
    // The screens leave out a DM that has no message: it still says so.
    assert_eq!(shown(&empty).await["lastMessageSeq"], 0);
}

/// The columns that hold a number of a counter and stay, and why, but for those the command moves as positions. A new
/// column belongs here, in `MOVED` or in `after_restore::COMPARED`.
const STAY: [(&str, &[&str]); 9] = [
    (
        "only its owner changes it",
        &[
            "doc_comments.version",
            "drafts.consumed_version",
            "drafts.version",
            "inbox_items.version",
            "later_items.version",
            "messages.version",
            "notification_preferences.version",
            "reminders.version",
            "subscriptions.version",
            "ticket_comments.version",
        ],
    ),
    (
        "a record of what was",
        &[
            "_sqlx_migrations.version",
            "conversation_changes.message_version",
            "domain_events.target_version",
            "draft_conflicts.base_version",
            "mcp_call_log.resource_revision",
            "message_version_files.version",
            "message_versions.version",
            "ticket_revisions.revision_no",
        ],
    ),
    (
        "nobody sends it back",
        &[
            "project_ticket_order.version",
            "workspace_auth_state.version",
            "workspace_graph_state.version",
        ],
    ),
    (
        "the format of a stored value",
        &[
            "activity_entries.data_schema_version",
            "commands.result_schema_version",
            "doc_pages.content_schema_version",
            "doc_templates.content_schema_version",
            "doc_versions.content_schema_version",
            "domain_events.schema_version",
            "draft_conflicts.payload_schema_version",
            "drafts.payload_schema_version",
            "message_versions.body_schema_version",
            "messages.body_schema_version",
            "project_views.definition_schema_version",
            "search_index_state.mapping_version",
            "sprint_baselines.policy_version",
            "sprint_baselines.snapshot_version",
            "ticket_comments.body_schema_version",
            "ticket_revisions.snapshot_schema_version",
            "tickets.description_schema_version",
        ],
    ),
    (
        "the number a row was given: the next one comes after the counter that moved",
        &[
            "conversation_changes.change_seq",
            "messages.stream_seq",
            "project_ticket_changes.change_seq",
        ],
    ),
    (
        "how far a person had read, among the numbers of the backup",
        &[
            "conversation_reads.manual_unread_from_seq",
            "conversation_reads.read_through_seq",
            "thread_reads.manual_unread_from_seq",
            "thread_reads.read_through_seq",
        ],
    ),
    (
        "never leaves the server",
        &[
            "automation_runs.seq",
            "consumer_receipts.seq",
            "domain_events.seq",
            "outbox.seq",
        ],
    ),
    (
        "the number in the key of a Ticket: given again, as the documentation says",
        &["projects.ticket_seq"],
    ),
    (
        "of tables that `migrate` drops and only a test database keeps",
        &[
            "doc_collab_state.last_seq",
            "doc_collab_state.materialized_seq",
            "doc_collab_state.snapshot_seq",
            "doc_collab_updates.seq",
        ],
    ),
];

const MOVED: [&str; 4] = [
    "conversations.last_change_seq",
    "conversations.last_message_seq",
    "conversations.replay_floor_seq",
    "workspace_access_versions.version",
];

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_numbered_column_is_moved_on_or_stays_for_a_reason(pool: PgPool) {
    penfii_core::apply_migrations(&pool).await.unwrap();
    let schema: Vec<String> = sqlx::query_scalar(
        r"SELECT table_name || '.' || column_name FROM information_schema.columns JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE table_schema = 'penfii' AND t.table_type = 'BASE TABLE'
            AND (column_name IN ('version', 'revision_no', 'seq') OR column_name LIKE '%\_version' OR column_name LIKE '%\_revision' OR column_name LIKE '%\_seq')",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let moved = COMPARED.iter().map(|c| format!("{}.{}", c.table, c.column));
    let stay = STAY
        .iter()
        .flat_map(|(_, columns)| columns.iter().map(|c| (*c).to_owned()));
    let positions = MOVED.iter().map(|c| (*c).to_owned());
    let known: Vec<String> = moved.chain(positions).chain(stay).collect();
    let unique: BTreeSet<String> = known.iter().cloned().collect();
    assert_eq!(unique.len(), known.len(), "a column is listed twice");
    assert_eq!(schema.into_iter().collect::<BTreeSet<_>>(), unique);
}

/// The people search puts first whom one wrote with last. It used to compare message numbers, which a restore moves on for
/// the conversations of the backup only: everybody met after it would have stayed behind for good.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_people_search_goes_by_the_newest_message_also_after_a_restore(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = world.workspace_id;
    let (before, _) = invite_member(world, ws, "MEMBER").await;
    let (after, _) = invite_member(world, ws, "MEMBER").await;
    let write_to = async |person: Uuid, times: usize| {
        let (status, body, _) = call(
            &world.app,
            "POST",
            &format!("/v1/workspaces/{ws}/dms"),
            Some(&world.owner_cookie),
            None,
            Some(json!({ "userIds": [world.owner_id, person] })),
        )
        .await;
        assert!(status.is_success(), "{body}");
        let conversation = body["id"].as_str().unwrap().parse().unwrap();
        for _ in 0..times {
            let (status, body) = send(
                world,
                &world.owner_cookie,
                conversation,
                "hello",
                None,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
        }
    };
    let first = async || {
        let path = format!("/v1/workspaces/{ws}/search?q=penfii.test&types=person");
        let (status, body) = get_as(world, &world.owner_cookie, &path).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let found = body.to_string();
        let place = |person: Uuid| {
            found
                .find(&person.to_string())
                .expect("the person is found")
        };
        if place(before) < place(after) {
            before
        } else {
            after
        }
    };
    write_to(before, 3).await;
    assert_eq!(first().await, before);
    run(&pool, true).await.unwrap();
    write_to(after, 1).await;
    assert_eq!(first().await, after);
}
