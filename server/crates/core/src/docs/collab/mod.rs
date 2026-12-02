//! Real-time co-editing of Doc pages.
//!
//! `CollabHub` owns the rooms of one core-api process. Rooms live in memory, so only one instance
//! may own them: at start the hub takes a session-level PostgreSQL advisory lock on a dedicated
//! connection and keeps trying to take it while another instance holds it. An instance without the
//! lock serves everything else normally and answers co-editing upgrades with `collab_unavailable`.
//!
//! The Yjs state is a recoverable working copy. `doc_pages.content` is what the application reads,
//! and it is written only by the materializer (`docs::materialize`).

mod queue;
mod room;
pub mod store;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

use self::queue::{Budget, Charge, FRAME_OVERHEAD, Signals};
use self::room::{JoinDenied, RoomCmd};
use crate::knowledge::KnowledgeConfig;
use crate::visibility;

pub use self::room::{JoinInfo, color_of};

/// Fixed key of the advisory lock that makes one process the owner of all rooms.
pub const COLLAB_LOCK_KEY: i64 = 0x7065_6e66_6969_0001;

/// How long the owner task waits before it tries the lock again after an attempt failed (another
/// session held it, or PostgreSQL could not be reached).
pub const LOCK_RETRY_INTERVAL: Duration = Duration::from_secs(5);

/// How often the owner checks its lock connection and whether the process is stopping. A stopping
/// owner lets the lock go at its next check, so the lock outlives a stop by at most this long.
pub const LOCK_CHECK_INTERVAL: Duration = Duration::from_secs(2);

/// WebSocket close codes (section F.3).
pub mod close {
    pub const GOING_AWAY: u16 = 1001;
    pub const RESTART: u16 = 1012;
    pub const TRY_LATER: u16 = 1013;
    pub const BAD_MESSAGE: u16 = 4400;
    pub const SESSION: u16 = 4401;
    pub const REVOKED: u16 = 4403;
    pub const GONE: u16 = 4404;
    pub const TOO_LARGE: u16 = 4413;
    pub const TOO_MANY: u16 = 4429;
}

/// What a room sends to one connection. A binary frame sent to several connections is one
/// shared buffer.
#[derive(Debug)]
pub enum Outbound {
    Binary(Bytes),
    Text(String),
    Close(u16, &'static str),
}

impl Outbound {
    /// What the frame counts against the connection's queue budget. The closing frame is not
    /// counted: it is the last one a connection gets.
    fn cost(&self) -> usize {
        match self {
            Outbound::Binary(data) => data.len() + FRAME_OVERHEAD,
            Outbound::Text(text) => text.len() + FRAME_OVERHEAD,
            Outbound::Close(..) => 0,
        }
    }
}

/// A frame from a client did not fit in its queue; the socket is closed with "try again later".
#[derive(Debug)]
pub struct Overloaded;

#[derive(Debug, Clone)]
pub struct UserInfo {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug)]
pub enum JoinError {
    /// This process does not own the rooms (another instance does, or co-editing is off).
    Unavailable,
    NoAccess,
    TooManyRooms,
    TooManyConnections,
    Busy,
}

#[derive(Clone)]
struct RoomHandle {
    token: u64,
    tx: mpsc::UnboundedSender<RoomCmd>,
    signals: Arc<Signals>,
    /// Frames from all connections that wait for the room.
    input: Arc<Budget>,
}

impl RoomHandle {
    /// Sets a notification and wakes the room if it is not woken already. It never waits.
    fn signal(&self, set: impl FnOnce(&Signals)) {
        set(&self.signals);
        if self.signals.needs_wake() {
            let _ = self.tx.send(RoomCmd::Signal);
        }
    }
}

/// A page in the room table. A page that is being loaded already counts against the room cap.
enum Slot {
    /// The room is being loaded; the receiver wakes when the load ends either way.
    Loading {
        id: u64,
        done: watch::Receiver<()>,
    },
    Open(RoomHandle),
}

/// The place of a room that is being loaded. Dropping it (a failed or cancelled load) frees the
/// place; `open` turns it into the room.
struct Reservation {
    hub: Arc<CollabHub>,
    page: Uuid,
    id: u64,
    armed: bool,
    _done: watch::Sender<()>,
}

