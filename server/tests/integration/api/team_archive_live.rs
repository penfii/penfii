//! Archiving a Team turns its channels read-only, and restoring it makes them writable again. The people who have those
//! channels open, in the sidebar or the page, are told on their user socket to read their Space again (it carries the
//! Team's `archivedAt`), and nobody else is. The change is made through the API and the event consumers run as the
//! server runs them.

use super::board_realtime::{Live, Ws, open_user};
use super::inbox::member;
use super::{World, call, new_project, workspace};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

/// The next frame of the user socket within `limit`, `None` when nothing came.
async fn frame_within(ws: &mut Ws, limit: Duration) -> Option<Value> {
    timeout(limit, async {
        loop {
            match ws.next().await {
                Some(Ok(WsMessage::Text(text))) => {
                    let frame = serde_json::from_str(&text).unwrap();
                    if !super::board_realtime::is_heartbeat(&frame) {
                        return Some(frame);
                    }
                }
                Some(Ok(WsMessage::Ping(_) | WsMessage::Pong(_))) => {}
                _ => return None,
            }
        }
    })
    .await
    .ok()
    .flatten()
}

async fn archive_or_restore(world: &World, live: &Live, ws: Uuid, team: &str, what: &str) {
    let (status, value, _) = call(
        &live.app,
        "POST",
        &format!("/v1/workspaces/{ws}/teams/{team}/{what}"),
        Some(&world.owner_cookie),
        None,
        Some(json!({})),
    )
    .await;
    assert!(status.is_success(), "{what}: {status} {value}");
    let mut registry = penfii_core::consumers::registry(None, Some(live.changes.clone()));
    registry.workspace = Some(ws);
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn archiving_and_restoring_a_team_tells_the_people_of_its_channels(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 256).await;
    let ws = workspace(world, &format!("team-live-{}", Uuid::new_v4())).await;
    let (member_id, in_team) = member(world, ws, "inteam").await;
    let (_, outsider) = member(world, ws, "outsider").await;
    let (status, team, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "Live", "members": [
            {"userId": world.owner_id, "role": "MANAGER"}, {"userId": member_id, "role": "MEMBER"}]})),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{team}");
    let team = team["id"].as_str().unwrap().to_owned();
    let (project, _) = new_project(world, ws, "Team project").await;
    for (path, body) in [
        (format!("/v1/projects/{project}/teams/{team}"), json!({})),
        (
            format!("/v1/projects/{project}/teams/{team}/participation"),
            json!({"role": "EDITOR"}),
        ),
    ] {
        let (status, value, _) = call(
            &world.app,
            "PUT",
            &path,
            Some(&world.owner_cookie),
            None,
            Some(body),
        )
        .await;
        assert!(status.is_success(), "{path}: {status} {value}");
    }
    let (status, channel, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&world.owner_cookie),
        None,
        Some(
            json!({"name": "team-room", "visibility": "PUBLIC", "teamId": team, "projectId": project}),
        ),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::CREATED, "{channel}");

    let mut person = open_user(&live, &in_team).await;
    let mut stranger = open_user(&live, &outsider).await;
    for what in ["archive", "restore"] {
        archive_or_restore(world, &live, ws, &team, what).await;
        let frame = frame_within(&mut person, Duration::from_secs(5)).await;
        assert_eq!(
            frame.as_ref().map(|f| f["type"].clone()),
            Some(json!("space.changed")),
            "{what}: the person of the Team's channel is told: {frame:?}"
        );
        assert_eq!(
            frame_within(&mut stranger, Duration::from_millis(700)).await,
            None,
            "{what}: a member who is not in the Team or its channels is not"
        );
    }
    live.stop();
}
