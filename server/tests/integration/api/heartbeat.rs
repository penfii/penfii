//! The heartbeat of the sockets: it says the connection is alive and, on the user socket, carries the access version, so
//! that a change no socket is told of (made by another process, or a Ticket trashed or moved) reaches an open screen.
//! The commands go through `world.app`, whose notices these sockets do not hear, as with `admin-cli`.

use super::board_realtime::{Live, Ws, connect};
use super::inbox::member;
use super::{World, call, new_project};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::{Duration, Instant, timeout_at};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

const QUICK: Duration = Duration::from_millis(100);

/// The next frame, heartbeats included. The limit only guards against a test that hangs.
async fn any_frame(ws: &mut Ws) -> Value {
    let by = Instant::now() + Duration::from_secs(30);
    loop {
        match timeout_at(by, ws.next())
            .await
            .expect("a frame")
            .expect("open")
        {
            Ok(WsMessage::Text(text)) => return serde_json::from_str(&text).unwrap(),
            Ok(WsMessage::Ping(payload)) => ws.send(WsMessage::Pong(payload)).await.unwrap(),
            Ok(WsMessage::Close(frame)) => panic!("closed: {frame:?}"),
            other => drop(other.unwrap()),
        }
    }
}

async fn user_beat(ws: &mut Ws) -> Value {
    let beat = any_frame(ws).await;
    assert_eq!(beat["type"], "user.heartbeat", "{beat}");
    assert_eq!(beat["heartbeatSec"], 1, "rounded up, at least one: {beat}");
    beat
}

/// Heartbeats sent before a change may still be on the way: reads on until the version is another one.
async fn moved_from(ws: &mut Ws, before: &Value, what: &str) -> Value {
    let by = Instant::now() + Duration::from_secs(30);
    loop {
        let now = user_beat(ws).await["accessVersion"].clone();
        assert!(now.is_string(), "{what}: {now}");
        if now != *before {
            return now;
        }
        assert!(Instant::now() < by, "{what}: the version did not move");
    }
}

