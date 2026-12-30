//! The Project Board socket and the user socket: what reaches an open Board, what does not, and what
//! happens when a person loses access or a socket falls behind. Every wait is for a frame with a time
//! limit; "does not arrive" is shown by a visible change published afterwards that arrives first.

use super::tickets::state_id;
use super::{World, call, grant, make_ticket, new_project, user_id_of, viewer_cookie};
use axum::http::StatusCode;
use futures_util::{SinkExt, StreamExt};
use penfii_core::ChangeNotice;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use uuid::Uuid;

pub(super) type Ws = WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The router with a broadcast of its own that the sockets listen to, served on a free port. HTTP
/// commands go through `app` (the same state), so what a handler publishes reaches the sockets.
pub(super) struct Live {
    pub(super) app: axum::Router,
    pub(super) addr: std::net::SocketAddr,
    pub(super) changes: tokio::sync::broadcast::Sender<ChangeNotice>,
    server: tokio::task::JoinHandle<()>,
}

/// The period of [`Live::start`], in seconds: longer than any test.
pub(super) const NO_HEARTBEAT_SEC: u64 = 3600;

impl Live {
    /// Sockets without a heartbeat: at each one a socket also sends what it was not told of, so a test that takes longer
    /// than the interval would get frames of what it wrote quietly. `beating` is for the tests of the heartbeat.
    pub(super) async fn start(world: &World, capacity: usize) -> Live {
        Live::serve(world, capacity, Duration::from_secs(NO_HEARTBEAT_SEC)).await
    }

    /// Sockets that check their session, and send their heartbeat, every `every`.
    pub(super) async fn beating(world: &World, every: Duration) -> Live {
        Live::serve(world, 64, every).await
    }

    async fn serve(world: &World, capacity: usize, ws_session_recheck: Duration) -> Live {
        let (changes, _keep) = tokio::sync::broadcast::channel(capacity);
        let app = penfii_http_api::router_from(penfii_http_api::RouterConfig {
            changes: Some(changes.clone()),
            ws_session_recheck,
            ..penfii_http_api::RouterConfig::new(world.pool.clone(), crate::common::limits(), false)
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let serve = app.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, serve).await.unwrap();
        });
        Live {
            app,
            addr,
            changes,
            server,
        }
    }

    pub(super) fn stop(self) {
        self.server.abort();
    }
}

pub(super) async fn connect(live: &Live, cookie: &str, path: &str) -> Ws {
    let mut request = format!("ws://{}{path}", live.addr)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    ws
}

