//! Live conversation changes. Read cursors are not published on this stream.

use std::collections::BTreeSet;
use std::future::Future as _;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use crate::extract::Path;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{Sink, SinkExt, StreamExt};
use penfii_contracts::ServerFrame;
use penfii_core::platform::{ChangeNotice, WriteId};
use penfii_core::{CoreError, conversation, identity, work};
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Q, SocketActor};
use crate::origin::AllowedOrigin;

use axum::Router;
use axum::routing::get;

// How often an open socket asks again whether the session it was opened with is still alive
// (`AppState::ws_session_recheck`, 15 seconds). A web session that was revoked (a device signed out, a
// password changed or reset, the account disabled) or has expired ends its sockets within this time;
// before this check a socket stayed open for as long as it was connected.
//
// Each check also sends a heartbeat: a browser cannot see a connection that died without closing, so it takes one that
// stays silent for twice the period as dead. The user socket's heartbeat carries the access version as well, for the
// changes that end no socket (another process, a Ticket moved or trashed).

/// The most time the database work of one check takes together. A heartbeat held back by a busy database would have
/// every browser reconnect at once and add to the load.
const CHECK_LIMIT: Duration = Duration::from_secs(5);

/// How long one write to a socket may take: a frame, a pong or a close. A client that stops reading fills the buffers
/// and the write then never ends, so the task would not look at its session again and the connection would outlive a
/// session that is over. 30 seconds is two heartbeats, and far more than the largest frame (an unread notice naming
/// [`UNREAD_WINDOW_CAPACITY`] conversations, about 10 KB) needs on a slow line. A slow reader can still be cut: once
/// the buffers hold megabytes (about 2.9 MB where this was measured), the kernel lets a writer go on only after about a
/// third is free, and one small frame may wait longer than this. Nothing is lost: the client comes back and reads what
/// it missed.
const SEND_LIMIT: Duration = Duration::from_secs(30);

/// The write side of a socket under [`SEND_LIMIT`]. After a write ran out of time every further one fails at once: the
/// task ends, the connection is dropped, and the client comes back and reads what it missed, as after any lost one.
struct Limited<S> {
    inner: S,
    /// Set while a write is waiting.
    by: Option<Pin<Box<tokio::time::Sleep>>>,
    given_up: bool,
}

/// Every socket is split here, so that no write is without its limit.
fn split(
    socket: WebSocket,
) -> (
    Limited<SplitSink<WebSocket, Message>>,
    SplitStream<WebSocket>,
) {
    let (sink, stream) = socket.split();
    (Limited::new(sink), stream)
}

impl<S: Sink<Message, Error = axum::Error> + Unpin> Limited<S> {
    fn new(inner: S) -> Self {
        Self {
            inner,
            by: None,
            given_up: false,
        }
    }

    fn within(
        &mut self,
        cx: &mut Context<'_>,
        write: impl FnOnce(Pin<&mut S>, &mut Context<'_>) -> Poll<Result<(), axum::Error>>,
    ) -> Poll<Result<(), axum::Error>> {
        if !self.given_up {
            if let Poll::Ready(done) = write(Pin::new(&mut self.inner), cx) {
                return Poll::Ready(done);
            }
            let by = self
                .by
                .get_or_insert_with(|| Box::pin(tokio::time::sleep(SEND_LIMIT)));
            if by.as_mut().poll(cx).is_pending() {
                return Poll::Pending;
            }
            self.given_up = true;
        }
        Poll::Ready(Err(axum::Error::new("the client does not read")))
    }
}

impl<S: Sink<Message, Error = axum::Error> + Unpin> Sink<Message> for Limited<S> {
    type Error = axum::Error;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        self.within(cx, |sink, cx| sink.poll_ready(cx))
    }

    fn start_send(mut self: Pin<&mut Self>, message: Message) -> Result<(), axum::Error> {
        Pin::new(&mut self.inner).start_send(message)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        let done = self.within(cx, |sink, cx| sink.poll_flush(cx));
        // What was sent is gone: the next write has the whole time again.
        if done.is_ready() {
            self.by = None;
        }
        done
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        self.within(cx, |sink, cx| sink.poll_close(cx))
    }
}

/// The session a socket was opened with, asked about again on a timer. Only a session that is
/// really over ends the socket; a database that does not answer for a moment does not (the next
/// check asks again).
struct SessionWatch {
    pool: sqlx::PgPool,
    token: String,
    every: tokio::time::Interval,
    /// The period in whole seconds, rounded up: told to the client, which judges silence by it.
    heartbeat_sec: u64,
}

impl SessionWatch {
    async fn new(state: &AppState, headers: &HeaderMap) -> Self {
        let period = state.ws_session_recheck.max(Duration::from_millis(10));
        // The first check comes at a random point of the period: after a restart everyone connects within a second, and
        // would otherwise ask the database in the same instant for as long as they stay connected.
        let first = Uuid::new_v4().as_u128() % period.as_nanos();
        let first = Duration::from_nanos(u64::try_from(first).unwrap_or_default());
        let mut every = tokio::time::interval_at(tokio::time::Instant::now() + first, period);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self {
            pool: state.pool.clone(),
            token: extract::session_token(headers).unwrap_or_default(),
            every,
            heartbeat_sec: period.as_secs() + u64::from(period.subsec_nanos() > 0),
        }
    }

    /// Resolves when a check is due. Cancelling it loses nothing, so it can be a `select!` arm; the check
    /// itself is [`Self::check`], run in the arm's body so a busy socket cannot keep cancelling it.
    async fn due(&mut self) {
        self.every.tick().await;
    }

    /// Whether `event` says a session of this person ended and this socket's own session is the one: it closes at once.
    async fn ended_by(&self, event: &ChangeNotice, user_id: Uuid) -> bool {
        matches!(event, ChangeNotice::Session { user_id: target } if *target == user_id)
            && self.ended().await
    }

