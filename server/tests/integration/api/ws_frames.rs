//! What each live socket puts on the wire, frame by frame and whole: a client reads these fields by name, so a field
//! renamed, added or left out is a change of the protocol, however the server builds the frame. Notices are published
//! straight onto the router's broadcast, so nothing here depends on a consumer or on how long one takes.

use super::board_realtime::{Live, NO_HEARTBEAT_SEC, Ws, connect, is_heartbeat};
use super::{World, call, channel, invite_member, make_ticket, new_project, send};
use axum::http::StatusCode;
use futures_util::{SinkExt, StreamExt};
use penfii_core::ChangeNotice;
use penfii_core::platform::WriteId;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use tokio::time::{Duration, timeout};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

/// The next frame that is not a heartbeat. A socket's first heartbeat comes at a random point of its period, so it can
/// be between any two other frames; `the_heartbeats` looks at them.
async fn frame(ws: &mut Ws) -> Value {
    loop {
        let frame = any_frame(ws).await;
        if !is_heartbeat(&frame) {
            return frame;
        }
    }
}

/// The next text frame, heartbeats included. The limit only ends a test that would hang.
async fn any_frame(ws: &mut Ws) -> Value {
    loop {
        match timeout(Duration::from_secs(30), ws.next())
            .await
            .expect("a frame")
            .expect("an open socket")
            .unwrap()
        {
            WsMessage::Text(text) => return serde_json::from_str(&text).unwrap(),
            WsMessage::Ping(payload) => ws.send(WsMessage::Pong(payload)).await.unwrap(),
            other => assert!(!other.is_close(), "closed instead of a frame"),
        }
    }
}

