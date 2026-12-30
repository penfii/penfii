//! Conversation socket: the cursor is exclusive, and a live notice cannot skip an earlier committed change.

use super::{World, call, channel, send, workspace};
use futures_util::{SinkExt, StreamExt};
use penfii_core::ChangeNotice;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use uuid::Uuid;

struct Socket {
    addr: std::net::SocketAddr,
    changes: tokio::sync::broadcast::Sender<ChangeNotice>,
    server: tokio::task::JoinHandle<()>,
}

impl Socket {
    async fn start(world: &World) -> Socket {
        let (changes, _keep) = tokio::sync::broadcast::channel(64);
        let app = penfii_http_api::router_from(penfii_http_api::RouterConfig {
            changes: Some(changes.clone()),
            ..penfii_http_api::RouterConfig::new(world.pool.clone(), crate::common::limits(), false)
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Socket {
            addr,
            changes,
            server,
        }
    }

    fn stop(self) {
        self.server.abort();
    }
}

async fn open(
    socket: &Socket,
    cookie: &str,
    conversation_id: Uuid,
    after: i64,
) -> WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let mut request = format!(
        "ws://{}/v1/ws?conversationId={conversation_id}",
        socket.addr
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    ws.send(WsMessage::Text(
        json!({"v": 1, "type": "hello", "afterChangeSeq": after})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    ws
}

async fn next_frame(
    ws: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    ms: u64,
) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return None;
        }
        let item = timeout(left, ws.next()).await.ok()??;
        match item.unwrap() {
            WsMessage::Text(text) => {
                let frame = serde_json::from_str(&text).unwrap();
                if !super::board_realtime::is_heartbeat(&frame) {
                    return Some(frame);
                }
            }
            WsMessage::Ping(payload) => ws.send(WsMessage::Pong(payload)).await.unwrap(),
            WsMessage::Pong(_) => return Some(json!({"type": "pong"})),
            WsMessage::Close(_) => return None,
            _ => {}
        }
    }
}

async fn change_seqs(
    ws: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    idle_ms: u64,
) -> Vec<i64> {
    let mut seqs = Vec::new();
    loop {
        match timeout(Duration::from_millis(idle_ms), next_frame(ws, idle_ms)).await {
            Ok(Some(frame)) if frame["type"] == "conversation.change" => {
                seqs.push(frame["changeSeq"].as_i64().unwrap());
            }
            Ok(Some(frame)) if frame["type"] == "pong" => continue,
            _ => break,
        }
    }
    seqs
}

/// Only a guard against a test that hangs: the waits below end on an answer, not on time.
const HANG_GUARD_MS: u64 = 30_000;

/// The change frames the server sends before it answers a ping sent now. The server answers pings
/// only from its main loop, after the hello's replay and between whole events, so this is everything
/// it had sent or was sending when the ping was read.
async fn until_pong(
    ws: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Vec<i64> {
    ws.send(WsMessage::Ping(vec![7].into())).await.unwrap();
    let mut seqs = Vec::new();
    loop {
        let frame = next_frame(ws, HANG_GUARD_MS)
            .await
            .expect("the ping is answered");
        match frame["type"].as_str() {
            Some("conversation.change") => seqs.push(frame["changeSeq"].as_i64().unwrap()),
            Some("pong") => return seqs,
            other => panic!("unexpected frame {other:?}"),
        }
    }
}

/// The next `n` change frames, however long the server takes.
async fn changes(
    ws: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    n: usize,
) -> Vec<i64> {
    let mut seqs = Vec::new();
    while seqs.len() < n {
        let frame = next_frame(ws, HANG_GUARD_MS)
            .await
            .expect("the change is sent");
        if frame["type"] == "conversation.change" {
            seqs.push(frame["changeSeq"].as_i64().unwrap());
        }
    }
    seqs
}

async fn conversation(world: &World) -> (Uuid, i64) {
    let workspace_id = workspace(world, &format!("rt-{}", Uuid::new_v4())).await;
    let conversation_id = channel(world, workspace_id, "general", "PUBLIC").await;
    let (status, _) = send(
        world,
        &world.owner_cookie,
        conversation_id,
        "one",
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED);
    let (status, body, _) = call(
        &world.app,
        "GET",
        &format!("/v1/conversations/{conversation_id}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK, "{body}");
    (conversation_id, body["lastChangeSeq"].as_i64().unwrap())
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_snapshot_cursor_replays_nothing_and_a_later_cursor_replays_only_the_gap(pool: PgPool) {
    let world = World::new(pool).await;
    let (conversation_id, head) = conversation(&world).await;
    assert!(head >= 1);
    let socket = Socket::start(&world).await;

    let mut at_head = open(&socket, &world.owner_cookie, conversation_id, head).await;
    assert!(
        until_pong(&mut at_head).await.is_empty(),
        "hello at lastChangeSeq does not replay history"
    );

    let mut behind = open(&socket, &world.owner_cookie, conversation_id, head - 1).await;
    assert_eq!(
        until_pong(&mut behind).await,
        vec![head],
        "reconnect continues from the cursor and does not repeat earlier changes"
    );

    socket.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_live_notice_published_early_still_delivers_the_earlier_change(pool: PgPool) {
    let world = World::new(pool).await;
    let (conversation_id, head) = conversation(&world).await;
    let socket = Socket::start(&world).await;
    let mut ws = open(&socket, &world.owner_cookie, conversation_id, head).await;
    // The hello is handled (nothing to replay) and the socket listens for live notices.
    assert!(until_pong(&mut ws).await.is_empty());

    let (status, second) = send(
        &world,
        &world.owner_cookie,
        conversation_id,
        "two",
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{second}");
    let (status, third) = send(
        &world,
        &world.owner_cookie,
        conversation_id,
        "three",
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{third}");
    let (status, listed, _) = call(
        &world.app,
        "GET",
        &format!("/v1/conversations/{conversation_id}/changes?afterSeq={head}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK, "{listed}");
    let rows = listed.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let earlier = rows[0]["changeSeq"].as_i64().unwrap();
    let later = rows[1]["changeSeq"].as_i64().unwrap();
    assert!(earlier < later);

    socket
        .changes
        .send(ChangeNotice::Conversation {
            conversation_id,
            workspace_id: world.workspace_id,
            change_seq: later,
            message_id: rows[1]["messageId"].as_str().unwrap().parse().unwrap(),
            message_version: 1,
            change_kind: "message.created".to_string(),
        })
        .unwrap();
    assert_eq!(
        changes(&mut ws, 2).await,
        vec![earlier, later],
        "the earlier committed change is delivered before the one that was published first"
    );
    // That notice is handled whole: nothing more comes from it.
    assert!(until_pong(&mut ws).await.is_empty());

    socket
        .changes
        .send(ChangeNotice::Conversation {
            conversation_id,
            workspace_id: world.workspace_id,
            change_seq: earlier,
            message_id: rows[0]["messageId"].as_str().unwrap().parse().unwrap(),
            message_version: 1,
            change_kind: "message.created".to_string(),
        })
        .unwrap();
    assert!(
        change_seqs(&mut ws, 250).await.is_empty(),
        "the caught-up change is not sent a second time"
    );
    socket.stop();
}

/// How the server ended a socket: its close code, 1006 for a connection dropped without a close frame.
async fn close_code(
    ws: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> u16 {
    loop {
        match timeout(Duration::from_millis(HANG_GUARD_MS), ws.next())
            .await
            .expect("the socket ends")
        {
            None | Some(Err(_)) => return 1006,
            Some(Ok(WsMessage::Close(frame))) => {
                return frame.map(|f| u16::from(f.code)).unwrap_or(1005);
            }
            Some(Ok(_)) => continue,
        }
    }
}

/// A conversation the person lost (removed from a private channel) is a normal end, said in the socket: close code 4404.
/// The browser then shows no refused handshake and no failed request, and does not try again (multi-user.spec.ts:647).
/// A notice about someone's access that leaves them able to read keeps their socket open.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_conversation_the_person_lost_ends_with_close_code_4404(pool: PgPool) {
    let world = World::new(pool).await;
    let workspace_id = workspace(&world, &format!("rt-{}", Uuid::new_v4())).await;
    let conversation_id = channel(&world, workspace_id, "secret", "PRIVATE").await;
    let (member, cookie) = super::invite_member(&world, workspace_id, "MEMBER").await;
    sqlx::query(
        "INSERT INTO penfii.channel_members (channel_id, user_id, role) VALUES ($1, $2, 'MEMBER')",
    )
    .bind(conversation_id)
    .bind(member)
    .execute(&world.pool)
    .await
    .unwrap();
    let socket = Socket::start(&world).await;
    let mut ws = open(&socket, &cookie, conversation_id, 0).await;
    until_pong(&mut ws).await;

    // Still a member: a notice about this person's access does not end the socket.
    socket
        .changes
        .send(ChangeNotice::Access { user_id: member })
        .unwrap();
    until_pong(&mut ws).await;

    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
        .bind(conversation_id)
        .bind(member)
        .execute(&world.pool)
        .await
        .unwrap();
    socket
        .changes
        .send(ChangeNotice::Access { user_id: member })
        .unwrap();
    assert_eq!(close_code(&mut ws).await, 4404);

    // Connecting again is not refused with an HTTP 404 the browser would show: the socket opens and ends with 4404.
    let mut again = open(&socket, &cookie, conversation_id, 0).await;
    assert_eq!(close_code(&mut again).await, 4404);
    socket.stop();
}

/// Positions the conversation's feed does not have (PFI-294), for the socket and the list alike: past the newest change or
/// below the floor means read again; 0 is a reader with nothing, which starts after the floor.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_position_the_conversation_does_not_have_means_read_again_and_zero_does_not(
    pool: PgPool,
) {
    use penfii_core::conversation::queries::list_changes;
    let world = World::new(pool).await;
    let (conversation_id, last) = conversation(&world).await;
    let socket = Socket::start(&world).await;
    let owner = (world.owner_cookie.as_str(), world.owner_id);
    let refused = async |after: i64| {
        let mut ws = open(&socket, owner.0, conversation_id, after).await;
        let frame = next_frame(&mut ws, HANG_GUARD_MS).await.expect("a frame");
        assert_eq!(frame["type"], "resync_required", "{after}: {frame}");
        let listed = list_changes(&world.pool, owner.1, conversation_id, Some(after), None).await;
        assert!(
            matches!(
                listed,
                Err(penfii_core::CoreError::Conflict {
                    code: "resync_required",
                    ..
                })
            ),
            "{after}: {listed:?}"
        );
    };
    refused(last + 1).await;

    // The numbers start again far above everything that was given out; the old rows stay.
    let floor = last + 1000;
    sqlx::query(
        "UPDATE penfii.conversations SET last_change_seq=$2, replay_floor_seq=$2 WHERE id=$1",
    )
    .bind(conversation_id)
    .bind(floor)
    .execute(&world.pool)
    .await
    .unwrap();
    for after in [1, last, floor - 1, floor + 1] {
        refused(after).await;
    }
    for after in [None, Some(0), Some(floor)] {
        let listed = list_changes(&world.pool, owner.1, conversation_id, after, None).await;
        assert!(listed.unwrap().is_empty(), "{after:?}");
    }
    let mut ws = open(&socket, owner.0, conversation_id, 0).await;
    assert!(until_pong(&mut ws).await.is_empty(), "it stays open");
    let (status, _) = send(&world, owner.0, conversation_id, "two", None, None).await;
    assert_eq!(status, axum::http::StatusCode::CREATED);
    let mut again = open(&socket, owner.0, conversation_id, 0).await;
    assert_eq!(until_pong(&mut again).await, vec![floor + 1]);
    let listed = list_changes(&world.pool, owner.1, conversation_id, Some(0), None).await;
    let listed: Vec<i64> = listed.unwrap().iter().map(|c| c.change_seq).collect();
    assert_eq!(listed, vec![floor + 1]);
    socket.stop();
}
