//! PFI-331: messages and Tickets are narrowed to what the person can read before they are candidates. The check of every
//! candidate stays the authority; these tests hold the narrowing to the same answers.

use super::access::grant_project;
use super::inbox::member;
use super::search::{SearchWorld, index_now, search_world};
use super::{World, call, channel, make_ticket, new_project, send, workspace};
use crate::common::{capture_logs, count_statements};
use axum::http::StatusCode;
use penfii_core::visibility::{self, ArchivedKind};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashSet;
use uuid::Uuid;

async fn page(
    sw: &SearchWorld,
    cookie: &str,
    ws: Uuid,
    query: &str,
    kind: &str,
    limit: usize,
    cursor: Option<&str>,
) -> Value {
    let more = cursor.map_or_else(String::new, |c| format!("&cursor={c}"));
    let (status, body, _) = call(
        &sw.app,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q={query}&kind={kind}&limit={limit}{more}"),
        Some(cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

fn id_of(value: &Value) -> Uuid {
    value["id"].as_str().unwrap().parse().unwrap()
}

/// Every result of a search, page after page.
async fn all_ids(sw: &SearchWorld, cookie: &str, ws: Uuid, query: &str, kind: &str) -> Vec<Uuid> {
    let mut ids = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let body = page(sw, cookie, ws, query, kind, 3, cursor.as_deref()).await;
        ids.extend(body["results"].as_array().unwrap().iter().map(id_of));
        cursor = body["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            return ids;
        }
    }
}

/// A channel of a Project: a Ticket's origin channel must be one of its Project's.
async fn project_channel(
    world: &World,
    ws: Uuid,
    project: &str,
    name: &str,
    visibility: &str,
) -> Uuid {
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": name, "visibility": visibility, "teamId": null, "projectId": project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    id_of(&body)
}

async fn join(world: &World, channel: Uuid, user: Uuid) {
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
    )
    .bind(channel)
    .bind(user)
    .execute(&world.pool)
    .await
    .unwrap();
}

async fn dm(world: &World, ws: Uuid, users: &[Uuid]) -> Uuid {
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&world.owner_cookie),
        None,
        Some(json!({ "userIds": users })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    id_of(&body)
}

async fn say(world: &World, conversation: Uuid, text: &str) -> Uuid {
    let (status, body) = send(world, &world.owner_cookie, conversation, text, None, None).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    id_of(&body)
}

async fn ticket(world: &World, project: &str, title: &str, channel: Option<Uuid>) -> Value {
    let (status, body) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title, "channelId": channel}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body
}