async fn hello(ws: &mut Ws, after: i64) {
    ws.send(WsMessage::Text(
        json!({"v": 1, "type": "hello", "afterChangeSeq": after})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
}

fn tell(live: &Live, notice: ChangeNotice) {
    live.changes.send(notice).unwrap();
}

async fn access_version(world: &World) -> Value {
    let (status, me, _) = call(
        &world.app,
        "GET",
        "/v1/me",
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{me}");
    me["accessVersion"].clone()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_conversation_socket(pool: PgPool) {
    let world = &World::new(pool).await;
    let conversation_id = channel(world, world.workspace_id, "frames", "PRIVATE").await;
    let (status, message) = send(
        world,
        &world.owner_cookie,
        conversation_id,
        "one",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{message}");
    let live = Live::start(world, 64).await;
    let mut ws = connect(
        &live,
        &world.owner_cookie,
        &format!("/v1/ws?conversationId={conversation_id}"),
    )
    .await;
    hello(&mut ws, 0).await;

    // From the stored log.
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "conversation.change", "conversationId": conversation_id, "changeSeq": 1,
               "messageId": message["id"], "messageVersion": 1, "changeKind": "message.created"})
    );
    // From a live notice, which is passed on as it is.
    let message_id = Uuid::new_v4();
    let change = |change_seq| ChangeNotice::Conversation {
        conversation_id,
        workspace_id: world.workspace_id,
        change_seq,
        message_id,
        message_version: 7,
        change_kind: "message.edited".to_owned(),
    };
    tell(&live, change(2));
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "conversation.change", "conversationId": conversation_id, "changeSeq": 2,
               "messageId": message_id, "messageVersion": 7, "changeKind": "message.edited"})
    );
    // A number the log cannot account for.
    tell(&live, change(9));
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "resync_required"})
    );
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_project_socket(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let (project, _) = new_project(world, world.workspace_id, "frames").await;
    let (status, ticket) =
        make_ticket(world, &project, "frames-one", json!({"title": "One"})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let project_id = Uuid::parse_str(&project).unwrap();
    let ticket_id = Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
    let live = Live::start(world, 64).await;
    let path = format!("/v1/ws/projects/{project}");

    let mut ws = connect(&live, &world.owner_cookie, &path).await;
    hello(&mut ws, 0).await;
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "project.ready", "projectId": project_id, "headSeq": 1, "heartbeatSec": NO_HEARTBEAT_SEC})
    );

    let session = world.owner_cookie.split_once('=').unwrap().1;
    let mark = WriteId::new("write-1", session);
    for (change_seq, write_id, shown) in [
        (100, None, None),
        (101, Some(mark.clone()), Some("write-1")),
    ] {
        tell(
            &live,
            ChangeNotice::Ticket {
                project_id,
                change_seq,
                ticket_id,
                ticket_revision_no: 7,
                change_kind: "ticket.updated".to_owned(),
                write_id,
                shown_in: Default::default(),
            },
        );
        let mut expected = json!({"v": 1, "type": "project.ticket.change", "projectId": project_id,
            "ticketId": ticket_id, "ticketRevisionNo": 7, "changeKind": "ticket.updated", "changeSeq": change_seq});
        if let Some(shown) = shown {
            expected["writeId"] = json!(shown);
        }
        assert_eq!(frame(&mut ws).await, expected);
    }

    tell(
        &live,
        ChangeNotice::Project {
            project_id,
            change_seq: None,
            write_id: None,
        },
    );
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "project.resync_required", "projectId": project_id})
    );
    tell(
        &live,
        ChangeNotice::Project {
            project_id,
            change_seq: Some(102),
            write_id: Some(mark),
        },
    );
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "project.resync_required", "projectId": project_id,
               "changeSeq": 102, "writeId": "write-1"})
    );

    // Caught up from the feed: the same frame, from what is stored.
    let (status, second) =
        make_ticket(world, &project, "frames-two", json!({"title": "Two"})).await;
    assert_eq!(status, StatusCode::CREATED, "{second}");
    let stored = sqlx::query(
        "SELECT change_seq,ticket_id,ticket_revision_no,change_kind FROM penfii.project_ticket_changes \
         WHERE project_id=$1 AND change_seq>1 ORDER BY change_seq",
    )
    .bind(project_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let mut behind = connect(&live, &world.owner_cookie, &path).await;
    hello(&mut behind, 1).await;
    assert_eq!(
        frame(&mut behind).await,
        json!({"v": 1, "type": "project.ticket.change", "projectId": project_id,
               "ticketId": stored.get::<Uuid, _>("ticket_id"),
               "ticketRevisionNo": stored.get::<i64, _>("ticket_revision_no"),
               "changeKind": stored.get::<String, _>("change_kind"),
               "changeSeq": stored.get::<i64, _>("change_seq")})
    );
    assert_eq!(frame(&mut behind).await["type"], "project.ready");
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_user_socket(pool: PgPool) {
    let world = &World::new(pool).await;
    let (owner, workspace_id) = (world.owner_id, world.workspace_id);
    let conversation_id = channel(world, workspace_id, "frames", "PRIVATE").await;
    let (status, page, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{workspace_id}/docs"),
        Some(&world.owner_cookie),
        Some("frames-doc"),
        Some(json!({"title": "Frames", "visibility": "WORKSPACE", "contentMd": ""})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{page}");
    let page_id = Uuid::parse_str(page["id"].as_str().unwrap()).unwrap();
    let version = access_version(world).await;
    let live = Live::start(world, 512).await;
    let mut ws = connect(&live, &world.owner_cookie, "/v1/ws/user").await;
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "user.ready", "heartbeatSec": NO_HEARTBEAT_SEC, "accessVersion": version})
    );

    tell(&live, ChangeNotice::Inbox { user_id: owner });
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "inbox.changed"})
    );
    tell(&live, ChangeNotice::Space { user_id: owner });
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "space.changed"})
    );

    let changed = |conversation_id| ChangeNotice::Conversation {
        conversation_id,
        workspace_id,
        change_seq: 1,
        message_id: Uuid::new_v4(),
        message_version: 1,
        change_kind: "message.created".to_owned(),
    };
    tell(&live, changed(conversation_id));
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "unread.changed", "workspaceId": workspace_id,
               "conversationIds": [conversation_id]})
    );
    // More conversations than one window keeps: nothing is named.
    for _ in 0..300 {
        tell(&live, changed(Uuid::new_v4()));
    }
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "unread.changed"})
    );

    tell(
        &live,
        ChangeNotice::Work {
            workspace_id,
            user_ids: vec![owner].into(),
        },
    );
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "work.changed", "workspaceId": workspace_id})
    );
    tell(
        &live,
        ChangeNotice::DocTree {
            workspace_id,
            page_ids: vec![page_id].into(),
        },
    );
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "docs.changed", "workspaceId": workspace_id})
    );
    live.stop();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_doc_socket(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (reader_id, reader) = invite_member(world, workspace_id, "MEMBER").await;
    let (status, page, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{workspace_id}/docs"),
        Some(&world.owner_cookie),
        Some("frames-doc"),
        Some(
            json!({"title": "Frames", "visibility": "RESTRICTED", "contentMd": "",
                    "participants": [{"userId": reader_id, "role": "VIEWER"}]}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{page}");
    let id = page["id"].as_str().unwrap();
    let page_id = Uuid::parse_str(id).unwrap();
    let live = Live::start(world, 64).await;
    let mut ws = connect(&live, &reader, &format!("/v1/ws/docs/{id}")).await;
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "doc.ready", "docId": page_id, "heartbeatSec": NO_HEARTBEAT_SEC})
    );
    tell(&live, ChangeNotice::Doc { page_id });
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "doc.changed", "docId": page_id})
    );
    // The reader is taken off the page.
    let (status, left, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/docs/{id}/participants"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{left}");
    tell(&live, ChangeNotice::Doc { page_id });
    assert_eq!(
        frame(&mut ws).await,
        json!({"v": 1, "type": "doc.gone", "docId": page_id})
    );
    live.stop();
}

/// The heartbeat of a socket that only says it is alive, and the one of the user socket, which carries the access
/// version as well.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_heartbeats(pool: PgPool) {
    let product = penfii_http_api::RouterConfig::new(pool.clone(), crate::common::limits(), false);
    assert_eq!(product.ws_session_recheck, Duration::from_secs(15));
    let world = &World::new(pool).await;
    let conversation_id = channel(world, world.workspace_id, "frames", "PRIVATE").await;
    let version = access_version(world).await;
    let live = Live::beating(world, Duration::from_secs(1)).await;
    let mut ws = connect(
        &live,
        &world.owner_cookie,
        &format!("/v1/ws?conversationId={conversation_id}"),
    )
    .await;
    hello(&mut ws, 0).await;
    assert_eq!(
        any_frame(&mut ws).await,
        json!({"v": 1, "type": "heartbeat", "heartbeatSec": 1})
    );
    let mut user = connect(&live, &world.owner_cookie, "/v1/ws/user").await;
    assert_eq!(any_frame(&mut user).await["type"], "user.ready");
    assert_eq!(
        any_frame(&mut user).await,
        json!({"v": 1, "type": "user.heartbeat", "heartbeatSec": 1, "accessVersion": version})
    );
    live.stop();
}
