//! The co-editing socket of a Doc page: `GET /v1/docs/{id}/collab`.
//!
//! Authentication is the session cookie, as for the other sockets. Unlike a plain request, the
//! upgrade carries no `X-Penfii-Client` header and a page on another site of the same registrable
//! domain (or on another port) is "same-site" for `SameSite=Lax`, so this socket, which can change
//! a Doc, also checks the `Origin` the browser reports (see [`crate::origin`]). The page must be readable and
//! editable by that person according to `penfii_core::visibility`, the same function the REST
//! routes use; "no access" is a 404 before the upgrade, so nothing about a restricted page is
//! learned from the answer. The socket itself only moves bytes: rooms, rights and persistence are in
//! `penfii_core::docs::collab`.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use penfii_core::CoreError;
use penfii_core::docs::collab::{CollabHub, JoinError, Outbound, UserInfo, close};
use penfii_core::identity;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, SocketUser};
use crate::origin::AllowedOrigin;

use axum::Router;
use axum::routing::get;

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/v1/docs/{id}/collab", get(doc_collab))
}

pub(crate) async fn doc_collab(
    State(state): State<AppState>,
    Path(page): Path<Uuid>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    _: AllowedOrigin,
    SocketUser(user): SocketUser,
) -> Result<Response, ApiError> {
    if !CollabHub::may_open(&state.pool, user.id, page).await? {
        return Err(CoreError::NotFound.into());
    }
    let Some(hub) = state.collab.clone().filter(|hub| hub.holds_lock()) else {
        return Err(ApiError::coded_with(
            StatusCode::SERVICE_UNAVAILABLE,
            "collab_unavailable",
            "co-editing is not available on this server right now",
            serde_json::json!({}),
        ));
    };
    let token = extract::session_token(&headers).unwrap_or_default();
    let info = UserInfo {
        id: user.id,
        name: user.display_name.clone(),
    };
    let pool = state.pool.clone();
    // The room refuses an update over the limit (plus a little for the sync framing) by closing the
    // socket with "too large"; the transport stops reading a larger message sooner, before it is held whole.
    let transport_max = usize::try_from(hub.config().collab_max_update_bytes)
        .unwrap_or(usize::MAX)
        .saturating_add(4096);
    Ok(upgrade
        .max_message_size(transport_max)
        .max_frame_size(transport_max)
        .on_upgrade(move |socket| pump(socket, hub, pool, info, page, token))
        .into_response())
}

async fn send_close(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

async fn pump(
    mut socket: WebSocket,
    hub: Arc<CollabHub>,
    pool: sqlx::PgPool,
    user: UserInfo,
    page: Uuid,
    token: String,
) {
    let mut conn = match hub.join(page, user).await {
        Ok(conn) => conn,
        Err(error) => {
            let (code, reason) = match error {
                JoinError::NoAccess => (close::GONE, "not found"),
                JoinError::TooManyConnections => (close::TOO_MANY, "too many connections"),
                JoinError::TooManyRooms | JoinError::Busy | JoinError::Unavailable => {
                    (close::TRY_LATER, "try again later")
                }
            };
            send_close(&mut socket, code, reason).await;
            return;
        }
    };
    let (mut sink, mut stream) = socket.split();
    let ttl = Duration::from_secs(hub.config().collab_auth_ttl_seconds.max(1));
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    ping.tick().await;
    let mut session_check = tokio::time::interval(ttl.max(Duration::from_secs(5)));
    session_check.tick().await;
    let mut last_heard = tokio::time::Instant::now();
    // Opening the socket, its pings, the initial sync and cursor (awareness) messages are the editor's own traffic. Only a
    // change to the document is the person working: it counts as activity, at most once a minute like any request.
    let mut last_activity: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Binary(data))) => {
                    last_heard = tokio::time::Instant::now();
                    if is_document_update(&data)
                        && last_activity.is_none_or(|at| at.elapsed() >= Duration::from_secs(60))
                    {
                        last_activity = Some(last_heard);
                        // A session that has just ended is refused here; the session check closes the socket.
                        let _ = identity::authenticate(&pool, &token).await;
                    }
                    if conn.frame(data).is_err() {
                        // The room is behind: the client reconnects and sends again what it lacks.
                        let _ = within(SEND_TIMEOUT, sink.send(close_frame(close::TRY_LATER, "too busy, try again later"))).await;
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => last_heard = tokio::time::Instant::now(),
            },
            outgoing = conn.recv() => match outgoing {
                Some(Outbound::Binary(data)) => {
                    if !within(SEND_TIMEOUT, sink.send(Message::Binary(data))).await { break; }
                }
                Some(Outbound::Text(text)) => {
                    if !within(SEND_TIMEOUT, sink.send(Message::Text(text.into()))).await { break; }
                }
                Some(Outbound::Close(code, reason)) => {
                    let _ = within(SEND_TIMEOUT, sink.send(close_frame(code, reason))).await;
                    break;
                }
                None => break,
            },
            _ = ping.tick() => {
                if last_heard.elapsed() > Duration::from_secs(60) { break; }
                if !within(SEND_TIMEOUT, sink.send(Message::Ping(Vec::new().into()))).await { break; }
            }
            _ = session_check.tick() => {
                if identity::session_is_live(&pool, &token).await.is_err() {
                    let _ = within(SEND_TIMEOUT, sink.send(close_frame(close::SESSION, "session ended"))).await;
                    break;
                }
            }
        }
    }
    // Dropping `conn` leaves the room.
}

/// The longest one frame may take to go out. A socket that takes nothing for this long is treated
/// as gone (like one that is silent for 60 s): the connection ends and leaves its room, instead of
/// keeping its queue and its place in the per-person connection cap.
const SEND_TIMEOUT: Duration = Duration::from_secs(60);

/// Whether `send` finished in time and without an error.
async fn within<E>(limit: Duration, send: impl Future<Output = Result<(), E>>) -> bool {
    matches!(tokio::time::timeout(limit, send).await, Ok(Ok(())))
}

fn close_frame(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// Whether a frame from the browser is a y-protocols sync `Update` (message type 0, sync type 2): a change the person
/// made to the document. Sync step 1 and 2 (the exchange when a socket opens) and awareness are not.
fn is_document_update(frame: &[u8]) -> bool {
    matches!(frame, [0, 2, ..])
}