    /// The session check of one tick. `Err`: the session is over, and the socket has been told. Otherwise the time by
    /// which whatever else this tick reads must be done. A database that does not answer in time ends nothing, as for any
    /// database that does not answer: the check comes again next period, every request of an ended session is refused,
    /// and a sign-out in this process closes the socket at once.
    async fn check<S>(&self, sink: &mut S) -> Result<tokio::time::Instant, ()>
    where
        S: SinkExt<Message> + Unpin,
    {
        let by = tokio::time::Instant::now() + CHECK_LIMIT;
        if tokio::time::timeout_at(by, self.ended())
            .await
            .unwrap_or(false)
        {
            close_session(sink).await;
            return Err(());
        }
        Ok(by)
    }

    /// One tick: the session check and the heartbeat. `Err` ends the socket; otherwise as [`Self::check`].
    async fn beat<S>(&self, sink: &mut S) -> Result<tokio::time::Instant, ()>
    where
        S: SinkExt<Message> + Unpin,
    {
        let by = self.check(sink).await?;
        let heartbeat_sec = self.heartbeat_sec;
        send_frame(sink, &ServerFrame::Heartbeat { heartbeat_sec }).await?;
        Ok(by)
    }

    /// Whether the session is over.
    async fn ended(&self) -> bool {
        matches!(
            identity::session_is_live(&self.pool, &self.token).await,
            Err(CoreError::Unauthenticated)
        )
    }
}

/// WebSocket close code for "the session is over".
const CLOSE_SESSION: u16 = 4401;

/// Tells the browser why the socket ends: the session is over .
async fn close_session<S>(sink: &mut S)
where
    S: SinkExt<Message> + Unpin,
{
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code: CLOSE_SESSION,
            reason: "session ended".into(),
        })))
        .await;
}

/// Ends a socket because the person's access changed: a closing handshake, not a dropped connection (browsers report the
/// latter as an error). The page opens the socket again and reads what it may see now.
async fn close_access_changed<S>(sink: &mut S)
where
    S: SinkExt<Message> + Unpin,
{
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code: 1000,
            reason: "access changed".into(),
        })))
        .await;
}

/// WebSocket close code for "you may no longer open this" (the person lost the conversation). The same for a conversation
/// that does not exist, so it tells nothing a 404 would not. The browser treats it as a normal end and does not retry.
const CLOSE_GONE: u16 = 4404;

/// Ends the socket because the person may no longer open what it shows.
async fn close_gone<S>(sink: &mut S)
where
    S: SinkExt<Message> + Unpin,
{
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code: CLOSE_GONE,
            reason: "gone".into(),
        })))
        .await;
}

/// The most changes a reconnecting Project socket is caught up with; further behind than this it reads the Project again.
const PROJECT_REPLAY_LIMIT: i64 = 500;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/ws", get(ws))
        .route("/v1/ws/user", get(user_ws))
        .route("/v1/ws/projects/{id}", get(project_ws))
        .route("/v1/ws/docs/{id}", get(doc_ws))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WsQuery {
    conversation_id: Uuid,
}

#[derive(Deserialize)]
struct Hello {
    v: i32,
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "afterChangeSeq")]
    after_change_seq: i64,
}

/// Holds one open socket in the count until the handler ends, however it ends.
struct OpenSocket(std::sync::Arc<AtomicUsize>);

impl OpenSocket {
    /// `kind` is one of `penfii_core::metrics::SOCKETS`.
    fn count(state: &AppState, kind: &str) -> Self {
        state.metrics.sockets_opened.add(kind, 1);
        state.open_sockets.fetch_add(1, Ordering::Relaxed);
        Self(state.open_sockets.clone())
    }
}

impl Drop for OpenSocket {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// What a client may send on an event socket: a hello naming what it wants (a conversation id, a change
/// number) and pings. A few hundred bytes; the library default is 64 MiB per message.
const EVENT_SOCKET_MAX_MESSAGE: usize = 8 * 1024;

pub(crate) async fn ws(
    State(state): State<AppState>,
    Q(query): Q<WsQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    _: AllowedOrigin,
    SocketActor(user_id): SocketActor,
) -> Result<axum::response::Response, ApiError> {
    // A conversation this person may not open is answered inside the socket (4404), not with an HTTP 404: a browser shows
    // a refused handshake as an error and cannot read its status, so it would retry and ask again with a failed request.
    let gone =
        match conversation::queries::readable_head(&state.pool, user_id, query.conversation_id)
            .await
        {
            Ok(_) => false,
            Err(CoreError::NotFound | CoreError::Forbidden(_)) => true,
            Err(error) => return Err(error.into()),
        };
    let watch = SessionWatch::new(&state, &headers).await;
    let upgrade = upgrade
        .max_message_size(EVENT_SOCKET_MAX_MESSAGE)
        .max_frame_size(EVENT_SOCKET_MAX_MESSAGE);
    if gone {
        return Ok(upgrade
            .on_upgrade(|socket| async move {
                let (mut sink, _) = split(socket);
                close_gone(&mut sink).await;
            })
            .into_response());
    }
    Ok(upgrade
        .on_upgrade(move |socket| handle(socket, state, watch, user_id, query.conversation_id))
        .into_response())
}

pub(crate) async fn project_ws(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    _: AllowedOrigin,
    SocketActor(user_id): SocketActor,
) -> Result<axum::response::Response, ApiError> {
    work::project_readable(&state.pool, project_id, user_id).await?;
    let watch = SessionWatch::new(&state, &headers).await;
    Ok(upgrade
        .max_message_size(EVENT_SOCKET_MAX_MESSAGE)
        .max_frame_size(EVENT_SOCKET_MAX_MESSAGE)
        .on_upgrade(move |socket| handle_project(socket, state, watch, user_id, project_id))
        .into_response())
}

/// Which changes of the Project's feed this socket has dealt with: sent, left out because the person may not see them, or
/// held by the client when it came. Notices can come out of order and one can be missing, so it is everything up to
/// `through` and single ones past it; the heartbeat reads what is between.
struct Told {
    through: i64,
    past: BTreeSet<i64>,
}

impl Told {
    fn up_to(head: i64) -> Self {
        Self {
            through: head,
            past: BTreeSet::new(),
        }
    }