async fn run(world: &World, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = Uuid::new_v4().to_string();
    let (status, value, _) = call(
        &world.app,
        method,
        path,
        Some(&world.owner_cookie),
        Some(&key),
        body,
    )
    .await;
    assert!(status.is_success(), "{method} {path}: {status} {value}");
    value
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_user_heartbeat_carries_a_version_that_moves_with_changes_no_socket_is_told_of(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws_id = world.workspace_id;
    let (project, _) = new_project(world, ws_id, "beat").await;
    let (other, _) = new_project(world, ws_id, "beat-other").await;
    let (person, _) = member(world, ws_id, "beat").await;
    let ticket = run(
        world,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        Some(json!({"title": "moves", "hierarchyKind": "TASK"})),
    )
    .await;
    let ticket = ticket["id"].as_str().unwrap().to_owned();
    let doc = run(
        world,
        "POST",
        &format!("/v1/workspaces/{ws_id}/docs"),
        Some(json!({"title": "goes", "visibility": "WORKSPACE", "contentMd": ""})),
    )
    .await;
    let doc = doc["id"].as_str().unwrap().to_owned();

    let live = Live::beating(world, QUICK).await;
    let mut socket = connect(&live, &world.owner_cookie, "/v1/ws/user").await;
    let ready = any_frame(&mut socket).await;
    assert_eq!(ready["type"], "user.ready", "{ready}");
    assert_eq!(ready["heartbeatSec"], 1, "{ready}");
    let mut seen = ready["accessVersion"].clone();
    for _ in 0..3 {
        assert_eq!(
            user_beat(&mut socket).await["accessVersion"],
            seen,
            "nothing changed"
        );
    }

    let grant = format!("/v1/projects/{project}/grants/{person}");
    run(world, "PUT", &grant, Some(json!({"role": "EDITOR"}))).await;
    seen = moved_from(&mut socket, &seen, "a role given").await;
    let trash = format!("/v1/tickets/{ticket}/commands/trash");
    run(world, "POST", &trash, Some(json!({}))).await;
    seen = moved_from(&mut socket, &seen, "a Ticket trashed").await;
    let restore = format!("/v1/tickets/{ticket}/commands/restore-from-trash");
    run(world, "POST", &restore, Some(json!({}))).await;
    seen = moved_from(&mut socket, &seen, "a Ticket restored").await;
    let revision = run(world, "GET", &format!("/v1/tickets/{ticket}"), None).await;
    run(
        world,
        "POST",
        &format!("/v1/tickets/{ticket}/commands/move-to-project"),
        Some(json!({"targetProjectId": other, "expectedRevision": revision["revisionNo"]})),
    )
    .await;
    seen = moved_from(&mut socket, &seen, "a Ticket moved").await;
    run(world, "DELETE", &format!("/v1/docs/{doc}"), None).await;
    seen = moved_from(&mut socket, &seen, "a Doc deleted").await;
    new_project(world, ws_id, "beat-new").await;
    seen = moved_from(&mut socket, &seen, "a Project made").await;
    assert_eq!(user_beat(&mut socket).await["accessVersion"], seen);
    live.stop();
}

/// The version is read from a table another transaction holds: the heartbeat goes out on time without it, and carries
/// it again once it can be read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_database_that_does_not_answer_holds_no_heartbeat_back(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::beating(world, QUICK).await;
    let mut socket = connect(&live, &world.owner_cookie, "/v1/ws/user").await;
    let ready = any_frame(&mut socket).await;
    let version = ready["accessVersion"].clone();

    let mut holder = world.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE penfii.workspace_access_versions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    // Those read before the lock was taken still have it.
    while user_beat(&mut socket).await.get("accessVersion").is_some() {}
    holder.rollback().await.unwrap();
    while user_beat(&mut socket).await.get("accessVersion").is_none() {}
    assert_eq!(user_beat(&mut socket).await["accessVersion"], version);
    live.stop();
}

/// Project, Doc and conversation sockets say they are alive with a frame that carries nothing else, and the ready
/// frames name the period.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_socket_beats(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws_id = world.workspace_id;
    let (project, _) = new_project(world, ws_id, "beats").await;
    let channel = run(
        world,
        "POST",
        &format!("/v1/workspaces/{ws_id}/channels"),
        Some(json!({"name": "beats", "visibility": "PUBLIC", "teamId": null, "projectId": null})),
    )
    .await;
    let channel = channel["id"].as_str().unwrap().to_owned();
    let doc = run(
        world,
        "POST",
        &format!("/v1/workspaces/{ws_id}/docs"),
        Some(json!({"title": "beats", "visibility": "WORKSPACE", "contentMd": ""})),
    )
    .await;
    let doc = doc["id"].as_str().unwrap().to_owned();
    let live = Live::beating(world, QUICK).await;
    let beat = json!({"v": 1, "type": "heartbeat", "heartbeatSec": 1});
    let hello = json!({"v": 1, "type": "hello", "afterChangeSeq": 0}).to_string();

    for (path, ready) in [
        (format!("/v1/ws/projects/{project}"), Some("project.ready")),
        (format!("/v1/ws/docs/{doc}"), Some("doc.ready")),
        (format!("/v1/ws?conversationId={channel}"), None),
    ] {
        let mut socket = connect(&live, &world.owner_cookie, &path).await;
        if ready != Some("doc.ready") {
            socket
                .send(WsMessage::Text(hello.clone().into()))
                .await
                .unwrap();
        }
        if let Some(kind) = ready {
            let first = any_frame(&mut socket).await;
            assert_eq!(first["type"], kind, "{first}");
            assert_eq!(first["heartbeatSec"], 1, "{first}");
        }
        assert_eq!(any_frame(&mut socket).await, beat, "{path}");
    }
    live.stop();
}