impl Reservation {
    /// Starts the loaded room and puts it in the table, unless the hub no longer owns rooms (it is stopping, or lost
    /// the lock while the room was loaded). Both clear that flag first and then take the open rooms from the table
    /// under the same lock ([`CollabHub::close_all`]): checked here under it, either they reach this room or it is not
    /// started.
    fn open(mut self, start: impl FnOnce() -> RoomHandle) -> Option<RoomHandle> {
        let mut rooms = self.hub.rooms.lock().ok()?;
        if !self.hub.holds_lock() {
            return None;
        }
        let handle = start();
        rooms.insert(self.page, Slot::Open(handle.clone()));
        self.armed = false;
        Some(handle)
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.armed
            && let Ok(mut rooms) = self.hub.rooms.lock()
            && matches!(rooms.get(&self.page), Some(Slot::Loading { id, .. }) if *id == self.id)
        {
            rooms.remove(&self.page);
        }
        // `_done` is dropped after this: whoever waits for the load looks again.
    }
}

pub struct CollabHub {
    pool: PgPool,
    config: Arc<KnowledgeConfig>,
    rooms: Mutex<HashMap<Uuid, Slot>>,
    /// The most rooms (open or being loaded) there have been at once.
    rooms_peak: AtomicUsize,
    /// Open connections per (user, page), for the per-user cap.
    connections: Mutex<HashMap<(Uuid, Uuid), usize>>,
    lock_key: i64,
    holds_lock: AtomicBool,
    shutting_down: AtomicBool,
    next_conn: AtomicU64,
    next_token: AtomicU64,
}

/// One accepted connection. Dropping it leaves the room.
pub struct CollabConnection {
    pub id: u64,
    pub epoch: Uuid,
    rx: mpsc::UnboundedReceiver<Outbound>,
    /// What the room has queued for this connection and the socket has not taken yet.
    outbound: Arc<Budget>,
    /// What this connection has sent and the room has not handled yet.
    inbound: Arc<Budget>,
    room_input: Arc<Budget>,
    sender: mpsc::UnboundedSender<RoomCmd>,
    page: Uuid,
    /// Leaves the room when the connection is dropped.
    _membership: Membership,
    /// Gives the per-user place back when the connection is dropped (declared last: it goes after Leave is sent).
    _place: ConnectionPlace,
}

/// A join's membership of a room, from the moment its Join command is sent. Dropping it sends Leave. A room handles
/// its commands in the order they were sent, so the Leave comes after the Join whatever happened to the answer: the
/// join cancelled before the room answered, the answer sent but never read (the caller dropped between the two), or a
/// connection that ends normally. A Leave for a connection the room refused or has already let go of changes nothing.
struct Membership {
    conn: u64,
    sender: mpsc::UnboundedSender<RoomCmd>,
}

impl Drop for Membership {
    fn drop(&mut self) {
        let _ = self.sender.send(RoomCmd::Leave { conn: self.conn });
    }
}

/// One of a user's places on a page (`collab_max_connections_per_user_doc`). It is taken before the join starts and
/// given back when it is dropped, so a join that fails, is cancelled (the caller's future is dropped at any await) or
/// ends as a connection that is later dropped, cannot keep the place.
struct ConnectionPlace {
    hub: Arc<CollabHub>,
    user: Uuid,
    page: Uuid,
}

impl Drop for ConnectionPlace {
    fn drop(&mut self) {
        self.hub.release(self.user, self.page);
    }
}

impl CollabConnection {
    /// Hands a frame from the client to the room. When this connection's queue or the room's is
    /// full, nothing is queued and the caller closes the socket with "try again later"; the
    /// client sends what the room has not taken again after it reconnects.
    pub fn frame(&self, data: Bytes) -> Result<(), Overloaded> {
        let cost = data.len() + FRAME_OVERHEAD;
        for (queue, budget) in [("connection", &self.inbound), ("room", &self.room_input)] {
            if !budget.try_take(cost) {
                if queue == "room" {
                    self.inbound.give_back(cost);
                }
                tracing::warn!(
                    page = %self.page,
                    queue,
                    queued = budget.queued(),
                    limit = budget.limit(),
                    "doc_collab_inbound_queue_full"
                );
                return Err(Overloaded);
            }
        }
        let charge = Charge::new([self.inbound.clone(), self.room_input.clone()], cost);
        let _ = self.sender.send(RoomCmd::Frame {
            conn: self.id,
            data,
            charge,
        });
        Ok(())
    }

    /// The next frame for the socket; `None` once the room has let go of the connection.
    pub async fn recv(&mut self) -> Option<Outbound> {
        let frame = self.rx.recv().await?;
        self.outbound.give_back(frame.cost());
        Some(frame)
    }
}