async fn run(world: &World, sql: &str, id: Uuid) {
    sqlx::query(sql)
        .bind(id)
        .execute(&world.pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn narrowing_changes_no_result_and_follows_the_rights_at_once(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("nar-eq-{}", Uuid::new_v4())).await;
    let (member_id, cookie) = member(world, ws, "nar-member").await;
    let (other_id, _) = member(world, ws, "nar-other").await;
    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id=$1")
        .bind(member_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();

    let (mine, _) = new_project(world, ws, "Mine").await;
    let (foreign, _) = new_project(world, ws, "Foreign").await;
    let (shelved, _) = new_project(world, ws, "Shelved").await;
    grant_project(world, &mine, &email, "VIEWER").await;
    grant_project(world, &shelved, &email, "VIEWER").await;

    let open = channel(world, ws, "nar-open", "PUBLIC").await;
    let joined = project_channel(world, ws, &mine, "nar-joined", "PRIVATE").await;
    let closed = project_channel(world, ws, &mine, "nar-closed", "PRIVATE").await;
    let archived = channel(world, ws, "nar-archived", "PUBLIC").await;
    let binned = project_channel(world, ws, &mine, "nar-binned", "PRIVATE").await;
    join(world, joined, member_id).await;
    join(world, binned, member_id).await;
    let ours = dm(world, ws, &[world.owner_id, member_id]).await;
    let theirs = dm(world, ws, &[world.owner_id, other_id]).await;

    for (conversation, text) in [
        (open, "lantern in the open"),
        (joined, "lantern in the joined room"),
        (closed, "lantern in the closed room"),
        (archived, "lantern in the archive"),
        (binned, "lantern in the bin"),
        (ours, "lantern between us"),
        (theirs, "lantern between them"),
    ] {
        say(world, conversation, text).await;
    }
    ticket(world, &mine, "lantern plain", None).await;
    ticket(world, &mine, "lantern joined room", Some(joined)).await;
    ticket(world, &mine, "lantern closed room", Some(closed)).await;
    ticket(world, &mine, "lantern binned room", Some(binned)).await;
    ticket(world, &foreign, "lantern foreign", None).await;
    ticket(world, &shelved, "lantern shelved", None).await;
    index_now(&sw, ws).await;
    run(
        world,
        "UPDATE penfii.channels SET archived_at=now() WHERE id=$1",
        archived,
    )
    .await;
    // A channel in the trash shows no messages, and still says who may open the Tickets made in it.
    run(
        world,
        "UPDATE penfii.channels SET trashed_at=now(), trashed_by=(SELECT user_id FROM penfii.channel_members WHERE channel_id=$1 LIMIT 1) WHERE id=$1",
        binned,
    )
    .await;
    run(
        world,
        "UPDATE penfii.projects SET archived_at=now() WHERE id=$1",
        shelved.parse().unwrap(),
    )
    .await;

    // The owner reads everything the member does, so what the member is given must be the owner's results, in the same
    // order, less what the check of each candidate refuses the member.
    for (kind, archived_too) in [
        ("message", false),
        ("message", true),
        ("ticket", false),
        ("ticket", true),
    ] {
        let query = if archived_too {
            "lantern&includeArchived=true"
        } else {
            "lantern"
        };
        let everything = all_ids(&sw, &world.owner_cookie, ws, query, kind).await;
        let mut conn = world.pool.acquire().await.unwrap();
        let (mut readable, place): (HashSet<Uuid>, _) = if kind == "message" {
            (
                visibility::messages(&mut conn, member_id, &everything)
                    .await
                    .unwrap(),
                ArchivedKind::Message,
            )
        } else {
            (
                visibility::tickets(&mut conn, member_id, &everything)
                    .await
                    .unwrap(),
                ArchivedKind::Ticket,
            )
        };
        if !archived_too {
            for id in visibility::in_archived_places(&mut conn, place, &everything)
                .await
                .unwrap()
            {
                readable.remove(&id);
            }
        }
        let expected: Vec<Uuid> = everything
            .iter()
            .copied()
            .filter(|id| readable.contains(id))
            .collect();
        let got = all_ids(&sw, &cookie, ws, query, kind).await;
        assert_eq!(got, expected, "{kind} archived={archived_too}");
        // Open, joined and the DM, and the archive when asked; plain, joined and binned room, and the shelved Project.
        assert_eq!(
            got.len(),
            if archived_too { 4 } else { 3 },
            "{kind} {archived_too}"
        );
    }

    // A right taken away counts in the next request, with nothing indexed in between.
    run(
        world,
        "DELETE FROM penfii.channel_members WHERE user_id=$1",
        member_id,
    )
    .await;
    assert_eq!(
        all_ids(&sw, &cookie, ws, "lantern", "message").await.len(),
        2
    );
    assert_eq!(
        all_ids(&sw, &cookie, ws, "lantern", "ticket").await.len(),
        1
    );
    run(
        world,
        "DELETE FROM penfii.project_user_grants WHERE user_id=$1",
        member_id,
    )
    .await;
    assert!(
        all_ids(&sw, &cookie, ws, "lantern", "ticket")
            .await
            .is_empty()
    );
}

/// Hidden matches that rank first, and a few readable ones behind them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_who_reads_two_in_a_hundred_gets_a_full_first_page(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("nar-few-{}", Uuid::new_v4())).await;
    let (member_id, cookie) = member(world, ws, "nar-few").await;
    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id=$1")
        .bind(member_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (project, _) = new_project(world, ws, "Sparse").await;
    grant_project(world, &project, &email, "VIEWER").await;
    let open = channel(world, ws, "nar-few-open", "PUBLIC").await;
    let closed = project_channel(world, ws, &project, "nar-few-closed", "PRIVATE").await;
    let first = ticket(world, &project, "seed", None).await;
    let first = id_of(&first);
    for (conversation, count, text) in [
        (closed, 1230, "needle"),
        (
            open,
            25,
            "needle said at much greater length than the others, so that it ranks behind them",
        ),
    ] {
        sqlx::query(
            "INSERT INTO penfii.messages(id,conversation_id,stream_seq,author_id,body_md)
             SELECT gen_random_uuid(),$1,100+g,$2,$3 FROM generate_series(1,$4) g",
        )
        .bind(conversation)
        .bind(world.owner_id)
        .bind(text)
        .bind(count)
        .execute(&world.pool)
        .await
        .unwrap();
    }
    for (channel, from, count, title) in [
        (Some(closed), 1000, 1230, "needle"),
        (
            None,
            3000,
            25,
            "needle said at much greater length than the others, so that it ranks behind them",
        ),
    ] {
        sqlx::query(
            "INSERT INTO penfii.tickets(id,workspace_id,project_id,channel_id,public_key,title,hierarchy_kind,status_id,created_by,requester_id,priority,project_sequence,description_md)
             SELECT gen_random_uuid(), t.workspace_id, t.project_id, $2, 'NAR-' || ($3 + g), $5, t.hierarchy_kind, t.status_id,
                    t.created_by, t.requester_id, t.priority, $3 + g, ''
             FROM penfii.tickets t, generate_series(1, $4) g WHERE t.id = $1",
        )
        .bind(first)
        .bind(channel)
        .bind(from)
        .bind(count)
        .bind(title)
        .execute(&world.pool)
        .await
        .unwrap();
    }
    for kind in ["message", "ticket"] {
        sw.engine.indexer.request_reindex(kind).await.unwrap();
        sw.engine.indexer.backfill(kind).await.unwrap();
    }
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();

    for kind in ["message", "ticket"] {
        let logs = capture_logs();
        let (body, statements) =
            count_statements(page(&sw, &cookie, ws, "needle", kind, 20, None)).await;
        let line = logs
            .lines()
            .into_iter()
            .find(|line| line.contains("search candidates"))
            .expect("the search says how many candidates it looked at");
        let examined: usize = line
            .split("examined=")
            .nth(1)
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|n| n.parse().ok())
            .unwrap_or_else(|| panic!("{line}"));
        eprintln!(
            "PFI-331 {kind}: results={} examined={examined} statements={statements} bytes={}",
            body["results"].as_array().unwrap().len(),
            body.to_string().len()
        );
        assert_eq!(
            body["results"].as_array().unwrap().len(),
            20,
            "{kind}: {body}"
        );
        assert!(body["nextCursor"].is_string(), "{kind}");
        assert!(
            examined <= 60,
            "{kind}: {examined} candidates for 20 results"
        );
        let rest = page(
            &sw,
            &cookie,
            ws,
            "needle",
            kind,
            20,
            body["nextCursor"].as_str(),
        )
        .await;
        assert_eq!(
            rest["results"].as_array().unwrap().len(),
            5,
            "{kind}: {rest}"
        );
        assert!(rest["nextCursor"].is_null(), "{kind}: {rest}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_result_says_where_it_is_and_names_no_other_place(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("nar-where-{}", Uuid::new_v4())).await;
    let (member_id, cookie) = member(world, ws, "nar-where").await;
    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id=$1")
        .bind(member_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (project, _) = new_project(world, ws, "Where").await;
    grant_project(world, &project, &email, "VIEWER").await;
    let open = channel(world, ws, "nar-where-open", "PUBLIC").await;
    let closed = channel(world, ws, "nar-where-closed", "PRIVATE").await;
    let ours = dm(world, ws, &[world.owner_id, member_id]).await;
    let in_open = say(world, open, "compass out loud").await;
    let in_closed = say(world, closed, "compass in secret").await;
    let in_dm = say(world, ours, "compass for you").await;
    let held = ticket(world, &project, "compass holder", None).await;

    let mut files = Vec::new();
    for name in ["compassopen.bin", "compassdm.bin", "compassheld.bin"] {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,$4,7,'application/octet-stream','AVAILABLE',$5)")
            .bind(id).bind(ws).bind(format!("nar/{id}")).bind(name).bind(world.owner_id)
            .execute(&world.pool).await.unwrap();
        files.push(id);
    }
    // The first file is in both channels: only the one the person can open is named.
    for (message, file) in [
        (in_closed, files[0]),
        (in_open, files[0]),
        (in_dm, files[1]),
    ] {
        sqlx::query(
            "INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2,$3)",
        )
        .bind(Uuid::new_v4())
        .bind(message)
        .bind(file)
        .execute(&world.pool)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,file_id,attached_by) VALUES($1,$2,$3,$4)")
        .bind(Uuid::new_v4()).bind(id_of(&held)).bind(files[2]).bind(world.owner_id)
        .execute(&world.pool).await.unwrap();
    sw.engine.indexer.request_reindex("file").await.unwrap();
    sw.engine.indexer.backfill("file").await.unwrap();
    index_now(&sw, ws).await;
    let owner_name: String =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
            .bind(world.owner_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();

    let found = page(&sw, &cookie, ws, "compass", "message", 20, None).await;
    let fields = |body: &Value, id: Uuid| {
        body["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id.to_string())
            .unwrap_or_else(|| panic!("{id} not in {body}"))["fields"]
            .clone()
    };
    assert_eq!(fields(&found, in_dm)["dmWith"], json!([owner_name]));
    assert!(fields(&found, in_open)["dmWith"].is_null());
    assert!(fields(&found, in_open)["updatedAt"].is_string());

    let tickets = page(&sw, &cookie, ws, "compass", "ticket", 20, None).await;
    assert!(fields(&tickets, id_of(&held))["updatedAt"].is_string());

    let found = page(&sw, &cookie, ws, "compass*", "file", 20, None).await;
    let found = if found["results"].as_array().unwrap().is_empty() {
        page(&sw, &cookie, ws, "compass", "file", 20, None).await
    } else {
        found
    };
    let open_file = fields(&found, files[0]);
    assert_eq!(open_file["placeName"], "nar-where-open");
    assert_eq!(open_file["conversationKind"], "CHANNEL");
    assert!(!found.to_string().contains("nar-where-closed"), "{found}");
    let dm_file = fields(&found, files[1]);
    assert!(dm_file["placeName"].is_null());
    assert_eq!(dm_file["conversationKind"], "DM");
    assert_eq!(dm_file["dmWith"], json!([owner_name]));
    assert_eq!(
        fields(&found, files[2])["placeName"],
        format!("{} compass holder", held["key"].as_str().unwrap())
    );
}

/// Waits until a statement of this database waits for a lock on `table`.
async fn blocked_on(world: &World, table: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted AND relation=$1::text::regclass
                   AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))",
            )
            .bind(table)
            .fetch_one(&world.pool)
            .await
            .unwrap();
            if waiting {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the search reads the instance key between its rounds and the page it shows");
}

/// The rights are taken away, and the places renamed, after the hits were checked and before they are shown. The order
/// is made here: the search is held where it asks for the instance key, before the snapshot it reads the page in.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_name_is_not_read_in_a_state_in_which_the_hit_could_not_be_seen(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("nar-race-{}", Uuid::new_v4())).await;
    let (member_id, _) = member(world, ws, "nar-race").await;
    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id=$1")
        .bind(member_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (project, _) = new_project(world, ws, "Race").await;
    grant_project(world, &project, &email, "VIEWER").await;
    let open = channel(world, ws, "nar-race-open", "PUBLIC").await;
    let closed = project_channel(world, ws, &project, "nar-race-plain", "PRIVATE").await;
    join(world, closed, member_id).await;
    let stays = say(world, open, "marker for everyone").await;
    let private = say(world, closed, "marker in the room").await;
    let held = ticket(world, &project, "marker plain title", None).await;
    let file = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'marker.bin',7,'application/octet-stream','AVAILABLE',$4)")
        .bind(file).bind(ws).bind(format!("nar/{file}")).bind(world.owner_id)
        .execute(&world.pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2,$3)")
        .bind(Uuid::new_v4())
        .bind(private)
        .bind(file)
        .execute(&world.pool)
        .await
        .unwrap();
    sw.engine.indexer.request_reindex("file").await.unwrap();
    sw.engine.indexer.backfill("file").await.unwrap();
    index_now(&sw, ws).await;

    let search = |cursor: Option<String>| {
        let (pool, engine) = (world.pool.clone(), sw.engine.clone());
        async move {
            let params = penfii_core::search::SearchParams {
                q: "marker".into(),
                kind: "all".into(),
                limit: Some(2),
                cursor,
                ..Default::default()
            };
            penfii_core::search::search(&pool, Some(&engine), member_id, ws, params)
                .await
                .map(|answer| serde_json::to_value(&answer).unwrap())
                .expect("the search answers")
        }
    };
    let before = search(None).await;
    assert_eq!(before["results"].as_array().unwrap().len(), 2, "{before}");

    let mut holder = world.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.mfa_instance_key IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let running = tokio::spawn(search(None));
    blocked_on(world, "penfii.mfa_instance_key").await;
    for (sql, id) in [
        (
            "DELETE FROM penfii.channel_members WHERE user_id=$1",
            member_id,
        ),
        (
            "DELETE FROM penfii.project_user_grants WHERE user_id=$1",
            member_id,
        ),
        (
            "UPDATE penfii.channels SET name='nar-race-SECRET' WHERE id=$1",
            closed,
        ),
        (
            "UPDATE penfii.tickets SET title='marker SECRET title' WHERE id=$1",
            id_of(&held),
        ),
    ] {
        sqlx::query(sql)
            .bind(id)
            .execute(&mut *holder)
            .await
            .unwrap();
    }
    holder.commit().await.unwrap();

    // Every page to the end: the hits that are gone are left out, and the one that stays still comes.
    let mut body = running.await.unwrap();
    let mut seen = Vec::new();
    loop {
        assert!(!body.to_string().contains("SECRET"), "{body}");
        seen.extend(body["results"].as_array().unwrap().iter().map(id_of));
        let Some(cursor) = body["nextCursor"].as_str() else {
            break;
        };
        body = search(Some(cursor.to_owned())).await;
    }
    assert_eq!(seen, vec![stays]);
}

/// Times of one Ticket search with many channels, printed for the report. Run by name.
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "measurement, run by name"]
async fn measure_a_ticket_search_among_many_channels(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    for table in [
        "conversations",
        "channels",
        "channel_members",
        "dm_members",
        "workspace_members",
    ] {
        sqlx::query(&format!(
            "ALTER TABLE penfii.{table} SET (autovacuum_enabled=false)"
        ))
        .execute(&world.pool)
        .await
        .unwrap();
    }
    for channels in [1000_i64, 5000] {
        let ws = workspace(world, &format!("nar-many-{channels}-{}", Uuid::new_v4())).await;
        let (project, _) = new_project(world, ws, &format!("Many {channels}")).await;
        ticket(world, &project, "needle", None).await;
        sqlx::query(
            "WITH made AS (
                 INSERT INTO penfii.conversations(id,workspace_id,kind)
                 SELECT gen_random_uuid(),$1,'CHANNEL' FROM generate_series(1,$2) RETURNING id)
             INSERT INTO penfii.channels(id,name,visibility) SELECT id,'many-'||left(id::text,18),'PUBLIC' FROM made",
        )
        .bind(ws)
        .bind(channels)
        .execute(&world.pool)
        .await
        .unwrap();
        index_now(&sw, ws).await;
        for statistics in [false, true] {
            if statistics {
                sqlx::query("ANALYZE").execute(&world.pool).await.unwrap();
            }
            let mut times = Vec::new();
            for _ in 0..7 {
                let started = std::time::Instant::now();
                page(&sw, &world.owner_cookie, ws, "needle", "ticket", 20, None).await;
                times.push(started.elapsed().as_millis());
            }
            times.sort_unstable();
            eprintln!(
                "PFI-331 channels={channels} statistics={statistics} median_ms={} max_ms={}",
                times[3], times[6]
            );
        }
    }
}
