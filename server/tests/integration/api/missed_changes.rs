//! PFI-294: what a Project socket does about changes it was not told of, what telling and catching up cost, and that the
//! numbers of a Project's changes are not given twice.

use super::board_realtime::{
    Live, Ws, act, is_heartbeat, next_close_code, next_frame, open_board, open_board_after, quiet,
    setup, ticket, until_resync,
};
use super::{World, call, get_as, new_project, user_id_of};
use crate::common::count_statements;
use axum::http::StatusCode;
use futures_util::StreamExt;
use penfii_core::ChangeNotice;
use penfii_core::platform::send_changes;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::Duration;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

/// Longer than any test: the sockets do nothing by themselves.
const NEVER: Duration = Duration::from_secs(100 * 3600);
const OFTEN: Duration = Duration::from_millis(50);

fn initial_state(workflow: &Value) -> Value {
    let states = workflow["states"].as_array().unwrap();
    states.iter().find(|s| s["isInitial"] == true).unwrap()["id"].clone()
}

fn project_notice(project: &str) -> ChangeNotice {
    ChangeNotice::Project {
        project_id: project.parse().unwrap(),
        change_seq: None,
        write_id: None,
    }
}

fn ticket_notice(project: &str, ticket: &str, change_seq: i64) -> ChangeNotice {
    ChangeNotice::Ticket {
        project_id: project.parse().unwrap(),
        change_seq,
        ticket_id: ticket.parse().unwrap(),
        ticket_revision_no: 1,
        change_kind: "ticket.updated".into(),
        write_id: None,
        shown_in: Default::default(),
    }
}

/// The next frame that is not a heartbeat. The limit only ends a test that would hang: heartbeats go on for ever.
async fn told(ws: &mut Ws) -> Value {
    tokio::time::timeout(Duration::from_secs(30), next_frame(ws))
        .await
        .expect("nothing but heartbeats")
        .expect("a frame")
}

async fn head(world: &World, project: &str) -> i64 {
    penfii_core::work::project_feed_head(&world.pool, project.parse().unwrap())
        .await
        .unwrap()
}

/// Which Boards show a Ticket is read once for a batch of notices, however many sockets of other Projects are open.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_elsewhere_costs_one_read_for_all_open_boards(pool: PgPool) {
    let world = &World::new(pool).await;
    let (home, _) = new_project(world, world.workspace_id, "home").await;
    let id = ticket(world, &home, "mc-1", json!({"title": "Changed"})).await;
    let live = Live::beating(world, NEVER).await;
    let mut boards = Vec::new();
    for name in ["one", "two", "three", "four"] {
        let (project, _) = new_project(world, world.workspace_id, name).await;
        let ws = open_board(&live, &world.owner_cookie, &project).await;
        boards.push((project, ws));
    }
    // Every socket handles what comes before its own Project's notice first.
    let mut settle = async |notices: Vec<ChangeNotice>| {
        count_statements(async {
            send_changes(&live.changes, notices);
            for (project, ws) in &mut boards {
                send_changes(&live.changes, [project_notice(project)]);
                let frame = next_frame(ws).await.expect("a frame");
                assert_eq!(frame["type"], "project.resync_required", "{frame}");
            }
        })
        .await
        .1
    };
    let alone = settle(Vec::new()).await;
    for size in [1, 10] {
        let notices = (0..size).map(|n| ticket_notice(&home, &id, 100 + n));
        assert_eq!(settle(notices.collect()).await, alone + 1, "{size} notices");
    }
    // A notice sent without the list, as by a listener that knows nothing: every socket asks for itself.
    let unknown = count_statements(async {
        live.changes.send(ticket_notice(&home, &id, 200)).unwrap();
        for (project, ws) in &mut boards {
            send_changes(&live.changes, [project_notice(project)]);
            next_frame(ws).await.expect("a frame");
        }
    })
    .await
    .1;
    assert_eq!(unknown, alone + 4);
    live.stop();
}