impl CollabHub {
    pub fn new(pool: PgPool, config: KnowledgeConfig) -> Arc<Self> {
        Self::with_lock_key(pool, config, COLLAB_LOCK_KEY)
    }

    /// A hub that competes for another advisory lock. Tests give each independent server its own,
    /// since they share one database; production always uses [`COLLAB_LOCK_KEY`].
    pub fn with_lock_key(pool: PgPool, config: KnowledgeConfig, lock_key: i64) -> Arc<Self> {
        Arc::new(Self {
            lock_key,
            pool,
            config: Arc::new(config),
            rooms: Mutex::new(HashMap::new()),
            rooms_peak: AtomicUsize::new(0),
            connections: Mutex::new(HashMap::new()),
            holds_lock: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            next_conn: AtomicU64::new(1),
            next_token: AtomicU64::new(1),
        })
    }

    pub fn holds_lock(&self) -> bool {
        self.holds_lock.load(Ordering::SeqCst) && !self.shutting_down.load(Ordering::SeqCst)
    }

    pub fn config(&self) -> &KnowledgeConfig {
        &self.config
    }

    pub fn is_open(&self, page: Uuid) -> bool {
        self.handle_of(page).is_some()
    }

    /// Rooms that are open or being loaded (diagnostics and tests).
    pub fn room_count(&self) -> usize {
        self.rooms.lock().map(|r| r.len()).unwrap_or(0)
    }

    /// The most rooms (open or being loaded) there have been at once since the start.
    pub fn rooms_peak(&self) -> usize {
        self.rooms_peak.load(Ordering::SeqCst)
    }

    /// The inbound queue of a loaded room, read without asking the room (which may be busy).
    pub fn queue_stats(&self, page: Uuid) -> Option<Value> {
        let handle = self.handle_of(page)?;
        Some(json!({
            "inboundQueuedBytes": handle.input.queued(),
            "inboundPeakBytes": handle.input.peak(),
            "inboundLimitBytes": handle.input.limit(),
        }))
    }

    /// Takes the advisory lock (and keeps trying), then recovers rooms that were behind when the
    /// previous owner stopped. The returned task runs for the life of the process.
    pub fn spawn_owner(self: &Arc<Self>, database_url: String) -> tokio::task::JoinHandle<()> {
        let hub = self.clone();
        crate::lifecycle::spawn_worker("co-editing owner", async move {
            while !hub.shutting_down.load(Ordering::SeqCst) {
                match PgConnection::connect(&database_url).await {
                    Ok(mut conn) => {
                        let got: Result<bool, _> =
                            sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
                                .bind(hub.lock_key)
                                .fetch_one(&mut conn)
                                .await;
                        if matches!(got, Ok(true)) {
                            hub.holds_lock.store(true, Ordering::SeqCst);
                            tracing::info!("doc co-editing: this instance owns the rooms");
                            hub.recover().await;
                            // The lock lives as long as this connection; losing it ends ownership.
                            loop {
                                if hub.shutting_down.load(Ordering::SeqCst) {
                                    let _ = sqlx::query("SELECT pg_advisory_unlock($1)")
                                        .bind(hub.lock_key)
                                        .execute(&mut conn)
                                        .await;
                                    return;
                                }
                                tokio::time::sleep(LOCK_CHECK_INTERVAL).await;
                                if conn.ping().await.is_err() {
                                    break;
                                }
                            }
                            hub.holds_lock.store(false, Ordering::SeqCst);
                            hub.close_all(close::TRY_LATER, "co-editing ownership lost")
                                .await;
                            tracing::warn!("doc co-editing: the lock connection was lost");
                        }
                    }
                    Err(error) => tracing::warn!(?error, "doc co-editing: lock connection failed"),
                }
                tokio::time::sleep(LOCK_RETRY_INTERVAL).await;
            }
        })
    }

    /// Opens the rooms whose last materialization is behind their log; each one materializes at once
    /// and unloads after the idle period (crash recovery, T31).
    async fn recover(self: &Arc<Self>) {
        match store::unmaterialized(&self.pool).await {
            Ok(pages) => {
                for page in pages {
                    if let Err(error) = self.ensure_room(page).await {
                        tracing::warn!(%page, ?error, "doc co-editing: recovery of a page failed");
                    }
                }
            }
            Err(error) => tracing::warn!(?error, "doc co-editing: recovery query failed"),
        }
    }