    fn has(&self, seq: i64) -> bool {
        seq <= self.through || self.past.contains(&seq)
    }

    fn add(&mut self, seq: i64) {
        self.past.insert(seq);
        while self.past.remove(&(self.through + 1)) {
            self.through += 1;
        }
    }

    /// This and everything up to `head`.
    fn and_up_to(self, head: i64) -> Self {
        let mut told = Self::up_to(head);
        for seq in self.past.into_iter().filter(|seq| *seq > head) {
            told.add(seq);
        }
        told
    }
}

/// What the feed holds that this socket was not told of.
enum Missed {
    Nothing,
    Changes {
        head: i64,
        changes: Vec<work::ProjectChange>,
    },
    /// The feed cannot say what happened after the socket's position.
    ReadAgain {
        head: i64,
    },
}

/// Looks for changes whose notice did not reach this socket: one small query when there are none.
async fn missed_changes(
    state: &AppState,
    project_id: Uuid,
    user_id: Uuid,
    told: &Told,
) -> Result<Missed, CoreError> {
    if work::project_feed_head(&state.pool, project_id).await? == told.through {
        return Ok(Missed::Nothing);
    }
    let feed =
        work::project_changes_since(&state.pool, project_id, told.through, PROJECT_REPLAY_LIMIT)
            .await?;
    let head = feed.head;
    if !feed.continues(told.through) {
        work::project_readable(&state.pool, project_id, user_id).await?;
        return Ok(Missed::ReadAgain { head });
    }
    let mut changes = feed.changes;
    changes.retain(|change| !told.has(change.change_seq));
    let changes = visible_changes(state, project_id, user_id, changes).await?;
    Ok(Missed::Changes { head, changes })
}

/// Those of `changes` the person may be told of. `NotFound` when they are no longer in the Project.
async fn visible_changes(
    state: &AppState,
    project_id: Uuid,
    user_id: Uuid,
    mut changes: Vec<work::ProjectChange>,
) -> Result<Vec<work::ProjectChange>, CoreError> {
    if changes.is_empty() {
        return Ok(changes);
    }
    let asked: Vec<(Uuid, &str)> = changes
        .iter()
        .map(|change| (change.ticket_id, change.change_kind.as_str()))
        .collect();
    let visible = work::ticket_changes_visible(&state.pool, project_id, &asked, user_id).await?;
    let mut visible = visible.into_iter();
    changes.retain(|_| visible.next() == Some(true));
    Ok(changes)
}

/// The frame of a change read from the feed: no write mark, which only the live notice carries.
fn stored_change(project_id: Uuid, change: work::ProjectChange) -> ServerFrame {
    ServerFrame::ProjectTicketChange {
        project_id,
        ticket_id: change.ticket_id,
        ticket_revision_no: change.ticket_revision_no,
        change_kind: change.change_kind,
        change_seq: change.change_seq,
        write_id: None,
    }
}

async fn handle_project(
    socket: WebSocket,
    state: AppState,
    mut watch: SessionWatch,
    user_id: Uuid,
    project_id: Uuid,
) {
    let _open = OpenSocket::count(&state, "project");
    let (mut sink, mut stream) = split(socket);
    let mut rx = state.changes.subscribe();
    let hello = match tokio::time::timeout(Duration::from_secs(30), next_text(&mut stream)).await {
        Ok(Some(text)) => text,
        _ => return,
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&hello) else {
        return;
    };
    if hello.v != 1 || hello.kind != "hello" {
        return;
    }
    match work::project_readable(&state.pool, project_id, user_id).await {
        Ok(()) => {}
        Err(CoreError::NotFound | CoreError::Forbidden(_)) => {
            close_gone(&mut sink).await;
            return;
        }
        Err(_) => return,
    }
    // The socket is already subscribed, so a change committed from here on reaches `rx`. The feed is read after that:
    // everything up to `head` comes from it (or is already in the client's view), everything after from `rx`.
    let Ok(feed) = work::project_changes_since(
        &state.pool,
        project_id,
        hello.after_change_seq.max(0),
        PROJECT_REPLAY_LIMIT,
    )
    .await
    else {
        return;
    };
    let after = hello.after_change_seq;
    let mut told = Told::up_to(feed.head);
    // `after` 0 is a client with nothing yet (it reads the Board when it gets `project.ready`). Otherwise it holds
    // everything up to `after`: it is caught up from the feed when the feed can say what happened, and told to read
    // the Project again when it cannot (a position the feed does not know, or too far behind).
    if after > 0 {
        if !feed.continues(after) {
            if send_frame(
                &mut sink,
                &ServerFrame::ProjectResyncRequired {
                    project_id,
                    change_seq: None,
                    write_id: None,
                },
            )
            .await
            .is_err()
            {
                return;
            }
        } else {
            // The same check as for a live change: Project role and the Ticket's channel.
            let Ok(changes) = visible_changes(&state, project_id, user_id, feed.changes).await
            else {
                return;
            };
            for change in changes {
                if send_frame(&mut sink, &stored_change(project_id, change))
                    .await
                    .is_err()
                {
                    return;
                }
            }
        }
    }
    let ready = ServerFrame::ProjectReady {
        project_id,
        head_seq: feed.head,
        heartbeat_sec: watch.heartbeat_sec,
    };
    let _ = send_frame(&mut sink, &ready).await;
    loop {
        tokio::select! {
            incoming=stream.next()=>match incoming {Some(Ok(Message::Ping(payload)))=>{if sink.send(Message::Pong(payload)).await.is_err(){return;}},Some(Ok(Message::Close(_)))|None=>return,Some(Err(_))=>return,_=>{}},
            _=watch.due()=>{
                let Ok(by) = watch.beat(&mut sink).await else { return; };
                // A database that does not answer in time is asked again at the next beat.
                let Ok(missed) = tokio::time::timeout_at(by, missed_changes(&state, project_id, user_id, &told)).await else { continue; };
                match missed {
                    Ok(Missed::Nothing) => {}
                    Ok(Missed::Changes { head, changes }) => {
                        for change in changes {
                            if send_frame(&mut sink, &stored_change(project_id, change)).await.is_err() { return; }
                        }
                        told = told.and_up_to(head);
                    }
                    Ok(Missed::ReadAgain { head }) => {
                        let frame = ServerFrame::ProjectResyncRequired { project_id, change_seq: Some(head), write_id: None };
                        if send_frame(&mut sink, &frame).await.is_err() { return; }
                        told = Told::up_to(head);
                    }
                    Err(CoreError::NotFound | CoreError::Forbidden(_)) => { close_gone(&mut sink).await; return; }
                    Err(_) => {}
                }
            },
            event=rx.recv()=>{
                let event = match event {
                    Ok(event) => event,
                    Err(RecvError::Lagged(_)) => {
                        state.metrics.sockets_lagged.add("project", 1);
                        let frame = ServerFrame::ProjectResyncRequired { project_id, change_seq: None, write_id: None };
                        let _ = send_frame(&mut sink, &frame).await;
                        return;
                    }
                    Err(RecvError::Closed) => return,
                };
                if watch.ended_by(&event, user_id).await { close_session(&mut sink).await; return; }
                if matches!(event, ChangeNotice::Access { user_id: target } if target == user_id) {
                    // This person's access changed (a role given or taken, here or in a Project whose Tickets this
                    // Board shows as Mirrors). Without the Project the socket ends; with it the Board is read again,
                    // and that read decides what it shows. The frame names only the Project already open.
                    match work::project_readable(&state.pool, project_id, user_id).await {
                        Ok(()) => {}
                        // "Gone" (not a bare close): the browser stops at once and the screens that show the Project
                        // read it again and find out, instead of three refused attempts first.
                        Err(CoreError::NotFound | CoreError::Forbidden(_)) => { close_gone(&mut sink).await; return; }
                        Err(_) => return,
                    }
                    let frame = ServerFrame::ProjectResyncRequired { project_id, change_seq: None, write_id: None };
                    if send_frame(&mut sink, &frame).await.is_err() { return; }
                    continue;
                }
                match event {
                    ChangeNotice::Ticket { project_id: event_project, change_seq, ticket_id, ticket_revision_no, change_kind, write_id, shown_in } => {
                        if event_project != project_id {
                            // A Ticket of another Project that this Board shows as a Mirror card: the card reads the
                            // source, so the Board is read again (only for a viewer who may see that card). Which
                            // Projects show it is read once for all sockets.
                            if shown_in.may_include(&state.pool, ticket_id, project_id).await
                                && work::mirror::shown_on_board(&state.pool, project_id, ticket_id, user_id).await.unwrap_or(false) {
                                let frame = ServerFrame::ProjectResyncRequired { project_id, change_seq: None, write_id: None };
                                if send_frame(&mut sink, &frame).await.is_err() { return; }
                            }
                            continue;
                        }
                        // Sent from the feed already (or the client held it when it came).
                        if told.has(change_seq) { continue; }
                        // One ticket, one small check (Project role and the ticket's channel): never the whole Board.
                        match work::ticket_change_visible(&state.pool, project_id, ticket_id, &change_kind, user_id).await {
                            Ok(true) => {}
                            Ok(false) => { told.add(change_seq); continue; }
                            Err(_) => return,
                        }
                        told.add(change_seq);
                        let frame = ServerFrame::ProjectTicketChange { project_id, ticket_id, ticket_revision_no, change_kind, change_seq, write_id: shown_to(write_id.as_ref(), &watch.token) };
                        if send_frame(&mut sink, &frame).await.is_err() { return; }
                    }
                    // Many tickets changed at once: the client reads the Board again.
                    ChangeNotice::Project { project_id: event_project, change_seq, write_id } => {
                        if event_project != project_id || change_seq.is_some_and(|seq| told.has(seq)) { continue; }
                        match work::project_readable(&state.pool, project_id, user_id).await {
                            Ok(()) => {}
                            Err(CoreError::NotFound | CoreError::Forbidden(_)) => { close_gone(&mut sink).await; return; }
                            Err(_) => return,
                        }
                        if let Some(seq) = change_seq { told.add(seq); }
                        // A change that took a number in the Project's feed (a Mirror placement) names it, so the client can
                        // move its position past it when it reads the Project again.
                        let frame = ServerFrame::ProjectResyncRequired { project_id, change_seq, write_id: shown_to(write_id.as_ref(), &watch.token) };
                        if send_frame(&mut sink, &frame).await.is_err() { return; }
                    }
                    _ => continue,
                }
            }
        }
    }
}

async fn handle(
    socket: WebSocket,
    state: AppState,
    mut watch: SessionWatch,
    user_id: Uuid,
    conversation_id: Uuid,
) {
    let _open = OpenSocket::count(&state, "conversation");
    let (mut sink, mut stream) = split(socket);
    let mut rx = state.changes.subscribe();
    let hello = match tokio::time::timeout(Duration::from_secs(30), next_text(&mut stream)).await {
        Ok(Some(text)) => text,
        _ => return,
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&hello) else {
        return;
    };
    if hello.v != 1 || hello.kind != "hello" {
        return;
    }
    let head =
        match conversation::queries::readable_head(&state.pool, user_id, conversation_id).await {
            Ok(head) => head,
            Err(CoreError::NotFound | CoreError::Forbidden(_)) => {
                close_gone(&mut sink).await;
                return;
            }
            Err(_) => return,
        };
    let Some(after) = conversation::queries::continue_from(&head, hello.after_change_seq) else {
        let _ = send_frame(&mut sink, &ServerFrame::ResyncRequired).await;
        return;
    };
    let Ok(mut after) = replay(&mut sink, &state, user_id, conversation_id, after).await else {
        return;
    };
    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            return;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return,
                    Some(Err(_)) => return,
                    _ => {}
                }
            }
            _ = watch.due() => {
                if watch.beat(&mut sink).await.is_err() {
                    return;
                }
            }
            event = rx.recv() => {
                let event = match event {
                    Ok(event) => event,
                    Err(RecvError::Lagged(_)) => {
                        state.metrics.sockets_lagged.add("conversation", 1);
                        let _ = send_frame(&mut sink, &ServerFrame::ResyncRequired).await;
                        return;
                    }
                    Err(RecvError::Closed) => return,
                };
                if watch.ended_by(&event, user_id).await {
                    close_session(&mut sink).await;
                    return;
                }
                let access_changed = matches!(event, ChangeNotice::Access { user_id: target } if target == user_id);
                let conversation_change = match event {
                    ChangeNotice::Conversation { conversation_id: event_conversation, workspace_id: _, change_seq, message_id, message_version, change_kind }
                        if event_conversation == conversation_id && change_seq > after =>
                    {
                        Some((event_conversation, change_seq, message_id, message_version, change_kind))
                    }
                    _ => None,
                };
                if !access_changed && conversation_change.is_none() {
                    continue;
                }
                match state.socket_rights.ask(&state.pool, user_id, vec![conversation_id]).await {
                    Ok(readable) if !readable.is_empty() => {}
                    Ok(_) => {
                        close_gone(&mut sink).await;
                        return;
                    }
                    Err(conversation::Unknown) => return,
                }
                // Still allowed after a change of this person's access: the socket goes on.
                let Some((event_conversation, change_seq, message_id, message_version, change_kind)) = conversation_change else {
                    continue;
                };
                // Broadcast order is not commit order. A higher seq must not hide an earlier one:
                // the log is the order, and a hole that the log cannot fill asks the client to catch up.
                if change_seq > after + 1 {
                    after = match replay(&mut sink, &state, user_id, conversation_id, after).await {
                        Ok(after) => after,
                        Err(()) => return,
                    };
                    if change_seq <= after {
                        continue;
                    }
                    let _ = send_frame(&mut sink, &ServerFrame::ResyncRequired).await;
                    return;
                }
                let frame = ServerFrame::ConversationChange {
                    conversation_id: event_conversation,
                    change_seq,
                    message_id,
                    message_version: Some(message_version),
                    change_kind,
                };
                if send_frame(&mut sink, &frame).await.is_err() {
                    return;
                }
                after = change_seq;
            }
        }
    }
}