pub(super) async fn open_board(live: &Live, cookie: &str, project_id: &str) -> Ws {
    let mut ws = connect(live, cookie, &format!("/v1/ws/projects/{project_id}")).await;
    ws.send(WsMessage::Text(
        json!({"v": 1, "type": "hello", "afterChangeSeq": 0})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let ready = next_frame(&mut ws).await.expect("project.ready");
    assert_eq!(ready["type"], "project.ready", "{ready}");
    ws
}

/// Opens the board socket with a position (what the client saw last): every frame before `project.ready`, then that frame.
pub(super) async fn open_board_after(
    live: &Live,
    cookie: &str,
    project_id: &str,
    after: i64,
) -> (Ws, Vec<Value>, Value) {
    let mut ws = connect(live, cookie, &format!("/v1/ws/projects/{project_id}")).await;
    ws.send(WsMessage::Text(
        json!({"v": 1, "type": "hello", "afterChangeSeq": after})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let mut before = Vec::new();
    loop {
        let frame = next_frame(&mut ws).await.expect("project.ready");
        if frame["type"] == "project.ready" {
            return (ws, before, frame);
        }
        before.push(frame);
    }
}

pub(super) async fn open_user(live: &Live, cookie: &str) -> Ws {
    let mut ws = connect(live, cookie, "/v1/ws/user").await;
    let ready = next_frame(&mut ws).await.expect("user.ready");
    assert_eq!(ready["type"], "user.ready", "{ready}");
    ws
}

/// The frame a socket sends every period whatever happens: not what the helpers below wait for.
pub(super) fn is_heartbeat(frame: &Value) -> bool {
    matches!(frame["type"].as_str(), Some("heartbeat" | "user.heartbeat"))
}

/// The next text frame, or `None` when the socket closed or nothing came within the limit.
pub(super) async fn next_frame(ws: &mut Ws) -> Option<Value> {
    loop {
        match timeout(Duration::from_secs(10), ws.next()).await.ok()?? {
            Ok(WsMessage::Text(text)) => {
                let frame = serde_json::from_str(&text).unwrap();
                if !is_heartbeat(&frame) {
                    return Some(frame);
                }
            }
            Ok(WsMessage::Ping(payload)) => ws.send(WsMessage::Pong(payload)).await.unwrap(),
            Ok(WsMessage::Close(_)) | Err(_) => return None,
            Ok(_) => {}
        }
    }
}

/// The close code of the socket's end (frames before it are skipped); `None` when it ended without one or not in time.
pub(super) async fn next_close_code(ws: &mut Ws) -> Option<u16> {
    loop {
        match timeout(Duration::from_secs(10), ws.next()).await.ok()?? {
            Ok(WsMessage::Close(Some(frame))) => return Some(frame.code.into()),
            Ok(WsMessage::Close(None)) | Err(_) => return None,
            Ok(WsMessage::Ping(payload)) => ws.send(WsMessage::Pong(payload)).await.unwrap(),
            Ok(_) => {}
        }
    }
}

/// `(changeKind, ticketId)` of the next ticket change frame.
async fn next_change(ws: &mut Ws) -> (String, String) {
    let frame = next_frame(ws).await.expect("a frame");
    assert_eq!(frame["type"], "project.ticket.change", "{frame}");
    (
        frame["changeKind"].as_str().unwrap().to_owned(),
        frame["ticketId"].as_str().unwrap().to_owned(),
    )
}

pub(super) async fn act(
    live: &Live,
    cookie: &str,
    path: &str,
    key: &str,
    body: Value,
) -> (StatusCode, Value) {
    let (status, value, _) =
        call(&live.app, "POST", path, Some(cookie), Some(key), Some(body)).await;
    (status, value)
}

/// A command through the world's own router: it publishes to nobody, so setup leaves no frames behind.
pub(super) async fn quiet(
    world: &World,
    cookie: &str,
    path: &str,
    key: &str,
    body: Value,
) -> (StatusCode, Value) {
    let (status, value, _) = call(
        &world.app,
        "POST",
        path,
        Some(cookie),
        Some(key),
        Some(body),
    )
    .await;
    (status, value)
}

/// Frames until a `project.resync_required` comes (other frames of the same command may come first).
pub(super) async fn until_resync(ws: &mut Ws) -> Value {
    for _ in 0..10 {
        let frame = next_frame(ws).await.expect("a frame");
        if frame["type"] == "project.resync_required" {
            return frame;
        }
    }
    panic!("no project.resync_required");
}

pub(super) async fn ticket(world: &World, project: &str, key: &str, body: Value) -> String {
    let (status, value) = make_ticket(world, project, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value["id"].as_str().unwrap().to_owned()
}

pub(super) struct Setup {
    pub(super) project: String,
    workflow: Value,
    pub(super) viewer: String,
    pub(super) open: String,
    pub(super) hidden: String,
}

/// A Project with a person who only reads it, an ordinary ticket and a ticket in a private channel that
/// person is not in.
pub(super) async fn setup(world: &World, name: &str) -> Setup {
    let (project, workflow) = new_project(world, world.workspace_id, name).await;
    let email = format!("{name}-viewer@penfii.test");
    let viewer = viewer_cookie(world, world.workspace_id, &email).await;
    grant(world, &project, user_id_of(world, &email).await, "VIEWER").await;
    let (status, channel, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name":format!("{name}-secret"),"visibility":"PRIVATE","teamId":null,"projectId":project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{channel}");
    let open = ticket(world, &project, "br-open", json!({"title":"Open"})).await;
    let hidden = ticket(
        world,
        &project,
        "br-hidden",
        json!({"title":"Hidden","channelId":channel["id"]}),
    )
    .await;
    Setup {
        project,
        workflow,
        viewer,
        open,
        hidden,
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn archive_trash_restore_and_purge_reach_the_people_who_can_see_the_ticket(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "brl").await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let mut admin_ws = open_board(&live, &owner, &s.project).await;
    let mut viewer_ws = open_board(&live, &s.viewer, &s.project).await;
    let id = &s.open;

    for (n, (command, kind)) in [
        ("archive", "ticket.archived"),
        ("unarchive", "ticket.unarchived"),
        ("trash", "ticket.trashed"),
        ("restore-from-trash", "ticket.restored_from_trash"),
        ("trash", "ticket.trashed"),
        ("purge", "ticket.purged"),
    ]
    .into_iter()
    .enumerate()
    {
        let (status, body) = act(
            &live,
            &owner,
            &format!("/v1/tickets/{id}/commands/{command}"),
            &format!("br-{n}"),
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{command}: {body}");
        for ws in [&mut admin_ws, &mut viewer_ws] {
            assert_eq!(
                next_change(ws).await,
                (kind.to_owned(), id.clone()),
                "{command}"
            );
        }
    }

    // A ticket in a private channel the viewer is not in: the admin is told, the viewer is not. A
    // visible change published afterwards arrives first for the viewer, which shows nothing came before it.
    let other = ticket(world, &s.project, "br-other", json!({"title":"Other"})).await;
    let hidden = &s.hidden;
    let (status, body) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{hidden}/commands/archive"),
        "br-h1",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let (status, body) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{other}/commands/archive"),
        "br-h2",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(
        next_change(&mut admin_ws).await,
        ("ticket.archived".into(), hidden.clone())
    );
    assert_eq!(
        next_change(&mut admin_ws).await,
        ("ticket.archived".into(), other.clone())
    );
    assert_eq!(
        next_change(&mut viewer_ws).await,
        ("ticket.archived".into(), other.clone()),
        "the viewer's first change is the visible one"
    );

    // Archiving what is already archived changes nothing and tells nobody; a later change is the next frame.
    let (status, _) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{other}/commands/archive"),
        "br-h3",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{other}/commands/unarchive"),
        "br-h4",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        next_change(&mut viewer_ws).await,
        ("ticket.unarchived".into(), other)
    );

    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn bulk_archive_and_trash_reach_open_boards(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "brb").await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let mut viewer_ws = open_board(&live, &s.viewer, &s.project).await;
    let second = ticket(world, &s.project, "brb-2", json!({"title":"Two"})).await;
    let workspace = world.workspace_id;

    for (n, (change, kind)) in [("ARCHIVE", "ticket.archived"), ("TRASH", "ticket.trashed")]
        .into_iter()
        .enumerate()
    {
        // The trash change needs a live ticket, so it takes the other one.
        let ids = if change == "ARCHIVE" {
            vec![s.open.clone(), s.hidden.clone()]
        } else {
            vec![second.clone()]
        };
        let (status, body) = act(
            &live,
            &owner,
            &format!("/v1/workspaces/{workspace}/tickets/bulk"),
            &format!("brb-{n}"),
            json!({"ticketIds": ids, "change": {"type": change}}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let expected: Vec<String> = if change == "ARCHIVE" {
            vec![s.open.clone()] // the hidden one is not announced to this viewer
        } else {
            vec![second.clone()]
        };
        for id in expected {
            assert_eq!(next_change(&mut viewer_ws).await, (kind.to_owned(), id));
        }
    }
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn completing_a_sprint_with_an_archive_tells_the_board_to_look_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "brs").await;
    let done = state_id(&s.workflow, "DONE");
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let mut viewer_ws = open_board(&live, &s.viewer, &s.project).await;

    let mut sprints = Vec::new();
    for (n, (starts, ends)) in [("2026-11-02", "2026-11-13"), ("2026-11-16", "2026-11-27")]
        .into_iter()
        .enumerate()
    {
        let (status, value, _) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{}/sprints", s.project),
            Some(&owner),
            Some(&format!("brs-s{n}")),
            Some(json!({"name":format!("S{n}"),"startsOn":starts,"endsOn":ends})),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{value}");
        sprints.push(value["id"].as_str().unwrap().to_owned());
    }
    // One finished task per sprint: the first is archived with the completion, the second on schedule.
    let mut tasks = Vec::new();
    for (n, sprint) in sprints.iter().enumerate() {
        let task = ticket(
            world,
            &s.project,
            &format!("brs-t{n}"),
            json!({"title":format!("Task {n}"),"hierarchyKind":"TASK"}),
        )
        .await;
        let (status, value) = quiet(
            world,
            &owner,
            &format!("/v1/tickets/{task}/commands/assign-sprint"),
            &format!("brs-as{n}"),
            json!({"sprintId":sprint}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (status, value) = quiet(
            world,
            &owner,
            &format!("/v1/sprints/{sprint}/commands/start"),
            &format!("brs-st{n}"),
            json!({"expectedVersion":1}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (status, value) = quiet(
            world,
            &owner,
            &format!("/v1/tickets/{task}/commands/change-status"),
            &format!("brs-d{n}"),
            json!({"expectedRevision":1,"statusId":done}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        tasks.push(task);
    }
    // Immediate: one frame for the Project, not one per ticket.
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/sprints/{}/commands/complete", sprints[0]),
        "brs-c0",
        json!({"expectedVersion":2,"archive":"IMMEDIATE"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let frame = until_resync(&mut viewer_ws).await;
    assert_eq!(frame["projectId"], json!(s.project));

    // Scheduled: the worker's pass returns the notice and the process publishes it.
    let at = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/sprints/{}/commands/complete", sprints[1]),
        "brs-c1",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour'")
        .execute(&world.pool)
        .await
        .unwrap();
    let (handled, notices) = penfii_core::planning::run_due_notices(&world.pool, 10)
        .await
        .unwrap();
    assert_eq!(handled, 1);
    assert_eq!(notices.len(), 1);
    for notice in notices {
        live.changes.send(notice).unwrap();
    }
    until_resync(&mut viewer_ws).await;

    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_board_socket_ends_when_access_is_lost_and_asks_for_a_resync_when_it_falls_behind(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let s = setup(world, "bra").await;
    // A tiny buffer, so a burst without a pause in between makes the socket lag for certain.
    let live = Live::start(world, 4).await;
    let viewer_id = user_id_of(world, "bra-viewer@penfii.test").await;

    // A notice about another Project is not this board's.
    let mut ws = open_board(&live, &s.viewer, &s.project).await;
    live.changes
        .send(ChangeNotice::Ticket {
            project_id: Uuid::new_v4(),
            change_seq: 1001,
            ticket_id: Uuid::new_v4(),
            ticket_revision_no: 1,
            change_kind: "ticket.updated".into(),
            write_id: None,
            shown_in: Default::default(),
        })
        .unwrap();
    live.changes
        .send(ChangeNotice::Ticket {
            project_id: s.project.parse().unwrap(),
            change_seq: 1002,
            ticket_id: s.open.parse().unwrap(),
            ticket_revision_no: 1,
            change_kind: "ticket.updated".into(),
            write_id: None,
            shown_in: Default::default(),
        })
        .unwrap();
    assert_eq!(
        next_change(&mut ws).await,
        ("ticket.updated".into(), s.open.clone())
    );

    // A change of this person's access that leaves them the Project: the Board is read again and the socket stays.
    live.changes
        .send(ChangeNotice::Access { user_id: viewer_id })
        .unwrap();
    let frame = next_frame(&mut ws).await.expect("a frame");
    assert_eq!(frame["type"], "project.resync_required", "{frame}");
    assert_eq!(frame["projectId"], s.project.as_str(), "{frame}");
    live.changes
        .send(ChangeNotice::Ticket {
            project_id: s.project.parse().unwrap(),
            change_seq: 1003,
            ticket_id: s.open.parse().unwrap(),
            ticket_revision_no: 1,
            change_kind: "ticket.updated".into(),
            write_id: None,
            shown_in: Default::default(),
        })
        .unwrap();
    assert_eq!(
        next_change(&mut ws).await,
        ("ticket.updated".into(), s.open.clone()),
        "the socket is still open"
    );

    // Access lost (the role taken away): the socket closes.
    let (status, body, _) = call(
        &live.app,
        "DELETE",
        &format!("/v1/projects/{}/grants/{viewer_id}", s.project),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    // Ended with "gone" (4404), which the browser takes as a normal end: it does not try again, and the screens that
    // show what the person may no longer read are told at once, not after three refused attempts.
    assert_eq!(next_close_code(&mut ws).await, Some(4404));
    grant(world, &s.project, viewer_id, "VIEWER").await;

    // Falling behind: a burst larger than the buffer, sent without yielding.
    let mut ws = open_board(&live, &s.viewer, &s.project).await;
    for seq in 0..32 {
        live.changes
            .send(ChangeNotice::Ticket {
                project_id: s.project.parse().unwrap(),
                change_seq: 1000 + seq,
                ticket_id: s.open.parse().unwrap(),
                ticket_revision_no: 1,
                change_kind: "ticket.updated".into(),
                write_id: None,
                shown_in: Default::default(),
            })
            .unwrap();
    }
    let mut seen_resync = false;
    while let Some(frame) = next_frame(&mut ws).await {
        if frame["type"] == "project.resync_required" {
            seen_resync = true;
        }
    }
    assert!(
        seen_resync,
        "the socket asks the client to read the board again, then closes"
    );
    live.stop();
}

/// A socket that ends because the person's access changed says so with a closing handshake: a dropped connection is what a
/// browser reports as an error (Firefox: CLOSE_ABNORMAL), and the page then counts a problem where nothing went wrong. The
/// page opens the socket again and reads what it may see now.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_user_socket_ends_with_a_closing_handshake_when_the_persons_access_changes(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 8).await;
    let mut ws = open_user(&live, &world.owner_cookie).await;
    live.changes
        .send(ChangeNotice::Access {
            user_id: world.owner_id,
        })
        .unwrap();
    assert_eq!(next_close_code(&mut ws).await, Some(1000));
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_user_socket_carries_only_the_persons_own_notices(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 4).await;
    let owner = world.owner_id;
    let mut ws = open_user(&live, &world.owner_cookie).await;

    // Someone else's notices, then the person's own: the first frame is the own one.
    live.changes
        .send(ChangeNotice::Inbox {
            user_id: Uuid::new_v4(),
        })
        .unwrap();
    live.changes
        .send(ChangeNotice::Space {
            user_id: Uuid::new_v4(),
        })
        .unwrap();
    live.changes
        .send(ChangeNotice::Inbox { user_id: owner })
        .unwrap();
    assert_eq!(next_frame(&mut ws).await.unwrap()["type"], "inbox.changed");
    live.changes
        .send(ChangeNotice::Space { user_id: owner })
        .unwrap();
    assert_eq!(next_frame(&mut ws).await.unwrap()["type"], "space.changed");

    // Falling behind: every screen is told to look again, the work lists and the Doc tree of each Workspace included.
    for _ in 0..32 {
        live.changes
            .send(ChangeNotice::Project {
                project_id: Uuid::new_v4(),
                change_seq: None,
                write_id: None,
            })
            .unwrap();
    }
    let types = [
        next_frame(&mut ws).await.unwrap()["type"].clone(),
        next_frame(&mut ws).await.unwrap()["type"].clone(),
    ];
    assert_eq!(types, [json!("inbox.changed"), json!("space.changed")]);
    for kind in ["work.changed", "docs.changed"] {
        assert_eq!(
            next_frame(&mut ws).await.unwrap(),
            json!({"v":1,"type":kind,"workspaceId":world.workspace_id})
        );
    }

    // Access lost: the socket closes.
    live.changes
        .send(ChangeNotice::Access { user_id: owner })
        .unwrap();
    assert!(next_frame(&mut ws).await.is_none());
    live.stop();
}

/// A message in a conversation the person counts unread messages of reaches their user socket as one "unread.changed"
/// (many messages within a moment, one frame); a message in a conversation they have no part in reaches it not at all.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_in_a_conversation_the_person_is_in_tells_their_user_socket_to_count_again(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 64).await;
    let ws_id = world.workspace_id;
    let (writer_id, writer) = super::invite_member(world, ws_id, "ADMIN").await;
    let owner = world.owner_cookie.clone();
    let post = |cookie: String, conversation: String, text: &'static str| {
        let app = live.app.clone();
        async move {
            let (status, body, _) = call(
                &app,
                "POST",
                &format!("/v1/conversations/{conversation}/messages"),
                Some(&cookie),
                Some(&Uuid::new_v4().to_string()),
                Some(json!({"bodyMd": text})),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
        }
    };
    let make = |cookie: String, name: &'static str| {
        let app = live.app.clone();
        async move {
            let (status, body, _) = call(
                &app,
                "POST",
                &format!("/v1/workspaces/{ws_id}/channels"),
                Some(&cookie),
                None,
                Some(json!({"name": name, "visibility": "PRIVATE", "teamId": null, "projectId": null})),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            body["id"].as_str().unwrap().to_owned()
        }
    };
    // The writer's own private channel: the owner has no part in it. The owner's channel: the writer is added to it.
    let hers = make(writer.clone(), "hers-only").await;
    let ours = make(owner.clone(), "ours").await;
    let (status, body, _) = call(
        &live.app,
        "PUT",
        &format!("/v1/channels/{ours}/members/{writer_id}"),
        Some(&owner),
        None,
        Some(json!({})),
    )
    .await;
    assert!(status.is_success(), "{status} {body}");
    // Adding a member tells that person's sockets (a Space notice for them, not for the owner); read it from the owner's.
    let mut ws = open_user(&live, &owner).await;

    post(writer.clone(), hers, "nobody here").await;
    // The sentinel is the owner's own notice: the first frame is it, and nothing follows (the writer's message is none of the owner's).
    live.changes
        .send(ChangeNotice::Space {
            user_id: world.owner_id,
        })
        .unwrap();
    assert_eq!(next_frame(&mut ws).await.unwrap()["type"], "space.changed");
    assert!(
        next_frame_for(&mut ws, Duration::from_millis(2500))
            .await
            .is_none(),
        "no unread frame for a conversation the owner is not in"
    );

    // Two messages in the owner's channel within a moment: one frame.
    post(writer.clone(), ours.clone(), "first").await;
    post(writer.clone(), ours.clone(), "second").await;
    let frame = next_frame_for(&mut ws, Duration::from_millis(5000))
        .await
        .expect("an unread frame");
    assert_eq!(frame["type"], "unread.changed", "{frame}");
    assert_eq!(
        frame["conversationIds"],
        json!([ours]),
        "the counted conversation, once: {frame}"
    );
    assert_eq!(frame["workspaceId"], json!(ws_id), "{frame}");
    assert_eq!(frame.as_object().unwrap().len(), 4, "{frame}");
    assert!(
        next_frame_for(&mut ws, Duration::from_millis(2500))
            .await
            .is_none(),
        "one frame for both messages"
    );
    live.stop();
}

/// The frame names conversations, so it is held to what the person may read at the moment it is sent: of the
/// conversations that changed within one window, not a private channel they are not in, nor one they have been removed
/// from since its message (PFI-222).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_unread_frame_names_only_what_the_person_may_read_now(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 64).await;
    let ws_id = world.workspace_id;
    let (writer_id, writer) = super::invite_member(world, ws_id, "ADMIN").await;
    let owner = world.owner_cookie.clone();
    let make = |cookie: String, name: &'static str| {
        let app = live.app.clone();
        async move {
            let (status, body, _) = call(
                &app,
                "POST",
                &format!("/v1/workspaces/{ws_id}/channels"),
                Some(&cookie),
                None,
                Some(json!({"name": name, "visibility": "PRIVATE", "teamId": null, "projectId": null})),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            body["id"].as_str().unwrap().parse::<Uuid>().unwrap()
        }
    };
    let never = make(owner.clone(), "not-theirs").await;
    let lost = make(owner.clone(), "left-again").await;
    let kept = make(owner.clone(), "still-theirs").await;
    let member = |method: &'static str, channel: Uuid| {
        let app = live.app.clone();
        let owner = owner.clone();
        async move {
            let (status, body, _) = call(
                &app,
                method,
                &format!("/v1/channels/{channel}/members/{writer_id}"),
                Some(&owner),
                None,
                (method == "PUT").then(|| json!({})),
            )
            .await;
            assert!(status.is_success(), "{status} {body}");
        }
    };
    member("PUT", lost).await;
    member("PUT", kept).await;
    member("DELETE", lost).await;
    // Opened after the membership changes: their notices would end this socket.
    let mut ws = open_user(&live, &writer).await;
    for conversation_id in [never, lost, kept] {
        live.changes
            .send(ChangeNotice::Conversation {
                conversation_id,
                workspace_id: ws_id,
                change_seq: 1,
                message_id: Uuid::new_v4(),
                message_version: 1,
                change_kind: "message.created".to_string(),
            })
            .unwrap();
    }
    let frame = next_frame_for(&mut ws, Duration::from_millis(5000))
        .await
        .expect("an unread frame");
    assert_eq!(frame["conversationIds"], json!([kept]), "{frame}");
    live.stop();
}

/// F2 (step 19): a burst over the window's capacity must not hide a change. More than 256 different conversations change
/// at once; the person is in none of the ones named, so asking cannot say yes, and the socket still tells the screen to
/// count again, because it can no longer say which conversations changed.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_burst_over_the_window_capacity_still_tells_the_socket_to_count_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 1024).await;
    let owner = world.owner_cookie.clone();
    let mut ws = open_user(&live, &owner).await;
    for n in 0..300_i64 {
        live.changes
            .send(ChangeNotice::Conversation {
                conversation_id: Uuid::new_v4(),
                workspace_id: world.workspace_id,
                change_seq: n + 1,
                message_id: Uuid::new_v4(),
                message_version: 1,
                change_kind: "message.created".to_string(),
            })
            .unwrap();
    }
    let frame = next_frame_for(&mut ws, Duration::from_millis(5000))
        .await
        .expect("an unread frame for a burst whose conversations were not all kept");
    assert_eq!(frame["type"], "unread.changed", "{frame}");
    assert!(frame.get("conversationIds").is_none(), "{frame}");
    assert!(frame.get("workspaceId").is_none(), "{frame}");
    live.stop();
}

/// F1 (step 19): a notice of another Workspace is dropped in memory. The conversation named is the owner's own, so
/// asking would say yes: only the Workspace tells it is none of this socket's.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_notice_of_another_workspace_makes_no_count_for_the_socket(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let (status, ours, _) = call(
        &live.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&owner),
        None,
        Some(
            json!({"name": "ours-f1", "visibility": "PRIVATE", "teamId": null, "projectId": null}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ours}");
    let conversation_id: Uuid = ours["id"].as_str().unwrap().parse().unwrap();
    let mut ws = open_user(&live, &owner).await;
    let notice = |workspace_id: Uuid| ChangeNotice::Conversation {
        conversation_id,
        workspace_id,
        change_seq: 1,
        message_id: Uuid::new_v4(),
        message_version: 1,
        change_kind: "message.created".to_string(),
    };
    live.changes.send(notice(Uuid::new_v4())).unwrap();
    assert!(
        next_frame_for(&mut ws, Duration::from_millis(2500))
            .await
            .is_none(),
        "a notice of a Workspace the person is not in is not even looked at"
    );
    live.changes.send(notice(world.workspace_id)).unwrap();
    let frame = next_frame_for(&mut ws, Duration::from_millis(5000))
        .await
        .expect("the same notice of their own Workspace counts");
    assert_eq!(frame["type"], "unread.changed", "{frame}");
    live.stop();
}

/// Conversations of two Workspaces that change within one window make a frame each, so that the client reads nothing of
/// the Workspace a message did not come to (PFI-243).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn each_workspace_gets_an_unread_frame_of_its_own(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let second = super::workspace(world, "second-243").await;
    let mut expected = Vec::new();
    for workspace_id in [world.workspace_id, second] {
        let (status, channel, _) = call(
            &live.app,
            "POST",
            &format!("/v1/workspaces/{workspace_id}/channels"),
            Some(&owner),
            None,
            Some(
                json!({"name": "both", "visibility": "PRIVATE", "teamId": null, "projectId": null}),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{channel}");
        expected.push((
            workspace_id,
            channel["id"].as_str().unwrap().parse::<Uuid>().unwrap(),
        ));
    }
    let mut ws = open_user(&live, &owner).await;
    for (workspace_id, conversation_id) in &expected {
        live.changes
            .send(ChangeNotice::Conversation {
                conversation_id: *conversation_id,
                workspace_id: *workspace_id,
                change_seq: 1,
                message_id: Uuid::new_v4(),
                message_version: 1,
                change_kind: "message.created".to_string(),
            })
            .unwrap();
    }
    let mut got = Vec::new();
    for _ in 0..2 {
        let frame = next_frame_for(&mut ws, Duration::from_millis(5000))
            .await
            .expect("an unread frame");
        assert_eq!(frame["type"], "unread.changed", "{frame}");
        got.push((
            frame["workspaceId"].clone(),
            frame["conversationIds"].clone(),
        ));
    }
    expected.sort();
    let expected: Vec<_> = expected
        .iter()
        .map(|(workspace_id, id)| (json!(workspace_id), json!([id])))
        .collect();
    assert_eq!(got, expected);
    live.stop();
}

/// Step 22: the web route announces the notices core returns for a person added to a Team (the MCP tool is tested in
/// `mcp_org`): an Access and a Space notice for the added person after the commit; the same role again tells nobody.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn adding_a_team_member_through_the_route_tells_the_person_s_open_screens(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 64).await;
    let ws_id = world.workspace_id;
    let (member_id, _member) = super::invite_member(world, ws_id, "MEMBER").await;
    let owner = world.owner_cookie.clone();
    let (status, team, _) = call(
        &live.app,
        "POST",
        &format!("/v1/workspaces/{ws_id}/teams"),
        Some(&owner),
        None,
        Some(json!({"name": "route-notify", "members": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{team}");
    let team_id = team["id"].as_str().unwrap();
    let mut realtime = live.changes.subscribe();
    let put = |role: &'static str| {
        let (app, owner) = (live.app.clone(), owner.clone());
        let path = format!("/v1/workspaces/{ws_id}/teams/{team_id}/members/{member_id}");
        async move {
            let (status, body, _) = call(
                &app,
                "PUT",
                &path,
                Some(&owner),
                None,
                Some(json!({"role": role})),
            )
            .await;
            assert!(status.is_success(), "{status} {body}");
        }
    };
    put("MEMBER").await;
    let mut told = Vec::new();
    while let Ok(notice) = realtime.try_recv() {
        told.push(notice);
    }
    assert!(
        told.iter()
            .any(|n| matches!(n, ChangeNotice::Access { user_id } if *user_id == member_id)),
        "{told:?}"
    );
    assert!(
        told.iter()
            .any(|n| matches!(n, ChangeNotice::Space { user_id } if *user_id == member_id)),
        "{told:?}"
    );
    put("MEMBER").await;
    assert!(
        realtime.try_recv().is_err(),
        "the same role again tells nobody"
    );
    live.stop();
}

async fn next_frame_for(ws: &mut Ws, limit: Duration) -> Option<Value> {
    let by = tokio::time::Instant::now() + limit;
    loop {
        match tokio::time::timeout_at(by, ws.next()).await {
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                let frame = serde_json::from_str(text.as_ref()).ok()?;
                if !is_heartbeat(&frame) {
                    return Some(frame);
                }
            }
            _ => return None,
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reconnecting_board_socket_is_caught_up_from_the_change_feed_without_hidden_tickets(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let s = setup(world, "brr").await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();

    // The first connection has no position: no frames, and `project.ready` names the head of the feed.
    let (ws, before, ready) = open_board_after(&live, &s.viewer, &s.project, 0).await;
    assert!(before.is_empty(), "{before:?}");
    let seen = ready["headSeq"].as_i64().expect("headSeq");
    assert!(seen >= 2, "the setup wrote changes: {ready}");
    drop(ws);

    // While nobody listens: a visible ticket and a hidden ticket change.
    for (n, id) in [&s.open, &s.hidden].into_iter().enumerate() {
        let (status, body) = quiet(
            world,
            &owner,
            &format!("/v1/tickets/{id}/commands/archive"),
            &format!("brr-{n}"),
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    }

    // The viewer is caught up with the visible change only, in order, then told the head.
    let (_ws, frames, ready) = open_board_after(&live, &s.viewer, &s.project, seen).await;
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["type"], "project.ticket.change");
    assert_eq!(frames[0]["ticketId"], json!(s.open));
    assert_eq!(frames[0]["changeKind"], "ticket.archived");
    assert!(frames[0]["changeSeq"].as_i64().unwrap() > seen);
    assert_eq!(ready["headSeq"].as_i64().unwrap(), seen + 2);
    // The admin sees both.
    let (_ws, frames, _) = open_board_after(&live, &owner, &s.project, seen).await;
    let ids: Vec<_> = frames
        .iter()
        .map(|frame| frame["ticketId"].clone())
        .collect();
    assert_eq!(ids, vec![json!(s.open), json!(s.hidden)]);

    // A live change carries its position too.
    let (mut ws, _, ready) = open_board_after(&live, &s.viewer, &s.project, seen + 2).await;
    assert_eq!(ready["headSeq"].as_i64().unwrap(), seen + 2);
    let (status, body) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{}/commands/unarchive", s.open),
        "brr-u",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let frame = next_frame(&mut ws).await.expect("a live change");
    assert_eq!(frame["changeSeq"].as_i64().unwrap(), seen + 3, "{frame}");
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_position_the_feed_cannot_continue_from_means_read_the_project_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "brn").await;
    let live = Live::start(world, 64).await;

    // Ahead of the feed (a restored database, another server): the client cannot trust what it holds.
    let (_ws, before, ready) = open_board_after(&live, &s.viewer, &s.project, 10_000).await;
    assert_eq!(before.len(), 1, "{before:?}");
    assert_eq!(before[0]["type"], "project.resync_required");
    assert_eq!(before[0]["projectId"], json!(s.project));
    // The ready frame still gives the head, so the client starts from it after reading the Project.
    assert!(ready["headSeq"].as_i64().unwrap() < 10_000);

    // Too far behind to replay: more changes than the socket replays.
    for n in 0..520 {
        sqlx::query(
            "INSERT INTO penfii.project_ticket_changes(project_id,change_seq,ticket_id,ticket_revision_no,change_kind)
             SELECT $1, coalesce(max(change_seq),0)+1, $2, 1, 'ticket.updated' FROM penfii.project_ticket_changes WHERE project_id=$1",
        )
        .bind(s.project.parse::<Uuid>().unwrap())
        .bind(s.open.parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap_or_else(|error| panic!("{n}: {error}"));
    }
    let (_ws, before, _) = open_board_after(&live, &s.viewer, &s.project, 1).await;
    assert_eq!(before.len(), 1, "{}", before.len());
    assert_eq!(before[0]["type"], "project.resync_required");
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn changes_no_ticket_record_carries_tell_the_board_to_read_the_project_again(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "brp").await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    let mut ws = open_board(&live, &s.viewer, &s.project).await;

    async fn expect_resync(ws: &mut Ws, what: &str) {
        let frame = next_frame(ws)
            .await
            .unwrap_or_else(|| panic!("{what}: no frame"));
        assert_eq!(frame["type"], "project.resync_required", "{what}: {frame}");
    }
    let (status, sprint) = act(
        &live,
        &owner,
        &format!("/v1/projects/{}/sprints", s.project),
        "brp-s",
        json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sprint}");
    expect_resync(&mut ws, "create sprint").await;
    let sprint_id = sprint["id"].as_str().unwrap().to_owned();
    let (status, body, _) = call(
        &live.app,
        "PATCH",
        &format!("/v1/sprints/{sprint_id}"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":1,"name":"Renamed"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    expect_resync(&mut ws, "update sprint").await;
    let (status, body) = act(
        &live,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/start"),
        "brp-st",
        json!({"expectedVersion":2}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    expect_resync(&mut ws, "start sprint").await;
    let (status, milestone) = act(
        &live,
        &owner,
        &format!("/v1/projects/{}/milestones", s.project),
        "brp-m",
        json!({"name":"Beta"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{milestone}");
    expect_resync(&mut ws, "create milestone").await;
    let milestone_id = milestone["id"].as_str().unwrap();
    let (status, body, _) = call(
        &live.app,
        "PATCH",
        &format!("/v1/milestones/{milestone_id}"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":1,"name":"Beta 2"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    expect_resync(&mut ws, "update milestone").await;
    let done = state_id(&s.workflow, "DONE");
    let (status, body, _) = call(
        &live.app,
        "PATCH",
        &format!("/v1/projects/{}/workflow/states/{done}", s.project),
        Some(&owner),
        None,
        Some(json!({"expectedWorkflowVersion": s.workflow["version"], "wipLimit": 5})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    expect_resync(&mut ws, "workflow state").await;
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn losing_the_project_tells_someone_who_held_no_channel_membership(pool: PgPool) {
    // A person who reads the Project only through their role holds no channel membership row, so the
    // memberships the removal takes are none of theirs; their open screens must still be told: the
    // user socket closes, and the client reads its Space again when it reconnects.
    let world = &World::new(pool).await;
    let s = setup(world, "brl").await;
    let live = Live::start(world, 64).await;
    let viewer_id = user_id_of(world, "brl-viewer@penfii.test").await;
    let mut user = open_user(&live, &s.viewer).await;

    let (status, body, _) = call(
        &live.app,
        "DELETE",
        &format!("/v1/projects/{}/grants/{viewer_id}", s.project),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    // A notice the user socket would pass on if it were still open, published after the removal.
    // Sending fails when the socket was the last to listen and has closed already.
    let _ = live
        .changes
        .send(ChangeNotice::Inbox { user_id: viewer_id });
    let user_frame = next_frame(&mut user).await;
    assert!(
        user_frame.is_none(),
        "the user socket closes: {user_frame:?}"
    );

    // Opened again, the board socket is refused.
    let mut request = format!("ws://{}/v1/ws/projects/{}", live.addr, s.project)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", s.viewer.parse().unwrap());
    assert!(tokio_tungstenite::connect_async(request).await.is_err());
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn losing_the_project_through_its_team_tells_the_teams_people(pool: PgPool) {
    // The same for someone who takes part only through a Team, in each way the Team can stop
    // giving them the Project: its participation ended, its link removed, or they left the Team.
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "brt").await;
    let cookie = viewer_cookie(world, world.workspace_id, "brt-member@penfii.test").await;
    let member = user_id_of(world, "brt-member@penfii.test").await;
    let live = Live::start(world, 64).await;
    let ws = world.workspace_id;
    let owner = &world.owner_cookie;
    let app = &live.app;
    let run = |method: &'static str, path: String, body: Option<Value>| async move {
        let (status, value, _) = call(app, method, &path, Some(owner), None, body).await;
        assert!(status.is_success(), "{method} {path}: {status} {value}");
        value
    };
    let team = run(
        "POST",
        format!("/v1/workspaces/{ws}/teams"),
        Some(json!({"name": "Crew", "members": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let join_team = format!("/v1/workspaces/{ws}/teams/{team}/members/{member}");
    let link = format!("/v1/projects/{project}/teams/{team}");
    let participation = format!("/v1/projects/{project}/teams/{team}/participation");
    run("PUT", join_team.clone(), Some(json!({"role": "MEMBER"}))).await;
    run("PUT", link.clone(), None).await;
    run(
        "PUT",
        participation.clone(),
        Some(json!({"role": "EDITOR"})),
    )
    .await;

    let losses: [(&str, &str, String, Option<Value>); 3] = [
        (
            "participation ended",
            "PUT",
            participation.clone(),
            Some(json!({"role": null})),
        ),
        ("link removed", "DELETE", link.clone(), None),
        ("left the Team", "DELETE", join_team.clone(), None),
    ];
    for (what, method, path, body) in losses {
        let mut user = open_user(&live, &cookie).await;
        run(method, path, body).await;
        let _ = live.changes.send(ChangeNotice::Inbox { user_id: member });
        let frame = next_frame(&mut user).await;
        assert!(frame.is_none(), "{what}: the user socket closes: {frame:?}");
        // In again for the next way out.
        run("PUT", join_team.clone(), Some(json!({"role": "MEMBER"}))).await;
        run("PUT", link.clone(), None).await;
        run(
            "PUT",
            participation.clone(),
            Some(json!({"role": "EDITOR"})),
        )
        .await;
    }
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_source_change_reaches_the_board_that_shows_it_as_a_mirror(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, world.workspace_id, "mrs").await;
    let (b, b_flow) = new_project(world, world.workspace_id, "mrt").await;
    let (c, _) = new_project(world, world.workspace_id, "mro").await;
    let id = ticket(world, &a, "mr-1", json!({"title":"Shared"})).await;
    let initial = b_flow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let (status, value) = quiet(
        world,
        &owner,
        &format!("/v1/tickets/{id}/mirrors"),
        "mr-add",
        json!({"projectId": b, "statusId": initial}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let live = Live::start(world, 64).await;
    let mut shown = open_board(&live, &owner, &b).await;
    let mut other = open_board(&live, &owner, &c).await;
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{id}/commands/archive"),
        "mr-archive",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status} {value}");
    // The Board with the card reads again; a Board without one hears nothing.
    until_resync(&mut shown).await;
    assert!(next_frame_within(&mut other).await.is_none());
    // Trashing it (it leaves the Board) is told as well.
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{id}/commands/unarchive"),
        "mr-unarchive",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status} {value}");
    until_resync(&mut shown).await;
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{id}/commands/trash"),
        "mr-trash",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status} {value}");
    until_resync(&mut shown).await;
    live.stop();
}

/// PFI-145: a Mirror placement takes a number in the Project's feed. The `project.resync_required` it causes names that
/// number (`changeSeq`), so the next Ticket change of the Project, which has the next number, is no gap for the client.
/// A change with no record in the feed (a workflow change) names none.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirror_placement_names_its_feed_number_in_the_resync_frame(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (a, _) = new_project(world, world.workspace_id, "mfs").await;
    let (b, b_flow) = new_project(world, world.workspace_id, "mft").await;
    let id = ticket(world, &a, "mf-1", json!({"title": "Shared"})).await;
    let initial = b_flow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let live = Live::start(world, 64).await;
    let mut board = open_board(&live, &owner, &b).await;
    let project: Uuid = b.parse().unwrap();
    let head = |world: &World| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT coalesce(max(change_seq), 0) FROM penfii.project_ticket_changes WHERE project_id = $1",
            )
            .bind(project)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let before = head(world).await;

    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/tickets/{id}/mirrors"),
        "mf-add",
        json!({"projectId": b, "statusId": initial}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let placed = until_resync(&mut board).await;
    let number = head(world).await;
    assert_eq!(number, before + 1, "the placement took the next number");
    assert_eq!(placed["changeSeq"], number, "{placed}");

    // The next Ticket change of the Project is the very next number: nothing in between.
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/projects/{b}/tickets"),
        "mf-next",
        json!({"title": "Next", "hierarchyKind": "TASK", "fileIds": []}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let next = loop {
        let frame = next_frame(&mut board).await.expect("a frame");
        if frame["type"] == "project.ticket.change" {
            break frame;
        }
    };
    assert_eq!(next["changeSeq"], number + 1, "{next}");

    // A change the feed has no record of is announced without a number, as before.
    let (status, value) = act(
        &live,
        &owner,
        &format!("/v1/projects/{b}/workflow/states"),
        "mf-state",
        json!({"expectedWorkflowVersion": b_flow["version"], "name": "Review",
               "category": "IN_PROGRESS", "position": 15}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let state = until_resync(&mut board).await;
    assert!(state.get("changeSeq").is_none(), "{state}");
    live.stop();
}

async fn next_frame_within(ws: &mut Ws) -> Option<Value> {
    next_frame_for(ws, Duration::from_millis(700)).await
}

/// fix2 step 1 (mirrors): a ticket that left this Project for one the viewer cannot read, and is then mirrored back,
/// is not announced again on replay. The viewer saw it leave (`ticket.moved_out`); its later Mirror rows in this
/// Project's feed name the ticket and its revision, which only someone who may read the source may learn.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_that_moved_away_and_was_mirrored_back_is_replayed_only_to_who_may_read_it(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let s = setup(world, "mrb").await;
    let owner = world.owner_cookie.clone();
    let (closed, _) = new_project(world, world.workspace_id, "mrb-closed").await;
    let live = Live::start(world, 64).await;
    let (ws, _, ready) = open_board_after(&live, &s.viewer, &s.project, 0).await;
    let seen = ready["headSeq"].as_i64().unwrap();
    drop(ws);
    let (_, detail, _) = call(
        &world.app,
        "GET",
        &format!("/v1/tickets/{}", s.open),
        Some(&owner),
        None,
        None,
    )
    .await;
    let (status, body) = quiet(
        world,
        &owner,
        &format!("/v1/tickets/{}/commands/move-to-project", s.open),
        "mrb-move",
        json!({"targetProjectId": closed, "expectedRevision": detail["revisionNo"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let initial = s.workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|st| st["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let (status, body) = quiet(
        world,
        &owner,
        &format!("/v1/tickets/{}/mirrors", s.open),
        "mrb-mirror",
        json!({"projectId": s.project, "statusId": initial}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    // The viewer is told the ticket left, and nothing after that.
    let (_ws, frames, _) = open_board_after(&live, &s.viewer, &s.project, seen).await;
    let kinds: Vec<_> = frames
        .iter()
        .map(|f| f["changeKind"].as_str().unwrap_or("").to_owned())
        .collect();
    assert_eq!(kinds, vec!["ticket.moved_out".to_owned()], "{frames:?}");
    // The owner, who reads the new Project, hears the Mirror too.
    let (_ws, frames, _) = open_board_after(&live, &owner, &s.project, seen).await;
    assert!(frames.len() >= 2, "{frames:?}");
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_new_project_role_reaches_the_persons_open_board_and_user_socket(pool: PgPool) {
    // A viewer of the target Project has its Board open; a Ticket of another Project is mirrored there. The card is not
    // theirs until they may read the source. Giving them a role there is told live: their user socket closes (the
    // client reads its Space again when it reconnects) and their open Board is told to read the Project again. Nobody
    // else hears of it, and the frame names only the Project already open.
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let s = setup(world, "brg").await;
    let viewer_id = user_id_of(world, "brg-viewer@penfii.test").await;
    let (source, _) = new_project(world, world.workspace_id, "brgs").await;
    let id = ticket(world, &source, "brg-1", json!({"title":"Shared"})).await;
    let initial = s.workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|state| state["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let (status, value) = quiet(
        world,
        &owner,
        &format!("/v1/tickets/{id}/mirrors"),
        "brg-mirror",
        json!({"projectId": s.project, "statusId": initial}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    let mirrors = |board: &Value| -> usize {
        board["columns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|column| column["mirrors"].as_array().map_or(0, Vec::len))
            .sum()
    };
    let (status, board, _) = call(
        &world.app,
        "GET",
        &format!("/v1/projects/{}/board", s.project),
        Some(&s.viewer),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{board}");
    assert_eq!(
        mirrors(&board),
        0,
        "the source is not the viewer's to read yet"
    );

    let live = Live::start(world, 64).await;
    let mut viewer_board = open_board(&live, &s.viewer, &s.project).await;
    let mut viewer_user = open_user(&live, &s.viewer).await;
    let mut owner_board = open_board(&live, &owner, &s.project).await;

    let (status, body, _) = call(
        &live.app,
        "PUT",
        &format!("/v1/projects/{source}/grants/{viewer_id}"),
        Some(&owner),
        None,
        Some(json!({"role":"VIEWER"})),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");

    let frame = next_frame(&mut viewer_board).await.expect("a frame");
    assert_eq!(frame["type"], "project.resync_required", "{frame}");
    assert_eq!(frame["projectId"], s.project.as_str(), "{frame}");
    let user_frame = next_frame(&mut viewer_user).await;
    assert!(
        user_frame.is_none(),
        "the user socket closes: {user_frame:?}"
    );
    // The owner's Board hears nothing of it: a change of the Project published afterwards is the next frame there.
    live.changes
        .send(ChangeNotice::Ticket {
            project_id: s.project.parse().unwrap(),
            change_seq: 1_000_000,
            ticket_id: s.open.parse().unwrap(),
            ticket_revision_no: 1,
            change_kind: "ticket.updated".into(),
            write_id: None,
            shown_in: Default::default(),
        })
        .unwrap();
    assert_eq!(
        next_change(&mut owner_board).await,
        ("ticket.updated".into(), s.open.clone())
    );

    // What the Board reads now shows the card.
    let (status, board, _) = call(
        &world.app,
        "GET",
        &format!("/v1/projects/{}/board", s.project),
        Some(&s.viewer),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{board}");
    assert_eq!(mirrors(&board), 1, "{board}");
    live.stop();
}

/// A command carrying the browser's mark of the write (`X-Penfii-Write-Id`).
async fn marked(
    live: &Live,
    cookie: &str,
    (method, path): (&str, &str),
    key: Option<&str>,
    mark: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = crate::common::request(method, path, Some(cookie), key, Some(body));
    request
        .headers_mut()
        .insert("x-penfii-write-id", mark.parse().unwrap());
    let (status, value, _) = crate::common::send(&live.app, request).await.parts();
    (status, value)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_write_s_mark_reaches_only_the_frames_of_the_change_it_caused(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "bwm").await;
    let live = Live::start(world, 64).await;
    let owner = world.owner_cookie.clone();
    // The writer's own session sees its marks; another person's open Board gets every frame as if unmarked.
    let mut ws = open_board(&live, &owner, &s.project).await;
    let mut other = open_board(&live, &s.viewer, &s.project).await;

    let sprints = format!("/v1/projects/{}/sprints", s.project);
    let (status, sprint) = marked(
        &live,
        &owner,
        ("POST", &sprints),
        Some("bwm-s"),
        "0b6c0c8e-6d3a-4f43-9a8e-2f0d2b1c6a11",
        json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sprint}");
    let frame = until_resync(&mut ws).await;
    assert_eq!(
        frame["writeId"], "0b6c0c8e-6d3a-4f43-9a8e-2f0d2b1c6a11",
        "{frame}"
    );
    assert_eq!(
        until_resync(&mut other).await,
        json!({"v":1,"type":"project.resync_required","projectId":s.project}),
        "another person's Board: the frame of an unmarked write"
    );

    // The same kind of change without a mark: the frame is as it always was.
    let sprint_path = format!("/v1/sprints/{}", sprint["id"].as_str().unwrap());
    let (status, body, _) = call(
        &live.app,
        "PATCH",
        &sprint_path,
        Some(&owner),
        None,
        Some(json!({"expectedVersion":1,"name":"Renamed"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let frame = until_resync(&mut ws).await;
    assert_eq!(
        frame,
        json!({"v":1,"type":"project.resync_required","projectId":s.project}),
        "an unmarked write"
    );
    until_resync(&mut other).await;

    // Something that is not a mark is ignored, not passed on.
    let (status, body) = marked(
        &live,
        &owner,
        ("PATCH", &sprint_path),
        None,
        "not a mark",
        json!({"expectedVersion":2,"name":"Again"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let frame = until_resync(&mut ws).await;
    assert!(frame.get("writeId").is_none(), "{frame}");
    until_resync(&mut other).await;

    // A Ticket change names its write's mark too, beside its position in the feed.
    let ticket_path = format!("/v1/tickets/{}", s.open);
    let (status, body) = marked(
        &live,
        &owner,
        ("PATCH", &ticket_path),
        Some("bwm-t1"),
        "w-ticket-1",
        json!({"expectedRevision":1,"title":"Open, renamed"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let frame = next_frame(&mut ws).await.expect("a ticket change");
    assert_eq!(frame["type"], "project.ticket.change", "{frame}");
    assert_eq!(frame["ticketId"], s.open.as_str(), "{frame}");
    assert_eq!(frame["writeId"], "w-ticket-1", "{frame}");
    assert!(frame["changeSeq"].is_i64(), "{frame}");
    let mut unmarked = frame.clone();
    unmarked.as_object_mut().unwrap().remove("writeId");
    assert_eq!(
        next_frame(&mut other).await.expect("a ticket change"),
        unmarked,
        "another person's Board: the frame without the mark"
    );

    let (status, body, _) = call(
        &live.app,
        "PATCH",
        &ticket_path,
        Some(&owner),
        Some("bwm-t2"),
        Some(json!({"expectedRevision":2,"title":"Open, once more"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let frame = next_frame(&mut ws).await.expect("a ticket change");
    assert_eq!(frame["type"], "project.ticket.change", "{frame}");
    assert!(frame.get("writeId").is_none(), "an unmarked write: {frame}");
    live.stop();
}

/// A member who saw another person's mark cannot make that person's tab take their change for its own echo (and so
/// skip reading it): a mark reaches only the session that sent it, and the same id sent from another session is not
/// that mark.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mark_reused_by_another_session_does_not_reach_the_session_that_made_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let s = setup(world, "bwr").await;
    let live = Live::start(world, 64).await;
    let victim = world.owner_cookie.clone();
    // Another admin of the Project: they may change its Tickets and its plan.
    let other_admin = "bwr-admin@penfii.test";
    let attacker = viewer_cookie(world, world.workspace_id, other_admin).await;
    grant(
        world,
        &s.project,
        user_id_of(world, other_admin).await,
        "ADMIN",
    )
    .await;
    let mut victim_ws = open_board(&live, &victim, &s.project).await;
    let mut attacker_ws = open_board(&live, &attacker, &s.project).await;
    // The victim's second device: the same person, not the session that wrote.
    let elsewhere = crate::common::sign_in(
        &live.app,
        crate::common::OWNER_EMAIL,
        crate::common::OWNER_PASSWORD,
    )
    .await;
    let mut elsewhere_ws = open_board(&live, &elsewhere, &s.project).await;
    let ticket_path = format!("/v1/tickets/{}", s.open);

    // The victim's own write: only the victim's session sees its mark.
    let (status, body) = marked(
        &live,
        &victim,
        ("PATCH", &ticket_path),
        Some("bwr-1"),
        "victim-mark",
        json!({"expectedRevision":1,"title":"Mine"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mine = next_frame(&mut victim_ws).await.expect("a ticket change");
    assert_eq!(mine["writeId"], "victim-mark", "{mine}");
    for ws in [&mut attacker_ws, &mut elsewhere_ws] {
        let frame = next_frame(ws).await.expect("a ticket change");
        assert!(frame.get("writeId").is_none(), "{frame}");
    }

    // The attacker, who could have seen that mark, sends their own change with it.
    let (status, body) = marked(
        &live,
        &attacker,
        ("PATCH", &ticket_path),
        Some("bwr-2"),
        "victim-mark",
        json!({"expectedRevision":2,"title":"Theirs"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let theirs = next_frame(&mut victim_ws).await.expect("a ticket change");
    assert_eq!(theirs["type"], "project.ticket.change", "{theirs}");
    assert!(
        theirs.get("writeId").is_none(),
        "the victim's tab must read the attacker's change: {theirs}"
    );
    let echo = next_frame(&mut attacker_ws).await.expect("a ticket change");
    assert_eq!(
        echo["writeId"], "victim-mark",
        "the attacker's own echo: {echo}"
    );
    let frame = next_frame(&mut elsewhere_ws)
        .await
        .expect("a ticket change");
    assert!(frame.get("writeId").is_none(), "{frame}");

    // The same for a change announced as resync_required.
    let (status, body) = marked(
        &live,
        &attacker,
        ("POST", &format!("/v1/projects/{}/sprints", s.project)),
        Some("bwr-3"),
        "victim-mark",
        json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(
        until_resync(&mut victim_ws).await,
        json!({"v":1,"type":"project.resync_required","projectId":s.project}),
    );
    assert_eq!(
        until_resync(&mut attacker_ws).await["writeId"],
        "victim-mark"
    );
    live.stop();
}