/// With no connection to be had, the sockets that wait for the shared read go on together after one wait for a
/// connection. The clock stands still but for waiting, so it counts the waits.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_read_of_the_boards_is_waited_for_once(pool: PgPool) {
    const WAIT: Duration = Duration::from_secs(10);
    let busy = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(WAIT)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let _held = busy.acquire().await.unwrap();
    let (changes, _) = tokio::sync::broadcast::channel(8);
    let mut sockets: Vec<_> = (0..6).map(|_| changes.subscribe()).collect();
    let (home, id) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
    send_changes(&changes, [ticket_notice(&home, &id, 1)]);

    tokio::time::pause();
    let start = tokio::time::Instant::now();
    let asked = futures_util::future::join_all(sockets.iter_mut().map(async |socket| {
        let Ok(ChangeNotice::Ticket {
            ticket_id,
            shown_in,
            ..
        }) = socket.recv().await
        else {
            panic!("the notice")
        };
        shown_in.may_include(&busy, ticket_id, Uuid::new_v4()).await
    }))
    .await;
    let waits = start.elapsed().as_secs_f64() / WAIT.as_secs_f64();
    tokio::time::resume();
    assert_eq!(asked, [true; 6], "not known: each asks for itself");
    assert_eq!(waits.round(), 1.0, "{waits}");
}