/// Sends every stored change after `after`, in commit order, and returns the cursor that was delivered.
/// A failed send does not advance past the change that did not go out.
async fn replay<S>(
    sink: &mut S,
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
    mut after: i64,
) -> Result<i64, ()>
where
    S: SinkExt<Message> + Unpin,
{
    loop {
        let page = conversation::queries::list_changes(
            &state.pool,
            user_id,
            conversation_id,
            Some(after),
            Some(100),
        )
        .await;
        let page = match page {
            Ok(page) => page,
            Err(CoreError::Conflict {
                code: "resync_required",
                ..
            }) => {
                let _ = send_frame(sink, &ServerFrame::ResyncRequired).await;
                return Err(());
            }
            Err(_) => return Err(()),
        };
        if page.is_empty() {
            break;
        }
        for change in &page {
            send_frame(sink, &change_frame(change)).await?;
            after = change.change_seq;
        }
        if page.len() < 100 {
            break;
        }
    }
    Ok(after)
}

fn change_frame(change: &penfii_contracts::ConversationChange) -> ServerFrame {
    ServerFrame::ConversationChange {
        conversation_id: change.conversation_id,
        change_seq: change.change_seq,
        message_id: change.message_id,
        message_version: change.message_version,
        change_kind: change.change_kind.clone(),
    }
}