    /// The room of a page, loaded if needed. The place of a room is reserved before it is loaded,
    /// so rooms being loaded count against the cap as much as open ones and rooms that are
    /// stopping (they stay in the table until they have stored everything); a second opener of the
    /// same page waits for the first load instead of loading it again.
    async fn ensure_room(self: &Arc<Self>, page: Uuid) -> Result<RoomHandle, JoinError> {
        let reservation = loop {
            if !self.holds_lock() {
                return Err(JoinError::Unavailable);
            }
            let mut wait = {
                let mut rooms = self.rooms.lock().map_err(|_| JoinError::Busy)?;
                match rooms.get(&page) {
                    Some(Slot::Open(handle)) if !handle.tx.is_closed() => {
                        return Ok(handle.clone());
                    }
                    Some(Slot::Loading { done, .. }) => done.clone(),
                    stopped => {
                        // A room that has ended but whose exit has not removed it yet gives its
                        // place to the new one.
                        let taken = rooms.len() - usize::from(stopped.is_some());
                        if taken as u64 >= self.config.collab_max_rooms {
                            return Err(JoinError::TooManyRooms);
                        }
                        let id = self.next_token.fetch_add(1, Ordering::SeqCst);
                        let (sender, done) = watch::channel(());
                        rooms.insert(page, Slot::Loading { id, done });
                        self.rooms_peak.fetch_max(rooms.len(), Ordering::SeqCst);
                        break Reservation {
                            hub: self.clone(),
                            page,
                            id,
                            armed: true,
                            _done: sender,
                        };
                    }
                }
            };
            // Another request is loading this page: wait for it, then look again.
            let _ = wait.changed().await;
        };
        let loaded = match store::load_or_seed(&self.pool, page).await {
            Ok(loaded) => loaded,
            Err(store::LoadError::Gone) => return Err(JoinError::NoAccess),
            Err(store::LoadError::Db(error)) => {
                tracing::warn!(%page, ?error, "doc co-editing: room could not be loaded");
                return Err(JoinError::Busy);
            }
        };
        let token = self.next_token.fetch_add(1, Ordering::SeqCst);
        let hub = self.clone();
        reservation
            .open(|| {
                let spawned = room::spawn(
                    self.pool.clone(),
                    self.config.clone(),
                    page,
                    loaded,
                    move || {
                        if let Ok(mut rooms) = hub.rooms.lock()
                            && matches!(rooms.get(&page), Some(Slot::Open(h)) if h.token == token)
                        {
                            rooms.remove(&page);
                        }
                    },
                );
                RoomHandle {
                    token,
                    tx: spawned.tx,
                    signals: spawned.signals,
                    input: spawned.input,
                }
            })
            .ok_or(JoinError::Unavailable)
    }

    /// Adds a connection to the page's room. The caller has already answered the HTTP-level
    /// authorization; the room asks PostgreSQL again before it lets the connection in.
    pub async fn join(
        self: &Arc<Self>,
        page: Uuid,
        user: UserInfo,
    ) -> Result<CollabConnection, JoinError> {
        {
            let mut connections = self.connections.lock().map_err(|_| JoinError::Busy)?;
            let count = connections.entry((user.id, page)).or_insert(0);
            if *count as u64 >= self.config.collab_max_connections_per_user_doc {
                return Err(JoinError::TooManyConnections);
            }
            *count += 1;
        }
        let place = ConnectionPlace {
            hub: self.clone(),
            user: user.id,
            page,
        };
        self.join_counted(page, user, place).await
    }

    async fn join_counted(
        self: &Arc<Self>,
        page: Uuid,
        user: UserInfo,
        place: ConnectionPlace,
    ) -> Result<CollabConnection, JoinError> {
        for _ in 0..2 {
            let handle = self.ensure_room(page).await?;
            let conn = self.next_conn.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = mpsc::unbounded_channel();
            let (reply, answer) = oneshot::channel();
            let outbound = Arc::new(Budget::new(self.config.collab_connection_queue_bytes));
            // Owned before the Join goes out, so that no await point between here and the connection can leave a
            // client in the room that nobody holds.
            let membership = Membership {
                conn,
                sender: handle.tx.clone(),
            };
            if handle
                .tx
                .send(RoomCmd::Join {
                    conn,
                    user: user.clone(),
                    tx,
                    outbound: outbound.clone(),
                    reply,
                })
                .is_err()
            {
                continue; // the room stopped between lookup and join; open a new one
            }
            match answer.await {
                Ok(Ok(info)) => {
                    return Ok(CollabConnection {
                        id: conn,
                        epoch: info.epoch,
                        rx,
                        outbound,
                        inbound: Arc::new(Budget::new(self.config.collab_connection_queue_bytes)),
                        room_input: handle.input.clone(),
                        sender: handle.tx,
                        page,
                        _membership: membership,
                        _place: place,
                    });
                }
                Ok(Err(JoinDenied::NoAccess)) => return Err(JoinError::NoAccess),
                Ok(Err(JoinDenied::Busy)) => return Err(JoinError::Busy),
                Err(_) => continue,
            }
        }
        Err(JoinError::Busy)
    }