/// The person's roles elsewhere are read only for a change that depends on them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_that_left_is_told_without_reading_every_role(pool: PgPool) {
    use penfii_core::work::ticket_changes_visible;
    let world = &World::new(pool).await;
    let (old, _) = new_project(world, world.workspace_id, "old").await;
    let (new, _) = new_project(world, world.workspace_id, "new").await;
    let id = ticket(world, &old, "ml-1", json!({"title": "Moves"})).await;
    let (status, body) = quiet(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/move-to-project"),
        "ml-m",
        json!({"targetProjectId": new, "expectedRevision": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (old, id): (Uuid, Uuid) = (old.parse().unwrap(), id.parse().unwrap());
    let ask = async |changes: &[(Uuid, &str)]| {
        let asked = ticket_changes_visible(&world.pool, old, changes, world.owner_id);
        let (visible, statements) = count_statements(asked).await;
        (visible.unwrap(), statements)
    };
    let (told, left) = ask(&[(id, "ticket.moved_out")]).await;
    assert_eq!(told, [true]);
    let (told, both) = ask(&[(id, "ticket.moved_out"), (id, "ticket.updated")]).await;
    assert_eq!(told, [true, true]);
    assert!(left < both, "{left} and {both} statements");
}

/// A write to a Ticket and the placing of a Mirror of it, the first of them held in its commit while the other waits: the
/// open Board of the Mirror is told once the new text can be read. The write looks for the Boards after its commit, so it
/// finds a Mirror that was not there when the write began.
async fn write_beside_placement(pool: PgPool, write_first: bool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (home, _) = new_project(world, world.workspace_id, "home").await;
    let (board, workflow) = new_project(world, world.workspace_id, "board").await;
    let id = ticket(world, &home, "ms-1", json!({"title": "Before"})).await;
    let live = Live::beating(world, NEVER).await;
    let mut ws = open_board(&live, &owner, &board).await;

    let table = if write_first {
        "tickets"
    } else {
        "ticket_mirrors"
    };
    let held = crate::abandoned_writes::hold_commits(&world.pool, table).await;
    let start = |method: &'static str, path: String, body: Value| {
        let (app, owner) = (live.app.clone(), owner.clone());
        tokio::spawn(async move {
            let (status, value, _) = call(
                &app,
                method,
                &path,
                Some(&owner),
                Some(&Uuid::new_v4().to_string()),
                Some(body),
            )
            .await;
            assert!(status.is_success(), "{status} {value}");
        })
    };
    let write = || {
        let body = json!({"expectedRevision": 1, "title": "After"});
        start("PATCH", format!("/v1/tickets/{id}"), body)
    };
    let place = || {
        let body = json!({"projectId": board, "statusId": initial_state(&workflow)});
        start("POST", format!("/v1/tickets/{id}/mirrors"), body)
    };
    let waiting = super::project_change_locks::waiting_for_locks;
    let first = if write_first { write() } else { place() };
    waiting(&world.pool, 1, &[&first.abort_handle()]).await;
    let second = if write_first { place() } else { write() };
    waiting(&world.pool, 2, &[&second.abort_handle()]).await;
    held.rollback().await.unwrap();
    first.await.unwrap();
    second.await.unwrap();

    // The placing tells the Board, and the write does when the Mirror was there first.
    until_resync(&mut ws).await;
    if !write_first {
        until_resync(&mut ws).await;
    }
    let path = format!("/v1/projects/{board}/board");
    let (status, value) = get_as(world, &owner, &path).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let columns = value["columns"].as_array().unwrap();
    let mut cards = columns
        .iter()
        .flat_map(|c| c["mirrors"].as_array().unwrap());
    assert_eq!(
        cards.next().expect("the card")["ticket"]["title"],
        "After",
        "{value}"
    );
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_placed_while_its_source_is_written_shows_the_new_text(pool: PgPool) {
    write_beside_placement(pool, true).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_source_written_while_its_mirror_is_placed_tells_the_new_board(pool: PgPool) {
    write_beside_placement(pool, false).await;
}

/// The statements of a reconnect do not grow with the changes and Tickets it replays.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_long_replay_takes_as_many_statements_as_a_short_one(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "mcr").await;
    let project: Uuid = s.project.parse().unwrap();
    let start = head(world, &s.project).await;
    sqlx::query(
        "WITH made AS (
             INSERT INTO penfii.tickets(id,workspace_id,project_id,channel_id,public_key,title,hierarchy_kind,status_id,created_by,requester_id,priority,project_sequence)
             SELECT gen_random_uuid(), t.workspace_id, t.project_id, CASE WHEN n % 2 = 0 THEN t.channel_id END, 'MCR-' || (1000 + n), 'T' || n,
                    t.hierarchy_kind, t.status_id, t.created_by, t.requester_id, t.priority, 1000 + n
             FROM penfii.tickets t, generate_series(1, 500) n WHERE t.id = $2
             RETURNING id, project_sequence)
         INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
         SELECT $1, $3 + project_sequence - 1000, id, 1, 'ticket.created' FROM made",
    )
    .bind(project)
    .bind(s.hidden.parse::<Uuid>().unwrap())
    .bind(start)
    .execute(&world.pool)
    .await
    .unwrap();
    let live = Live::beating(world, NEVER).await;
    let mut costs = Vec::new();
    for behind in [2, 500] {
        let ((_ws, frames, ready), statements) = count_statements(open_board_after(
            &live,
            &s.viewer,
            &s.project,
            start + 500 - behind,
        ))
        .await;
        // Every second Ticket is in a channel the viewer is not in.
        assert_eq!(frames.len() as i64, behind / 2);
        assert_eq!(ready["headSeq"], start + 500);
        costs.push(statements);
    }
    assert_eq!(costs[0], costs[1]);
    live.stop();
}

/// A change that commits in the middle of a Board read is not on that Board and has a number after the Board's, so a socket
/// that goes on from there brings it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_a_board_does_not_show_comes_after_its_number(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (project, _) = new_project(world, world.workspace_id, "seq").await;
    let empty = penfii_core::work::board(&world.pool, project.parse().unwrap(), world.owner_id);
    assert_eq!(empty.await.unwrap().change_seq, 0);
    let id = ticket(world, &project, "seq-1", json!({"title": "Before"})).await;
    let live = Live::beating(world, NEVER).await;

    for whole in [false, true] {
        let shown = head(world, &project).await;
        // The read has the Tickets and waits for the Mirrors; the change commits before it goes on.
        let mut change = world.pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE penfii.ticket_mirrors IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *change)
            .await
            .unwrap();
        let (pool, project_id, owner_id) =
            (world.pool.clone(), project.parse().unwrap(), world.owner_id);
        let read = tokio::spawn(async move {
            use penfii_core::work::{board, full_board};
            if whole {
                serde_json::to_value(full_board(&pool, project_id, owner_id).await.unwrap())
            } else {
                serde_json::to_value(board(&pool, project_id, owner_id).await.unwrap())
            }
        });
        super::project_change_locks::waiting_for_locks(&world.pool, 1, &[&read.abort_handle()])
            .await;
        let before: String = sqlx::query_scalar(
            "UPDATE penfii.tickets t SET title=$2 FROM penfii.tickets old
             WHERE t.id=$1::uuid AND old.id=t.id RETURNING old.title",
        )
        .bind(&id)
        .bind(format!("After {whole}"))
        .fetch_one(&mut *change)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
             VALUES ($1::uuid, $2, $3::uuid, 1, 'ticket.updated')",
        )
        .bind(&project)
        .bind(shown + 1)
        .bind(&id)
        .execute(&mut *change)
        .await
        .unwrap();
        change.commit().await.unwrap();

        let board = read.await.unwrap().unwrap();
        assert_eq!(board["changeSeq"], shown, "{board}");
        let columns = board["columns"].as_array().unwrap();
        let mut cards = columns
            .iter()
            .flat_map(|c| c["tickets"].as_array().unwrap());
        assert_eq!(cards.next().expect("the card")["title"], before.as_str());
        let (_ws, frames, _) = open_board_after(&live, &owner, &project, shown).await;
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(frames[0]["ticketId"], json!(id));
    }
    live.stop();
}