async fn next_text<S>(stream: &mut S) -> Option<String>
where
    S: StreamExt<Item = Result<Message, axum::Error>> + Unpin,
{
    while let Some(item) = stream.next().await {
        match item.ok()? {
            Message::Text(text) => return Some(text.to_string()),
            Message::Ping(_) => continue,
            Message::Close(_) => return None,
            _ => continue,
        }
    }
    None
}

async fn send_frame<S>(sink: &mut S, frame: &ServerFrame) -> Result<(), ()>
where
    S: SinkExt<Message> + Unpin,
{
    let text = frame.to_wire().map_err(|_| ())?;
    sink.send(Message::Text(text.into())).await.map_err(|_| ())
}

/// One socket per signed-in session. It carries "your Inbox changed", "your channels changed", "unread messages
/// changed" (with the ids of conversations the person may read), "your work lists changed" and "the Doc tree changed"
/// (with the Workspace only) and nothing else; the client then asks the API what changed, so no content travels on the
/// socket.
pub(crate) async fn user_ws(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    _: AllowedOrigin,
    SocketActor(user_id): SocketActor,
) -> Result<axum::response::Response, ApiError> {
    let watch = SessionWatch::new(&state, &headers).await;
    Ok(upgrade
        .max_message_size(EVENT_SOCKET_MAX_MESSAGE)
        .max_frame_size(EVENT_SOCKET_MAX_MESSAGE)
        .on_upgrade(move |socket| handle_user(socket, state, watch, user_id))
        .into_response())
}