    fn release(&self, user: Uuid, page: Uuid) {
        if let Ok(mut connections) = self.connections.lock()
            && let Some(count) = connections.get_mut(&(user, page))
        {
            *count = count.saturating_sub(1);
            if *count == 0 {
                connections.remove(&(user, page));
            }
        }
    }

    fn handle_of(&self, page: Uuid) -> Option<RoomHandle> {
        self.rooms.lock().ok().and_then(|r| match r.get(&page) {
            Some(Slot::Open(handle)) => Some(handle.clone()),
            _ => None,
        })
    }

    fn open_handles(&self) -> Vec<RoomHandle> {
        self.rooms
            .lock()
            .map(|r| {
                r.values()
                    .filter_map(|slot| match slot {
                        Slot::Open(handle) => Some(handle.clone()),
                        Slot::Loading { .. } => None,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    // The notifications below come from requests (HTTP and MCP). They set a flag on the room and
    // never wait, whatever the room's queues hold.

    /// Permission, visibility or participants of a page changed: every connection is checked
    /// against PostgreSQL now (section F.9).
    pub async fn recheck(&self, page: Uuid) {
        if let Some(handle) = self.handle_of(page) {
            handle.signal(|s| s.recheck.store(true, Ordering::SeqCst));
        }
    }

    /// The page was deleted: connections get 4404.
    pub async fn page_deleted(&self, page: Uuid) {
        if let Some(handle) = self.handle_of(page) {
            handle.signal(|s| s.deleted.store(true, Ordering::SeqCst));
        }
    }

    pub fn page_meta_changed(&self, page: Uuid, title: &str) {
        if let Some(handle) = self.handle_of(page) {
            handle.signal(|s| {
                if let Ok(mut slot) = s.title.lock() {
                    *slot = Some(title.to_owned());
                }
            });
        }
    }

    pub fn comments_changed(&self, page: Uuid) {
        if let Some(handle) = self.handle_of(page) {
            handle.signal(|s| s.comments.store(true, Ordering::SeqCst));
        }
    }

    /// State of a loaded room (tests and diagnostics).
    pub async fn stats(&self, page: Uuid) -> Option<Value> {
        let handle = self.handle_of(page)?;
        let (reply, answer) = oneshot::channel();
        handle.tx.send(RoomCmd::Stats { reply }).ok()?;
        answer.await.ok()
    }

    async fn close_all(&self, code: u16, reason: &'static str) {
        let handles = self.open_handles();
        let _ = (code, reason);
        for handle in handles {
            let (done, wait) = oneshot::channel();
            if handle.tx.send(RoomCmd::Shutdown { done }).is_ok() {
                let _ = tokio::time::timeout(Duration::from_secs(10), wait).await;
            }
        }
    }

    /// Test hook: every room stops at once without storing anything, as a crash would.
    pub fn crash_for_tests(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        for handle in self.open_handles() {
            let _ = handle.tx.send(RoomCmd::Crash);
        }
    }

    /// Graceful stop: every room stores what it has, materializes, and says goodbye (1001).
    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.close_all(close::GOING_AWAY, "server shutting down")
            .await;
    }

    /// Whether a person may open the co-editing socket of a page (the HTTP-level check before the
    /// upgrade; the room checks again). `None` is "not found".
    pub async fn may_open(pool: &PgPool, user: Uuid, page: Uuid) -> Result<bool, crate::CoreError> {
        let mut conn = pool.acquire().await?;
        let rights = visibility::doc_rights(&mut conn, user, &[page]).await?;
        Ok(rights.get(&page).is_some_and(|r| r.read && r.edit))
    }
}

/// `{"type":"hello",...}` is built by the room; this documents the frames the server sends as text.
pub fn control_frames() -> Value {
    json!([
        "hello",
        "meta",
        "comments_changed",
        "materialized",
        "revoked"
    ])
}