/// Text frames, heartbeats included.
async fn any_frame(ws: &mut Ws) -> Value {
    loop {
        if let WsMessage::Text(text) = ws.next().await.expect("open").unwrap() {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_heartbeat_brings_what_no_notice_told(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "mch").await;
    let owner = world.owner_cookie.clone();
    let live = Live::beating(world, OFTEN).await;
    let mut ws = open_board(&live, &s.viewer, &s.project).await;
    let start = head(world, &s.project).await;

    // Saved and told to nobody, the hidden one first: the visible one comes, and only that.
    for (n, id) in [&s.hidden, &s.open].into_iter().enumerate() {
        let path = format!("/v1/tickets/{id}/commands/archive");
        let (status, body) = quiet(world, &owner, &path, &format!("h-{n}"), json!({})).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    }
    let frame = told(&mut ws).await;
    assert_eq!(frame["type"], "project.ticket.change", "{frame}");
    assert_eq!(
        (&frame["ticketId"], &frame["changeSeq"]),
        (&json!(s.open), &json!(start + 2))
    );

    // One is lost and the next one is told: the heartbeat brings the lost one, and the told one does not come again.
    let mut lost = world.pool.begin().await.unwrap();
    for n in [3, 4] {
        sqlx::query(
            "INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
             VALUES ($1::uuid, $2, $3::uuid, 1, 'ticket.updated')",
        )
        .bind(&s.project)
        .bind(start + n)
        .bind(&s.open)
        .execute(&mut *lost)
        .await
        .unwrap();
    }
    send_changes(
        &live.changes,
        [ticket_notice(&s.project, &s.open, start + 4)],
    );
    assert_eq!(told(&mut ws).await["changeSeq"], start + 4);
    lost.commit().await.unwrap();
    assert_eq!(told(&mut ws).await["changeSeq"], start + 3);
    // A late notice of a change that was brought already says nothing new.
    send_changes(
        &live.changes,
        [ticket_notice(&s.project, &s.open, start + 3)],
    );
    let path = format!("/v1/tickets/{}/commands/unarchive", s.open);
    let (status, body) = act(&live, &owner, &path, "h-u", json!({})).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(told(&mut ws).await["changeSeq"], start + 5);

    // The role is taken away and a change saved, both without a notice: the socket ends and says nothing of the change.
    let mut tx = world.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1::uuid AND user_id=$2")
        .bind(&s.project)
        .bind(user_id_of(world, "mch-viewer@penfii.test").await)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
         VALUES ($1::uuid, $2, $3::uuid, 1, 'ticket.updated')",
    )
    .bind(&s.project)
    .bind(start + 6)
    .bind(&s.open)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    loop {
        match ws.next().await.expect("a close").unwrap() {
            WsMessage::Text(text) => {
                assert!(
                    is_heartbeat(&serde_json::from_str(&text).unwrap()),
                    "{text}"
                );
            }
            WsMessage::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), 4404);
                break;
            }
            other => panic!("{other:?}"),
        }
    }
    live.stop();
}