async fn handle_user(socket: WebSocket, state: AppState, mut watch: SessionWatch, user_id: Uuid) {
    let _open = OpenSocket::count(&state, "user");
    let (mut sink, mut stream) = split(socket);
    let mut rx = state.changes.subscribe();
    // The version is read after the subscription: a change that commits after this read is announced on `rx` (an access
    // change ends this socket) or is in the version the next connection reads, and one that committed before it is in this one.
    // When it cannot be read the frame has none, and the client reads everything that depends on access again.
    let ready = ServerFrame::UserReady {
        heartbeat_sec: watch.heartbeat_sec,
        access_version: penfii_core::platform::access_version(&state.pool, user_id)
            .await
            .ok(),
    };
    let _ = send_frame(&mut sink, &ready).await;
    // Conversations that changed since the last "unread.changed": looked at together, at most once per window, so a busy
    // channel costs one membership check and one frame a Workspace a second. A frame names a Workspace and its changed
    // conversations the person counts and may read at that moment, and no other; when that cannot be said, one frame
    // names neither.
    let mut window = UnreadWindow::default();
    // Work lists and the Doc tree share the window: one frame of each kind for each Workspace.
    let mut lists = ListWindow::default();
    let mut workspaces = WorkspaceSet::load(&state.pool, user_id).await;
    let mut flush_at: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            _ = async { match flush_at { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                flush_at = None;
                let mut frames = match window.take() {
                    Flush::Nothing => Vec::new(),
                    // Too many to keep: it can no longer be said which changed, so the screen counts everything again.
                    Flush::Tell => vec![UNREAD_ANYWHERE],
                    Flush::Ask(noted) => {
                        let ids: Vec<Uuid> = noted.iter().map(|(id, _)| *id).collect();
                        match state.socket_rights.ask(&state.pool, user_id, ids).await {
                            Ok(readable) => {
                                let counted: Vec<Uuid> = readable.iter().filter(|r| r.counted).map(|r| r.conversation_id).collect();
                                unread_frames(&noted, &counted)
                            }
                            // Not knowing is told as a change of anything, and names no conversation.
                            Err(conversation::Unknown) => vec![UNREAD_ANYWHERE],
                        }
                    }
                };
                frames.extend(list_frames(&state.pool, user_id, lists.take()).await);
                for frame in frames {
                    if send_frame(&mut sink, &frame).await.is_err() { return; }
                }
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Ping(payload))) => { if sink.send(Message::Pong(payload)).await.is_err() { return; } },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                _ => {}
            },
            _ = watch.due() => {
                let Ok(by) = watch.check(&mut sink).await else { return; };
                // Without a version when it cannot be read in time: the client learns nothing from this one.
                let access_version = tokio::time::timeout_at(by, penfii_core::platform::access_version(&state.pool, user_id))
                    .await
                    .ok()
                    .and_then(Result::ok);
                let beat = ServerFrame::UserHeartbeat { heartbeat_sec: watch.heartbeat_sec, access_version };
                if send_frame(&mut sink, &beat).await.is_err() { return; }
                // A Workspace joined since (an invitation) is learned here at the latest.
                if let Ok(loaded) = tokio::time::timeout_at(by, WorkspaceSet::load(&state.pool, user_id)).await {
                    workspaces = loaded;
                }
            },
            event = rx.recv() => match event {
                Ok(ChangeNotice::Inbox { user_id: target }) if target == user_id => {
                    if send_frame(&mut sink, &ServerFrame::InboxChanged).await.is_err() { return; }
                }
                Ok(ChangeNotice::Space { user_id: target }) if target == user_id => {
                    workspaces = WorkspaceSet::load(&state.pool, user_id).await;
                    if send_frame(&mut sink, &ServerFrame::SpaceChanged).await.is_err() { return; }
                }
                Ok(ref event @ ChangeNotice::Session { .. }) if watch.ended_by(event, user_id).await => {
                    close_session(&mut sink).await;
                    return;
                }
                Ok(ChangeNotice::Access { user_id: target }) if target == user_id => {
                    close_access_changed(&mut sink).await;
                    return;
                }
                Ok(ChangeNotice::Conversation { conversation_id, workspace_id, .. }) => {
                    if workspaces.concerns(workspace_id) {
                        window.note(conversation_id, workspace_id);
                        flush_at.get_or_insert_with(|| tokio::time::Instant::now() + Duration::from_millis(800));
                    }
                }
                Ok(ChangeNotice::Work { workspace_id, user_ids }) if user_ids.contains(&user_id) => {
                    lists.work.insert(workspace_id);
                    flush_at.get_or_insert_with(|| tokio::time::Instant::now() + Duration::from_millis(800));
                }
                Ok(ChangeNotice::DocTree { workspace_id, page_ids }) => {
                    if workspaces.concerns(workspace_id) {
                        lists.docs.entry(workspace_id).or_default().extend(page_ids.iter().copied());
                        flush_at.get_or_insert_with(|| tokio::time::Instant::now() + Duration::from_millis(800));
                    }
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => {
                    state.metrics.sockets_lagged.add("user", 1);
                    // Missed notices of any kind: every screen looks again.
                    workspaces = WorkspaceSet::load(&state.pool, user_id).await;
                    if send_frame(&mut sink, &ServerFrame::InboxChanged).await.is_err() { return; }
                    if send_frame(&mut sink, &ServerFrame::SpaceChanged).await.is_err() { return; }
                    for workspace_id in workspaces.ids() {
                        for frame in [ServerFrame::WorkChanged { workspace_id }, ServerFrame::DocsChanged { workspace_id }] {
                            if send_frame(&mut sink, &frame).await.is_err() { return; }
                        }
                    }
                }
                Err(RecvError::Closed) => return,
            }
        }
    }
}

/// The Work lists and Doc trees that changed since the last frame, by Workspace.
#[derive(Default)]
struct ListWindow {
    work: std::collections::BTreeSet<Uuid>,
    /// The pages that changed. Not capped: a frame may only be sent after asking whether the person may read one of
    /// them, or the frame would tell of activity on pages that are hidden from them.
    docs: std::collections::BTreeMap<Uuid, std::collections::BTreeSet<Uuid>>,
}

impl ListWindow {
    fn take(&mut self) -> Self {
        std::mem::take(self)
    }
}

/// The frames of a window: a Work notice is already for this person; a Doc tree frame needs a page they may read.
async fn list_frames(pool: &sqlx::PgPool, user_id: Uuid, window: ListWindow) -> Vec<ServerFrame> {
    let mut frames = Vec::new();
    for (workspace_id, pages) in window.docs {
        let pages: Vec<Uuid> = pages.into_iter().collect();
        // Not knowing is told as a change, as for the unread count.
        if penfii_core::docs::any_readable(pool, user_id, &pages)
            .await
            .unwrap_or(true)
        {
            frames.push(ServerFrame::DocsChanged { workspace_id });
        }
    }
    frames.extend(
        window
            .work
            .into_iter()
            .map(|workspace_id| ServerFrame::WorkChanged { workspace_id }),
    );
    frames
}

/// One "unread.changed" for each Workspace with a counted conversation among those noted.
fn unread_frames(noted: &[(Uuid, Uuid)], counted: &[Uuid]) -> Vec<ServerFrame> {
    let mut by_workspace = std::collections::BTreeMap::<Uuid, Vec<Uuid>>::new();
    for (conversation_id, workspace_id) in noted {
        if counted.contains(conversation_id) {
            by_workspace
                .entry(*workspace_id)
                .or_default()
                .push(*conversation_id);
        }
    }
    by_workspace
        .into_iter()
        .map(|(workspace_id, ids)| ServerFrame::UnreadChanged {
            workspace_id: Some(workspace_id),
            conversation_ids: Some(ids),
        })
        .collect()
}

/// "unread.changed" without saying where: the screen counts everything again.
const UNREAD_ANYWHERE: ServerFrame = ServerFrame::UnreadChanged {
    workspace_id: None,
    conversation_ids: None,
};

/// The most conversations one window keeps; past it the window no longer says which changed.
const UNREAD_WINDOW_CAPACITY: usize = 256;

/// What a user socket does when its window ends.
#[derive(Debug, PartialEq, Eq)]
enum Flush {
    Nothing,
    /// Ask whether any of these conversations (each with its Workspace) is one the person counts.
    Ask(Vec<(Uuid, Uuid)>),
    /// More changed than the window keeps: tell without asking.
    Tell,
}

/// The conversations of this person's Workspaces that changed since the last frame.
#[derive(Default)]
struct UnreadWindow {
    pending: Vec<(Uuid, Uuid)>,
    overflowed: bool,
}

impl UnreadWindow {
    /// Notes a change. A conversation past the capacity is not kept, but
    /// remembered as lost, so that the flush tells instead of dropping it.
    fn note(&mut self, conversation_id: Uuid, workspace_id: Uuid) {
        if !self.pending.contains(&(conversation_id, workspace_id)) {
            if self.pending.len() < UNREAD_WINDOW_CAPACITY {
                self.pending.push((conversation_id, workspace_id));
            } else {
                self.overflowed = true;
            }
        }
    }

    fn take(&mut self) -> Flush {
        let ids = std::mem::take(&mut self.pending);
        if std::mem::take(&mut self.overflowed) {
            Flush::Tell
        } else if ids.is_empty() {
            Flush::Nothing
        } else {
            Flush::Ask(ids)
        }
    }
}

/// The Workspaces a person is in, kept by their user socket. Unknown (the lookup failed) lets every notice through: it is
/// then asked about, as before.
struct WorkspaceSet(Option<std::collections::HashSet<Uuid>>);

impl WorkspaceSet {
    async fn load(pool: &sqlx::PgPool, user_id: Uuid) -> Self {
        Self(
            conversation::queries::active_workspaces(pool, user_id)
                .await
                .ok()
                .map(|ids| ids.into_iter().collect()),
        )
    }

    /// The Workspaces known to be the person's.
    fn ids(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.0.iter().flatten().copied()
    }

    /// Whether a notice of this Workspace can concern the person: only a member's does.
    fn concerns(&self, workspace_id: Uuid) -> bool {
        self.0
            .as_ref()
            .is_none_or(|set| set.contains(&workspace_id))
    }
}

/// The socket of one open Doc page. It carries "this page changed" and nothing else; the client reads the page again
/// through the ordinary API, which decides what the person may see. A person who may not read the page is refused
/// before the upgrade with the same 404 as the page itself.
pub(crate) async fn doc_ws(
    State(state): State<AppState>,
    Path(page_id): Path<Uuid>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    _: AllowedOrigin,
    SocketActor(user_id): SocketActor,
) -> Result<axum::response::Response, ApiError> {
    if !penfii_core::docs::readable(&state.pool, user_id, page_id).await? {
        return Err(CoreError::NotFound.into());
    }
    let watch = SessionWatch::new(&state, &headers).await;
    Ok(upgrade
        .max_message_size(EVENT_SOCKET_MAX_MESSAGE)
        .max_frame_size(EVENT_SOCKET_MAX_MESSAGE)
        .on_upgrade(move |socket| handle_doc(socket, state, watch, user_id, page_id))
        .into_response())
}

async fn handle_doc(
    socket: WebSocket,
    state: AppState,
    mut watch: SessionWatch,
    user_id: Uuid,
    page_id: Uuid,
) {
    let _open = OpenSocket::count(&state, "doc");
    let (mut sink, mut stream) = split(socket);
    // Subscribed before `doc.ready`: a change committed after the client reads on `doc.ready` reaches `rx`.
    let mut rx = state.changes.subscribe();
    if send_frame(
        &mut sink,
        &ServerFrame::DocReady {
            doc_id: page_id,
            heartbeat_sec: watch.heartbeat_sec,
        },
    )
    .await
    .is_err()
    {
        return;
    }
    loop {
        tokio::select! {
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Ping(payload))) => { if sink.send(Message::Pong(payload)).await.is_err() { return; } },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                _ => {}
            },
            _ = watch.due() => {
                if watch.beat(&mut sink).await.is_err() {
                    return;
                }
            },
            event = rx.recv() => match event {
                Ok(ChangeNotice::Doc { page_id: changed }) if changed == page_id => {
                    match penfii_core::docs::readable(&state.pool, user_id, page_id).await {
                        Ok(true) => {
                            if send_frame(&mut sink, &ServerFrame::DocChanged { doc_id: page_id }).await.is_err() { return; }
                        }
                        // Deleted, or this person lost it: one frame with nothing in it (the client asks the API,
                        // which answers 404), then the socket ends. Which of the two it was is not said.
                        Ok(false) => {
                            let _ = send_frame(&mut sink, &ServerFrame::DocGone { doc_id: page_id }).await;
                            // A closing handshake, not a dropped connection: browsers report the latter as an error.
                            let _ = sink.send(Message::Close(Some(CloseFrame { code: 1000, reason: "page gone".into() }))).await;
                            return;
                        }
                        // The database did not answer: the client reads the page, and the socket stays.
                        Err(_) => {
                            if send_frame(&mut sink, &ServerFrame::DocChanged { doc_id: page_id }).await.is_err() { return; }
                        }
                    }
                }
                Ok(ref event @ ChangeNotice::Session { .. }) if watch.ended_by(event, user_id).await => {
                    close_session(&mut sink).await;
                    return;
                }
                Ok(ChangeNotice::Access { user_id: target }) if target == user_id => {
                    close_access_changed(&mut sink).await;
                    return;
                }
                Ok(_) => {}
                // Notices were missed: read the page again.
                Err(RecvError::Lagged(_)) => {
                    state.metrics.sockets_lagged.add("doc", 1);
                    if send_frame(&mut sink, &ServerFrame::DocChanged { doc_id: page_id }).await.is_err() { return; }
                }
                Err(RecvError::Closed) => return,
            }
        }
    }
}