/// With nothing missed the feed costs a heartbeat one statement.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_heartbeat_with_nothing_missed_reads_once(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "mcb").await;
    // Counted before a socket is open: nothing else reads meanwhile.
    let session = count_statements(async {
        let token = world.owner_cookie.split_once('=').unwrap().1;
        penfii_core::identity::session_is_live(&world.pool, token)
            .await
            .unwrap()
    })
    .await
    .1;
    let live = Live::beating(world, OFTEN).await;
    let mut ws = open_board(&live, &world.owner_cookie, &s.project).await;
    assert!(is_heartbeat(&any_frame(&mut ws).await));
    const BEATS: usize = 10;
    let ((), statements) = count_statements(async {
        for _ in 0..BEATS {
            assert!(is_heartbeat(&any_frame(&mut ws).await));
        }
    })
    .await;
    // The read follows the frame, so the first and the last one may fall outside or inside of what is counted.
    let expected = BEATS * (session + 1);
    assert!(
        (expected - 1..=expected + 1).contains(&statements),
        "{statements} statements in {BEATS} heartbeats"
    );
    live.stop();
}

/// The permanent deletion of a Project whose Ticket left the newest change in others: their numbers go on, and every
/// reader, behind or up to date, connected or not, reads again. It works when they are archived or in the trash.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn numbers_go_on_after_another_project_is_deleted_for_good(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (gone, _) = new_project(world, world.workspace_id, "gone").await;
    let id = ticket(world, &gone, "np-1", json!({"title": "Shown"})).await;
    let mut boards = Vec::new();
    for name in ["open", "archived", "trashed"] {
        let (board, workflow) = new_project(world, world.workspace_id, name).await;
        ticket(
            world,
            &board,
            &format!("np-own-{name}"),
            json!({"title": "Own"}),
        )
        .await;
        let (status, value) = quiet(
            world,
            &owner,
            &format!("/v1/tickets/{id}/mirrors"),
            &format!("np-{name}"),
            json!({"projectId": board, "statusId": initial_state(&workflow)}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        assert_eq!(head(world, &board).await, 2);
        boards.push(board);
    }
    let command = async |app: &axum::Router, project: &str, word: &str, body: Option<Value>| {
        let path = format!("/v1/projects/{project}/{word}");
        let (status, value, _) = call(app, "POST", &path, Some(&owner), None, body).await;
        assert!(status.is_success(), "{status} {value}");
    };
    command(&world.app, &boards[1], "commands/archive", None).await;
    command(&world.app, &boards[2], "commands/trash", None).await;
    command(&world.app, &gone, "commands/trash", None).await;

    // Without a notice (the world's own router): the heartbeat finds out.
    let live = Live::beating(world, OFTEN).await;
    let mut ws = open_board(&live, &owner, &boards[0]).await;
    let name = Some(json!({"confirmName": "gone"}));
    command(&world.app, &gone, "purge", name).await;
    let frame = told(&mut ws).await;
    assert_eq!(
        frame,
        json!({"v": 1, "type": "project.resync_required", "projectId": boards[0], "changeSeq": 3})
    );
    for board in &boards {
        assert_eq!(head(world, board).await, 3, "the deletion took a number");
    }
    for after in [1, 2] {
        let (_ws, before, ready) = open_board_after(&live, &owner, &boards[0], after).await;
        assert_eq!(before.len(), 1, "{before:?}");
        assert_eq!(before[0]["type"], "project.resync_required");
        assert_eq!(ready["headSeq"], 3);
    }
    let (_ws, before, _) = open_board_after(&live, &owner, &boards[0], 3).await;
    assert!(before.is_empty(), "up to date: {before:?}");

    // The next change has the next number, and the open socket needs no second reading.
    let id = ticket(world, &boards[0], "np-next", json!({"title": "Next"})).await;
    let frame = told(&mut ws).await;
    assert_eq!(
        (&frame["ticketId"], &frame["changeSeq"]),
        (&json!(id), &json!(4))
    );
    live.stop();
}

/// Takes the Mirror of a Ticket off a Board without the checks of the request, which refuses once the Ticket's Project is
/// in the trash: a command that passed them earlier and is only now at its locks.
fn remove_late(
    world: &World,
    ticket: &str,
    home: &str,
    board: &str,
) -> tokio::task::JoinHandle<()> {
    let (pool, owner_id) = (world.pool.clone(), world.owner_id);
    let source = penfii_core::work::mirror::SourceRef {
        id: ticket.parse().unwrap(),
        workspace_id: world.workspace_id,
        project_id: home.parse().unwrap(),
        channel_id: None,
        revision_no: 1,
    };
    let board: Uuid = board.parse().unwrap();
    tokio::spawn(async move {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR NO KEY UPDATE")
            .bind(board)
            .execute(&mut *tx)
            .await
            .unwrap();
        penfii_core::work::mirror::remove_in_project(&mut tx, owner_id, &source, board, "REMOVED")
            .await
            .unwrap();
        tx.commit().await.unwrap();
    })
}

/// A Mirror removal and the deletion of the source's Project, both held back at the Project the Mirror is in, in either
/// order: both end, and the numbers of that Project only grow.
async fn removal_against_deletion(pool: PgPool, removal_first: bool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (gone, _) = new_project(world, world.workspace_id, "gone").await;
    let (board, workflow) = new_project(world, world.workspace_id, "board").await;
    let id = ticket(world, &gone, "rd-1", json!({"title": "Shown"})).await;
    let (status, mirror) = quiet(
        world,
        &owner,
        &format!("/v1/tickets/{id}/mirrors"),
        "rd-m",
        json!({"projectId": board, "statusId": initial_state(&workflow)}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{mirror}");
    let start = |method: &'static str, path: String, body: Option<Value>| {
        let (app, owner) = (world.app.clone(), owner.clone());
        tokio::spawn(async move {
            let (status, value, _) = call(
                &app,
                method,
                &path,
                Some(&owner),
                Some(&Uuid::new_v4().to_string()),
                body,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{value}");
        })
    };
    let removal_path = format!(
        "/v1/tickets/{id}/mirrors/{}",
        mirror["id"].as_str().unwrap()
    );
    let waiting = super::project_change_locks::waiting_for_locks;
    let mut held = world.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1::uuid FOR UPDATE")
        .bind(&board)
        .execute(&mut *held)
        .await
        .unwrap();
    // The removal has passed its checks before the source's Project goes to the trash: afterwards it would be refused.
    let removal = if removal_first {
        let removal = start("DELETE", removal_path, None);
        waiting(&world.pool, 1, &[&removal.abort_handle()]).await;
        Some(removal)
    } else {
        None
    };
    let trash = format!("/v1/projects/{gone}/commands/trash");
    let (status, value, _) = call(&world.app, "POST", &trash, Some(&owner), None, None).await;
    assert!(status.is_success(), "{status} {value}");
    let body = Some(json!({"confirmName": "gone"}));
    let deletion = start("POST", format!("/v1/projects/{gone}/purge"), body);
    let already = i64::from(removal_first);
    waiting(&world.pool, already + 1, &[&deletion.abort_handle()]).await;
    // The other order: a writer of the Ticket's Mirror row that comes after the deletion has begun.
    let late = (!removal_first).then(|| remove_late(world, &id, &gone, &board));
    if let Some(late) = &late {
        waiting(&world.pool, 2, &[&late.abort_handle()]).await;
    }
    held.rollback().await.unwrap();
    if let Some(removal) = removal {
        removal.await.unwrap();
    }
    deletion.await.unwrap();
    if let Some(late) = late {
        late.await.unwrap();
    }
    let expected = if removal_first { 3 } else { 2 };
    assert_eq!(head(world, &board).await, expected);
    ticket(world, &board, "rd-next", json!({"title": "Next"})).await;
    assert_eq!(head(world, &board).await, expected + 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_removal_before_the_deletion_of_its_source(pool: PgPool) {
    removal_against_deletion(pool, true).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_removal_after_the_deletion_of_its_source(pool: PgPool) {
    removal_against_deletion(pool, false).await;
}

/// A Mirror that is being placed when the deletion looks for the Projects it touches, and commits after that. The deletion
/// then holds the Ticket and lacks the Board's Project, which the next writer has: it must let go and lock in order.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_being_placed_is_found_by_the_deletion_of_its_source(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (gone, _) = new_project(world, world.workspace_id, "gone").await;
    let (board, workflow) = new_project(world, world.workspace_id, "board").await;
    let id = ticket(world, &gone, "bp-1", json!({"title": "Shown"})).await;
    let held = crate::abandoned_writes::hold_commits(&world.pool, "ticket_mirrors").await;
    let start = |path: String, body: Value| {
        let (app, owner) = (world.app.clone(), owner.clone());
        tokio::spawn(async move {
            let (status, value, _) = call(
                &app,
                "POST",
                &path,
                Some(&owner),
                Some(&Uuid::new_v4().to_string()),
                Some(body),
            )
            .await;
            assert!(status.is_success(), "{status} {value}");
        })
    };
    let waiting = super::project_change_locks::waiting_for_locks;
    let placing = start(
        format!("/v1/tickets/{id}/mirrors"),
        json!({"projectId": board, "statusId": initial_state(&workflow)}),
    );
    waiting(&world.pool, 1, &[&placing.abort_handle()]).await;
    let trash = format!("/v1/projects/{gone}/commands/trash");
    let (status, value, _) = call(&world.app, "POST", &trash, Some(&owner), None, None).await;
    assert!(status.is_success(), "{status} {value}");
    let deletion = start(
        format!("/v1/projects/{gone}/purge"),
        json!({"confirmName": "gone"}),
    );
    waiting(&world.pool, 2, &[&deletion.abort_handle()]).await;
    let late = remove_late(world, &id, &gone, &board);
    waiting(&world.pool, 3, &[&late.abort_handle()]).await;
    held.rollback().await.unwrap();
    placing.await.unwrap();
    late.await.unwrap();
    deletion.await.unwrap();
    assert_eq!(
        head(world, &board).await,
        3,
        "placed, removed, the deletion"
    );
}

/// The socket of a Project that is gone ends like one the person may not open.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_socket_of_a_deleted_project_ends(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (gone, _) = new_project(world, world.workspace_id, "gone").await;
    let live = Live::beating(world, OFTEN).await;
    let mut ws = open_board(&live, &owner, &gone).await;
    for (word, body) in [
        ("commands/trash", None),
        ("purge", Some(json!({"confirmName": "gone"}))),
    ] {
        let path = format!("/v1/projects/{gone}/{word}");
        let (status, value, _) = call(&world.app, "POST", &path, Some(&owner), None, body).await;
        assert!(status.is_success(), "{status} {value}");
    }
    assert_eq!(next_close_code(&mut ws).await, Some(4404));
    live.stop();
}