/// The mark of a change that a write marked `X-Penfii-Write-Id` caused (`writeId`), so the tab that wrote it, and read
/// again after the answer, does not read the same again. Only a socket of the session that sent the write
/// (`session_token`) gets it: every other socket gets the frame without a mark, as for an unmarked write.
fn shown_to(write_id: Option<&WriteId>, session_token: &str) -> Option<String> {
    write_id
        .and_then(|mark| mark.for_session(session_token))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    /// A socket whose client takes a write after `reads_after`, or never.
    struct Client {
        reads_after: Option<std::time::Duration>,
        reading: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
    }

    impl Client {
        fn new(reads_after: Option<u64>) -> super::Limited<Self> {
            super::Limited::new(Self {
                reads_after: reads_after.map(std::time::Duration::from_secs),
                reading: None,
            })
        }
    }

    impl futures_util::Sink<super::Message> for Client {
        type Error = axum::Error;

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), axum::Error>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn start_send(
            self: std::pin::Pin<&mut Self>,
            _: super::Message,
        ) -> Result<(), axum::Error> {
            Ok(())
        }

        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), axum::Error>> {
            let Some(after) = self.reads_after else {
                return std::task::Poll::Pending;
            };
            let reading = self
                .reading
                .get_or_insert_with(|| Box::pin(tokio::time::sleep(after)));
            std::task::ready!(std::future::Future::poll(reading.as_mut(), cx));
            self.reading = None;
            std::task::Poll::Ready(Ok(()))
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), axum::Error>> {
            self.poll_flush(cx)
        }
    }

    /// The clock is paused: it jumps to the next timer whenever nothing else can happen.
    #[tokio::test(start_paused = true)]
    async fn a_write_to_a_client_that_does_not_read_is_given_up() {
        let mut socket = Client::new(None);
        let started = tokio::time::Instant::now();
        let an_hour = std::time::Duration::from_secs(3600);
        let frame = super::ServerFrame::InboxChanged;
        let sent = tokio::time::timeout(an_hour, super::send_frame(&mut socket, &frame)).await;
        assert_eq!(sent.expect("the write ends"), Err(()));
        assert_eq!(started.elapsed(), super::SEND_LIMIT);
        // Nothing waits a second time: the close that may follow, and anything else, fails at once.
        super::close_session(&mut socket).await;
        assert_eq!(super::send_frame(&mut socket, &frame).await, Err(()));
        assert_eq!(started.elapsed(), super::SEND_LIMIT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_client_that_reads_is_not_cut() {
        let mut socket = Client::new(Some(20));
        let started = tokio::time::Instant::now();
        for _ in 0..3 {
            let frame = super::ServerFrame::InboxChanged;
            assert_eq!(super::send_frame(&mut socket, &frame).await, Ok(()));
        }
        assert_eq!(started.elapsed(), std::time::Duration::from_secs(60));
    }

    /// A burst is one frame of each kind for each Workspace; the Doc half needs the database and is in the integration
    /// tests.
    #[tokio::test]
    async fn a_hundred_work_notices_are_one_frame_for_each_workspace() {
        let (a, b) = (uuid::Uuid::from_u128(1), uuid::Uuid::from_u128(2));
        let mut window = super::ListWindow::default();
        for n in 0..100 {
            window.work.insert(if n % 2 == 0 { a } else { b });
        }
        // No connection is made: a window without pages asks nothing.
        let pool = sqlx::PgPool::connect_lazy("postgres://unused@127.0.0.1:1/unused").unwrap();
        let frames = super::list_frames(&pool, a, window.take()).await;
        assert_eq!(
            frames,
            vec![
                super::ServerFrame::WorkChanged { workspace_id: a },
                super::ServerFrame::WorkChanged { workspace_id: b }
            ]
        );
        assert!(window.work.is_empty());
    }

    use super::*;

    #[test]
    fn a_window_past_its_capacity_tells_instead_of_dropping() {
        let mut window = UnreadWindow::default();
        let workspace = Uuid::new_v4();
        for _ in 0..(UNREAD_WINDOW_CAPACITY + 1) {
            window.note(Uuid::new_v4(), workspace);
        }
        assert_eq!(window.take(), Flush::Tell);
        // The next window starts clean.
        assert_eq!(window.take(), Flush::Nothing);
        let one = Uuid::new_v4();
        window.note(one, workspace);
        window.note(one, workspace);
        assert_eq!(window.take(), Flush::Ask(vec![(one, workspace)]));
    }

    #[test]
    fn a_socket_keeps_only_notices_of_its_persons_workspaces() {
        let (mine, other) = (Uuid::new_v4(), Uuid::new_v4());
        let set = WorkspaceSet(Some([mine].into_iter().collect()));
        assert!(set.concerns(mine));
        assert!(
            !set.concerns(other),
            "another Workspace's notice is dropped before any query"
        );
        assert!(
            WorkspaceSet(None).concerns(other),
            "unknown: asked as before"
        );
    }
}
