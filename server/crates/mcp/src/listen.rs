//! `subscriptions/listen` (protocol 2026-07-28): one POST whose answer is a stream of notices that a
//! Resource the client named has changed.
//!
//! The stream carries only the URI. What changed is read with `resources/read`. Delivery is at least
//! once and without replay: a client that loses the stream opens a new one and reads again.
//!
//! The work splits in two. [`State`] is pure: it turns what happened (a [`ChangeNotice`] of the process
//! broadcast, a row of the Project change feed, a lagged receiver) into the set of URIs to tell about, and
//! it never looks at a clock or a database, so its tests choose the order of everything. [`Driver`] is the
//! task that owns one stream: it feeds `State`, asks Core before every write whether the person may still
//! be told, and writes.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use penfii_core::ChangeNotice;
use penfii_core::oauth::Principal;
use penfii_core::work;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, broadcast, mpsc, watch};
use uuid::Uuid;

use crate::McpContext;
use crate::resources::{self, Resource};
use crate::tools::Failure;

const SUBSCRIPTION_ID: &str = "io.modelcontextprotocol/subscriptionId";

/// A Project's change feed is read in steps of this many rows when a stream catches up.
const CATCH_UP_ROWS: i64 = 200;
/// Tickets a Project list remembers as the reason it is dirty. Past this it only remembers "something changed
/// in the Project", which is what a bulk change says anyway.
const TRIGGERS_PER_LIST: usize = 256;

/// What a stream does on a timer. Tests send these themselves instead of waiting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tick {
    /// Write an SSE comment so that no proxy or client closes an idle connection.
    KeepAlive,
    /// Ask again whether the token and the person's access stand, and read the Project change feeds for
    /// what the broadcast missed.
    Recheck,
}

/// Ticks made by hand. With one in [`ListenTuning`], a stream starts no timers.
#[derive(Clone)]
pub struct ManualTicks(broadcast::Sender<Tick>);

impl Default for ManualTicks {
    fn default() -> Self {
        Self(broadcast::channel(64).0)
    }
}

impl ManualTicks {
    pub fn send(&self, tick: Tick) {
        let _ = self.0.send(tick);
    }
}

/// Holds a stream still after each notice it has written until the test lets it go on, so that a test can
/// change the world between two notices without relying on timing.
#[derive(Clone)]
pub struct NoticeSteps {
    written: Arc<Semaphore>,
    go: Arc<Semaphore>,
}

impl Default for NoticeSteps {
    fn default() -> Self {
        Self {
            written: Arc::new(Semaphore::new(0)),
            go: Arc::new(Semaphore::new(0)),
        }
    }
}

impl NoticeSteps {
    /// Waits until a stream has written a notice and is held back.
    pub async fn written(&self) {
        if let Ok(permit) = self.written.acquire().await {
            permit.forget();
        }
    }

    /// Lets the held stream write the next notice.
    pub fn go_on(&self) {
        self.go.add_permits(1);
    }

    async fn after_write(&self) {
        self.written.add_permits(1);
        if let Ok(permit) = self.go.acquire().await {
            permit.forget();
        }
    }
}

/// The limits of the streams, and the hooks that tests use to control them.
#[derive(Clone)]
pub struct ListenTuning {
    /// Resources one stream may watch.
    pub max_uris: usize,
    /// Open streams of one grant, and of the process.
    pub max_per_grant: usize,
    pub max_total: usize,
    pub keep_alive: Duration,
    /// How often a stream checks the token, the access of the person and the change feeds.
    pub recheck: Duration,
    /// How long one write may wait for the client to take it before the stream is closed.
    pub write_stall: Duration,
    /// The longest a stream lives (it also ends with the access token).
    pub max_lifetime: Duration,
    /// Frames waiting for the socket.
    pub buffer: usize,
    /// Ticks by hand instead of timers (tests).
    pub ticks: Option<ManualTicks>,
    /// Holds a stream after each notice until the test lets it go on (tests).
    pub steps: Option<NoticeSteps>,
    /// Becomes `true` when the process stops: every stream ends gracefully.
    pub drain: Option<watch::Receiver<bool>>,
}

impl Default for ListenTuning {
    fn default() -> Self {
        Self {
            max_uris: 50,
            max_per_grant: 4,
            max_total: 256,
            keep_alive: Duration::from_secs(15),
            recheck: Duration::from_secs(30),
            write_stall: Duration::from_secs(30),
            max_lifetime: Duration::from_secs(3600),
            buffer: 8,
            ticks: None,
            steps: None,
            drain: None,
        }
    }
}

/// How many streams are open, in total and per grant.
#[derive(Default)]
pub(crate) struct Open {
    total: usize,
    per_grant: BTreeMap<Uuid, usize>,
}

/// One open stream's place in [`Open`]; dropping it gives the place back.
pub(crate) struct Slot {
    ctx: Arc<McpContext>,
    grant: Uuid,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut open = self.ctx.open.lock().unwrap_or_else(|e| e.into_inner());
        open.total = open.total.saturating_sub(1);
        if let Some(count) = open.per_grant.get_mut(&self.grant) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                open.per_grant.remove(&self.grant);
            }
        }
    }
}

impl Slot {
    /// A place for one more stream of `grant`, or the limit that is reached.
    pub(crate) fn take(ctx: &Arc<McpContext>, grant: Uuid) -> Result<Self, usize> {
        let tuning = &ctx.listen;
        let mut open = ctx.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.total >= tuning.max_total {
            return Err(tuning.max_total);
        }
        let mine = open.per_grant.get(&grant).copied().unwrap_or(0);
        if mine >= tuning.max_per_grant {
            return Err(tuning.max_per_grant);
        }
        open.per_grant.insert(grant, mine + 1);
        open.total += 1;
        Ok(Self {
            ctx: ctx.clone(),
            grant,
        })
    }
}

/// What the HTTP layer writes to the client, one SSE event each.
#[derive(Debug)]
pub enum Frame {
    Message(Value),
    /// An SSE comment: nothing for the client to read.
    KeepAlive,
}

impl Frame {
    pub fn to_sse(&self) -> String {
        match self {
            Self::Message(value) => format!("event: message\ndata: {value}\n\n"),
            Self::KeepAlive => ":\n\n".to_string(),
        }
    }
}

/// The stream the HTTP layer sends. Dropping it (the client went away) ends the task behind it.
#[derive(Debug)]
pub struct ListenStream {
    rx: mpsc::Receiver<Frame>,
}

impl ListenStream {
    pub async fn next(&mut self) -> Option<Frame> {
        self.rx.recv().await
    }
}

// ---------------------------------------------------------------------------------------------
// The pure part
// ---------------------------------------------------------------------------------------------

/// Why a Resource is dirty. `bulk`: tell about it without looking for a reason (a Ticket Resource, a bulk change
/// of a Project, a receiver that fell behind). `tickets`: the Tickets of a Project list that changed, each told
/// only if the person may see that Ticket.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Dirty {
    pub bulk: bool,
    pub tickets: BTreeMap<Uuid, String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Effect {
    /// Ask again, now, whether the person may still see everything the stream watches.
    Recheck,
}

/// The kinds of change a comment makes. A comment is not a Ticket revision, so these never touch the Ticket
/// Resource or a Project list.
fn is_comment_kind(kind: &str) -> bool {
    matches!(
        kind,
        "ticket.commented" | "ticket.comment_edited" | "ticket.comment_deleted"
    )
}

/// Files attached to the body of a Ticket (or taken off it). No Resource of this server shows them.
fn is_file_kind(kind: &str) -> bool {
    matches!(kind, "ticket.file_attached" | "ticket.file_detached")
}

#[derive(Debug)]
pub(crate) struct State {
    subs: BTreeSet<Resource>,
    /// The Project each watched Ticket is in now.
    home: BTreeMap<Uuid, Uuid>,
    /// Per Project: the last change of its feed that this stream has accounted for. `None`: not read yet.
    heads: BTreeMap<Uuid, Option<i64>>,
    dirty: BTreeMap<Resource, Dirty>,
}

impl State {
    /// `subs` pairs each Resource with the Project it is in (a Ticket's, or the Project's own).
    pub(crate) fn new(subs: impl IntoIterator<Item = (Resource, Uuid)>) -> Self {
        let mut state = Self {
            subs: BTreeSet::new(),
            home: BTreeMap::new(),
            heads: BTreeMap::new(),
            dirty: BTreeMap::new(),
        };
        for (resource, project) in subs {
            state.subs.insert(resource);
            if let Resource::Ticket(id) | Resource::Comments(id) = resource {
                state.home.insert(id, project);
            }
            state.heads.entry(project).or_insert(None);
        }
        state
    }

    pub(crate) fn resources(&self) -> Vec<Resource> {
        self.subs.iter().copied().collect()
    }

    fn mark(&mut self, resource: Resource) {
        if self.subs.contains(&resource) {
            self.dirty.entry(resource).or_default().bulk = true;
        }
    }

    fn mark_list(&mut self, project: Uuid, ticket: Uuid, kind: &str) {
        let list = Resource::ProjectTickets(project);
        if !self.subs.contains(&list) {
            return;
        }
        let dirty = self.dirty.entry(list).or_default();
        if dirty.bulk {
            return;
        }
        if dirty.tickets.len() >= TRIGGERS_PER_LIST && !dirty.tickets.contains_key(&ticket) {
            dirty.bulk = true;
            dirty.tickets.clear();
        } else {
            dirty.tickets.insert(ticket, kind.to_string());
        }
    }

    /// Whether change `seq` of the Project was accounted for already: the feed was read past it, or it happened before the
    /// stream was open. The next one moves the head, so the next catch-up does not tell about it again; a gap leaves the
    /// head behind, and the catch-up reads what is missing.
    fn accounted(&mut self, project: Uuid, seq: i64) -> bool {
        let Some(Some(head)) = self.heads.get_mut(&project) else {
            return false;
        };
        if seq == *head + 1 {
            *head = seq;
            return false;
        }
        seq <= *head
    }

    /// One change of one Ticket, from a notice (`seq` is its place in the Project's feed) or from a row of
    /// the feed (`None`: the caller sets the head afterwards).
    fn on_ticket_change(&mut self, project: Uuid, ticket: Uuid, seq: Option<i64>, kind: &str) {
        if let Some(seq) = seq
            && self.accounted(project, seq)
        {
            return;
        }
        if kind != "ticket.moved_out"
            && let Some(home) = self.home.get_mut(&ticket)
            && *home != project
        {
            *home = project;
            self.heads.entry(project).or_insert(None);
        }
        if is_file_kind(kind) {
            return;
        }
        if is_comment_kind(kind) {
            self.mark(Resource::Comments(ticket));
            return;
        }
        if kind != "ticket.reordered" {
            self.mark(Resource::Ticket(ticket));
        }
        self.mark_list(project, ticket, kind);
    }

    /// What the process broadcast. `me` is the person of the stream.
    pub(crate) fn on_notice(&mut self, notice: &ChangeNotice, me: Uuid) -> Option<Effect> {
        match notice {
            ChangeNotice::Ticket {
                project_id,
                change_seq,
                ticket_id,
                change_kind,
                ..
            } => self.on_ticket_change(*project_id, *ticket_id, Some(*change_seq), change_kind),
            ChangeNotice::Project {
                project_id,
                change_seq,
                ..
            } => {
                if change_seq.is_some_and(|seq| self.accounted(*project_id, seq)) {
                    return None;
                }
                self.mark(Resource::ProjectTickets(*project_id));
                let tickets: Vec<Uuid> = self
                    .home
                    .iter()
                    .filter(|(_, project)| *project == project_id)
                    .map(|(ticket, _)| *ticket)
                    .collect();
                for ticket in tickets {
                    self.mark(Resource::Ticket(ticket));
                }
            }
            ChangeNotice::Access { user_id } if *user_id == me => return Some(Effect::Recheck),
            _ => {}
        }
        None
    }

    /// The receiver fell behind: anything may have happened.
    pub(crate) fn on_lagged(&mut self) {
        for resource in self.subs.clone() {
            self.mark(resource);
        }
    }

    /// The Projects whose feed this stream follows, with the head it has accounted for (`None`: not read yet).
    pub(crate) fn watched(&self) -> Vec<(Uuid, Option<i64>)> {
        let mut projects: BTreeSet<Uuid> = self.home.values().copied().collect();
        for resource in &self.subs {
            if let Resource::ProjectTickets(project) = resource {
                projects.insert(*project);
            }
        }
        projects
            .into_iter()
            .map(|project| (project, self.heads.get(&project).copied().flatten()))
            .collect()
    }

    pub(crate) fn set_head(&mut self, project: Uuid, head: i64) {
        self.heads.insert(project, Some(head));
    }

    /// What a read of the Project change feed after the stream's head, `after`, found.
    pub(crate) fn apply_feed(&mut self, project: Uuid, after: i64, changes: &work::ProjectChanges) {
        if !changes.continues(after) {
            // The feed cannot say what came after: everything of the Project may have changed.
            self.mark(Resource::ProjectTickets(project));
            let tickets: Vec<Uuid> = self
                .home
                .iter()
                .filter(|(_, home)| **home == project)
                .map(|(ticket, _)| *ticket)
                .collect();
            for ticket in tickets {
                self.mark(Resource::Ticket(ticket));
                self.mark(Resource::Comments(ticket));
            }
        } else {
            for change in &changes.changes {
                self.on_ticket_change(project, change.ticket_id, None, &change.change_kind);
            }
        }
        self.set_head(project, changes.head);
    }

    /// The next Resource to tell about, in a fixed order.
    pub(crate) fn pop_dirty(&mut self) -> Option<(Resource, Dirty)> {
        self.dirty.pop_first()
    }

    /// Stops watching `resource` (the person may no longer see it).
    pub(crate) fn remove(&mut self, resource: Resource) {
        self.subs.remove(&resource);
        self.dirty.remove(&resource);
        if let Resource::Ticket(id) | Resource::Comments(id) = resource
            && !self.subs.contains(&Resource::Ticket(id))
            && !self.subs.contains(&Resource::Comments(id))
        {
            self.home.remove(&id);
        }
    }

    pub(crate) fn set_home(&mut self, ticket: Uuid, project: Uuid) {
        if let Some(home) = self.home.get_mut(&ticket)
            && *home != project
        {
            *home = project;
            self.heads.entry(project).or_insert(None);
        }
    }
}

/// The heads of the Project change feeds the stream follows, read after the stream is subscribed to the
/// broadcast: a change up to the head is the client's to read after the acknowledgment, a later one is notified.
async fn read_heads(pool: &sqlx::PgPool, state: &mut State) -> Result<(), penfii_core::CoreError> {
    for (project, head) in state.watched() {
        if head.is_none() {
            let feed = work::project_changes_since(pool, project, i64::MAX, 1).await?;
            state.set_head(project, feed.head);
        }
    }
    Ok(())
}

/// Opens a stream: checks the request, decides what is honoured, and starts the task. An answer that is not a
/// stream (a refusal) is an ordinary reply.
pub(crate) async fn open(
    ctx: &Arc<McpContext>,
    principal: &Principal,
    trace: &crate::Trace,
    id: &Value,
    params: &serde_json::Map<String, Value>,
) -> crate::Reply {
    use crate::Reply;
    if let Err(wait) = ctx.within_rate_limit(principal.grant_id) {
        return Reply::too_many(id, wait).at("policy", None, "rate_limited");
    }
    let invalid = |why: &str, code: &str| {
        Reply::rpc_error(200, id, -32602, why, None).at("input", None, code)
    };
    let requested: Vec<&str> = match params.get("notifications") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Object(filter)) => match filter.get("resourceSubscriptions") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                let texts: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
                if texts.len() != items.len() {
                    return invalid(
                        "notifications.resourceSubscriptions must be a list of URIs",
                        "invalid_filter",
                    );
                }
                texts
            }
            Some(_) => {
                return invalid(
                    "notifications.resourceSubscriptions must be a list of URIs",
                    "invalid_filter",
                );
            }
        },
        Some(_) => return invalid("notifications must be an object", "invalid_filter"),
    };
    let uris: BTreeSet<&str> = requested.iter().copied().collect();
    let limit = ctx.listen.max_uris;
    if uris.len() > limit {
        return Reply::rpc_error(
            200,
            id,
            -32602,
            "Too many resources in one subscription",
            Some(json!({"limit": limit})),
        )
        .at("input", None, "too_many_resources");
    }
    if !uris.is_empty() && !penfii_core::oauth::scopes::grants(&principal.scopes, "ticket:read") {
        return crate::scope_denied(
            ctx,
            principal,
            id,
            &Failure::insufficient_scope(vec!["ticket:read".to_string()]),
        );
    }
    let Ok(slot) = Slot::take(ctx, principal.grant_id) else {
        return Reply::rpc_error(
            429,
            id,
            -32000,
            "Too many open subscriptions",
            Some(json!({"limit": ctx.listen.max_per_grant, "retryAfterSeconds": 60})),
        )
        .at("policy", None, "stream_limit");
    };
    // Subscribed before anything is read: a change committed from here on reaches the stream.
    let notices = ctx.changes.subscribe();
    let ticks = TickSource::new(&ctx.listen);
    let mut honoured: Vec<(Resource, Uuid)> = Vec::new();
    for uri in &uris {
        let Some(resource) = Resource::parse(uri) else {
            continue;
        };
        match resource.readable(ctx, principal).await {
            Ok(project) => honoured.push((resource, project)),
            // Not allowed is "not there": the acknowledgment leaves the URI out, as for one that does not exist.
            Err(failure) if resources::is_denial(&failure) => {}
            Err(failure) => {
                return Reply::rpc_error(200, id, -32603, "Internal error", None).at(
                    "core",
                    None,
                    failure.code,
                );
            }
        }
    }
    let mut state = State::new(honoured.iter().copied());
    if read_heads(&ctx.pool, &mut state).await.is_err() {
        return Reply::rpc_error(200, id, -32603, "Internal error", None).at(
            "core",
            None,
            "db_unavailable",
        );
    }
    let (tx, rx) = mpsc::channel(ctx.listen.buffer.max(2));
    let resources: Vec<Resource> = honoured.iter().map(|(resource, _)| *resource).collect();
    // The first thing a stream carries; the channel is empty, so this cannot wait.
    let _ = tx.try_send(acknowledged(id, &resources));
    tracing::info!(
        target: "penfii::diag",
        request_id = %trace.request_id,
        grant_id = %principal.grant_id,
        event = "stream opened",
        requested = uris.len(),
        honoured = resources.len(),
        "mcp stream"
    );
    let driver = Driver {
        ctx: ctx.clone(),
        principal: principal.clone(),
        id: id.clone(),
        request_id: trace.request_id.clone(),
        state,
        notices,
        ticks,
        drain: ctx.listen.drain.clone(),
        tx,
        _slot: slot,
        opened: Instant::now(),
        sent: 0,
    };
    tokio::spawn(driver.run());
    Reply {
        status: 200,
        body: None,
        challenge: None,
        diag: None,
        stream: Some(ListenStream { rx }),
    }
}

/// Whether the stream's own life is over: the access token ended, or the stream has been open as long as one may be.
pub(crate) fn lifetime_over(
    now: chrono::DateTime<Utc>,
    expires_at: chrono::DateTime<Utc>,
    opened: Instant,
    now_instant: Instant,
    max: Duration,
) -> bool {
    now >= expires_at || now_instant.saturating_duration_since(opened) >= max
}

// ---------------------------------------------------------------------------------------------
// The task
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Close {
    /// The client closed the connection.
    Client,
    /// The token's life (or the longest a stream lives) is over; the stream ends gracefully.
    Expired,
    /// The token, the grant or the account no longer stands.
    Ended,
    /// The process is stopping; the stream ends gracefully.
    Shutdown,
    /// The client did not take what was written for it in time.
    Slow,
    /// A failure of the server: a notice that is not sure to be allowed is not sent.
    Error,
}

impl Close {
    fn as_str(self) -> &'static str {
        match self {
            Self::Client => "client",
            Self::Expired => "expired",
            Self::Ended => "ended",
            Self::Shutdown => "shutdown",
            Self::Slow => "slow",
            Self::Error => "error",
        }
    }

    fn graceful(self) -> bool {
        matches!(self, Self::Expired | Self::Shutdown)
    }
}

enum Verdict {
    /// Tell the client.
    Deliver,
    /// The person may no longer see it: tell the client once (its read answers "not found") and stop watching.
    Gone,
    /// A change the person is not to hear of.
    Skip,
}

/// Writes one frame, waiting for the client at most `stall`.
pub(crate) async fn send_within(
    tx: &mpsc::Sender<Frame>,
    frame: Frame,
    stall: Duration,
) -> Result<(), Close> {
    match tokio::time::timeout(stall, tx.send(frame)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(Close::Client),
        Err(_) => Err(Close::Slow),
    }
}

fn updated(subscription: &Value, uri: &str) -> Frame {
    Frame::Message(json!({
        "jsonrpc": "2.0",
        "method": "notifications/resources/updated",
        "params": {"_meta": {SUBSCRIPTION_ID: subscription}, "uri": uri},
    }))
}

pub(crate) fn acknowledged(subscription: &Value, honoured: &[Resource]) -> Frame {
    Frame::Message(json!({
        "jsonrpc": "2.0",
        "method": "notifications/subscriptions/acknowledged",
        "params": {
            "_meta": {SUBSCRIPTION_ID: subscription},
            "notifications": {
                "resourceSubscriptions": honoured.iter().map(Resource::uri).collect::<Vec<_>>(),
            },
        },
    }))
}

/// The answer to the `subscriptions/listen` request itself: the stream ended on the server's side, as it should.
fn finished(subscription: &Value) -> Frame {
    Frame::Message(json!({
        "jsonrpc": "2.0",
        "id": subscription,
        "result": {"resultType": "complete", "_meta": {SUBSCRIPTION_ID: subscription}},
    }))
}

/// Everything the stream's task needs. Built by `handle` once the subscription is accepted.
pub(crate) struct Driver {
    pub ctx: Arc<McpContext>,
    pub principal: Principal,
    /// The JSON-RPC id of the `subscriptions/listen` request, which names the subscription.
    pub id: Value,
    pub request_id: String,
    pub state: State,
    pub notices: broadcast::Receiver<ChangeNotice>,
    pub ticks: TickSource,
    pub drain: Option<watch::Receiver<bool>>,
    pub tx: mpsc::Sender<Frame>,
    /// Gives its place back when the task ends.
    pub _slot: Slot,
    pub opened: Instant,
    pub sent: u64,
}

/// Where a stream's ticks come from.
pub(crate) enum TickSource {
    Timers {
        keep_alive: tokio::time::Interval,
        recheck: tokio::time::Interval,
    },
    Manual(broadcast::Receiver<Tick>),
}

impl TickSource {
    pub(crate) fn new(tuning: &ListenTuning) -> Self {
        match &tuning.ticks {
            Some(manual) => Self::Manual(manual.0.subscribe()),
            None => {
                let every = |period: Duration| {
                    let mut interval =
                        tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    interval
                };
                Self::Timers {
                    keep_alive: every(tuning.keep_alive.max(Duration::from_millis(1))),
                    recheck: every(tuning.recheck.max(Duration::from_millis(1))),
                }
            }
        }
    }

    async fn next(&mut self) -> Tick {
        match self {
            Self::Timers {
                keep_alive,
                recheck,
            } => tokio::select! {
                _ = keep_alive.tick() => Tick::KeepAlive,
                _ = recheck.tick() => Tick::Recheck,
            },
            Self::Manual(rx) => loop {
                match rx.recv().await {
                    Ok(tick) => return tick,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    // Nobody can send any more: no tick will come.
                    Err(broadcast::error::RecvError::Closed) => std::future::pending().await,
                }
            },
        }
    }
}

async fn drained(drain: &mut Option<watch::Receiver<bool>>) {
    match drain {
        Some(rx) => {
            if rx.wait_for(|stopping| *stopping).await.is_err() {
                std::future::pending::<()>().await;
            }
        }
        None => std::future::pending().await,
    }
}

impl Driver {
    pub(crate) async fn run(mut self) {
        let reason = self.serve().await;
        if reason.graceful() {
            let frame = finished(&self.id);
            let stall = self.ctx.listen.write_stall;
            let _ = send_within(&self.tx, frame, stall).await;
        }
        let elapsed = self.opened.elapsed();
        // One line at close. It names the request, the grant and the reason, and counts what was written;
        // never a URI, a token or what a Resource holds.
        tracing::info!(
            target: "penfii::diag",
            request_id = %self.request_id,
            grant_id = %self.principal.grant_id,
            event = "stream closed",
            reason = reason.as_str(),
            notices = self.sent,
            elapsed_ms = elapsed.as_millis().min(u128::from(u64::MAX)) as u64,
            "mcp stream"
        );
        penfii_core::oauth::policy::log_call(
            &self.ctx.pool,
            penfii_core::oauth::policy::CallLog {
                id: Uuid::new_v4(),
                user_id: self.principal.user_id,
                grant_id: self.principal.grant_id,
                client_pk: self.principal.client_pk,
                tool: "subscriptions_listen",
                operation: "subscriptions.listen",
                risk: penfii_core::oauth::RiskClass::Read,
                workspace_id: None,
                resource_type: None,
                resource_id: None,
                resource_revision: None,
                request_id: &self.request_id,
                outcome: if reason == Close::Error {
                    "error"
                } else {
                    "ok"
                },
                duration_ms: elapsed.as_millis().min(i32::MAX as u128) as i32,
            },
        )
        .await;
    }

    async fn serve(&mut self) -> Close {
        let mut drain = self.drain.take();
        loop {
            let step: Result<(), Close> = tokio::select! {
                biased;
                _ = self.tx.closed() => Err(Close::Client),
                _ = drained(&mut drain) => Err(Close::Shutdown),
                notice = self.notices.recv() => self.on_broadcast(notice).await,
                tick = self.ticks.next() => self.on_tick(tick).await,
            };
            if let Err(reason) = step {
                return reason;
            }
            if let Err(reason) = self.flush().await {
                return reason;
            }
        }
    }

    async fn on_broadcast(
        &mut self,
        notice: Result<ChangeNotice, broadcast::error::RecvError>,
    ) -> Result<(), Close> {
        match notice {
            Ok(notice) => {
                if self.state.on_notice(&notice, self.principal.user_id) == Some(Effect::Recheck) {
                    self.recheck().await?;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => self.state.on_lagged(),
            // The sender lives as long as the process.
            Err(broadcast::error::RecvError::Closed) => return Err(Close::Shutdown),
        }
        Ok(())
    }

    async fn on_tick(&mut self, tick: Tick) -> Result<(), Close> {
        match tick {
            Tick::KeepAlive => {
                let tuning = &self.ctx.listen;
                if lifetime_over(
                    Utc::now(),
                    self.principal.expires_at,
                    self.opened,
                    Instant::now(),
                    tuning.max_lifetime,
                ) {
                    return Err(Close::Expired);
                }
                send_within(&self.tx, Frame::KeepAlive, tuning.write_stall).await
            }
            Tick::Recheck => {
                if lifetime_over(
                    Utc::now(),
                    self.principal.expires_at,
                    self.opened,
                    Instant::now(),
                    self.ctx.listen.max_lifetime,
                ) {
                    return Err(Close::Expired);
                }
                self.recheck().await?;
                self.catch_up().await
            }
        }
    }

    /// Whether the token and the person's access still stand; a Resource the person may no longer see is told
    /// about once and dropped.
    async fn recheck(&mut self) -> Result<(), Close> {
        self.token_stands().await?;
        for resource in self.state.resources() {
            match self
                .verdict(
                    resource,
                    &Dirty {
                        bulk: true,
                        ..Dirty::default()
                    },
                )
                .await?
            {
                Verdict::Gone => self.gone(resource).await?,
                Verdict::Deliver | Verdict::Skip => {}
            }
        }
        Ok(())
    }

    /// Whether the token, its grant and the person's account still stand: a revoked grant, an expired token or
    /// a disabled account ends the stream. Asked before each notice is written, and by every recheck (which
    /// also ends a stream that has nothing to say). Asked of the database, not of a notice, so it holds whichever
    /// process made the change, and a failed question closes the stream rather than guesses.
    async fn token_stands(&self) -> Result<(), Close> {
        match penfii_core::oauth::server::token_still_valid(&self.ctx.pool, self.principal.token_id)
            .await
        {
            Ok(true) => Ok(()),
            Ok(false) => Err(Close::Ended),
            Err(_) => Err(Close::Error),
        }
    }

    /// Reads what the Project change feeds hold after the head this stream has accounted for: a notice the
    /// broadcast did not carry (a change committed just before the process stopped, a change made through
    /// another instance).
    async fn catch_up(&mut self) -> Result<(), Close> {
        for (project, head) in self.state.watched() {
            let after = head.unwrap_or(i64::MAX);
            let feed = work::project_changes_since(&self.ctx.pool, project, after, CATCH_UP_ROWS)
                .await
                .map_err(|_| Close::Error)?;
            if head.is_none() {
                // First look at this Project: from here on, not what is past.
                self.state.set_head(project, feed.head);
            } else if feed.head != after {
                self.state.apply_feed(project, after, &feed);
            }
        }
        Ok(())
    }

    /// Whether the person may be told that `resource` changed, asked of Core right before the write.
    async fn verdict(&mut self, resource: Resource, dirty: &Dirty) -> Result<Verdict, Close> {
        let ctx = self.ctx.clone();
        let principal = &self.principal;
        let user = principal.user_id;
        match resource.authorize(&ctx, principal).await {
            Ok(_) => {}
            Err(failure) => return Self::judged(&failure),
        }
        match resource {
            Resource::Ticket(ticket) | Resource::Comments(ticket) => {
                match work::ticket_announceable(&ctx.pool, user, ticket).await {
                    Ok(Some(project)) => {
                        self.state.set_home(ticket, project);
                        Ok(Verdict::Deliver)
                    }
                    Ok(None) => Ok(Verdict::Gone),
                    Err(error) => Self::judged(&Failure::from(error)),
                }
            }
            Resource::ProjectTickets(project) => {
                match work::project_readable(&ctx.pool, project, user).await {
                    Ok(()) => {}
                    Err(error) => return Self::judged(&Failure::from(error)),
                }
                if dirty.bulk {
                    return Ok(Verdict::Deliver);
                }
                for (ticket, kind) in &dirty.tickets {
                    match work::ticket_change_visible(&ctx.pool, project, *ticket, kind, user).await
                    {
                        Ok(true) => return Ok(Verdict::Deliver),
                        Ok(false) => {}
                        Err(error) => {
                            if matches!(Self::judged(&Failure::from(error))?, Verdict::Gone) {
                                return Ok(Verdict::Gone);
                            }
                        }
                    }
                }
                Ok(Verdict::Skip)
            }
        }
    }

    /// A refusal of the person's right to see something is a verdict; any other failure is not, and the
    /// stream closes rather than guess.
    fn judged(failure: &Failure) -> Result<Verdict, Close> {
        if resources::is_denial(failure) {
            Ok(Verdict::Gone)
        } else {
            Err(Close::Error)
        }
    }

    async fn gone(&mut self, resource: Resource) -> Result<(), Close> {
        self.state.remove(resource);
        self.write(resource).await
    }

    /// The one place a notice is written, whether the Resource changed or is gone. The token is asked about
    /// right before each write, so a grant that is revoked, a token that runs out or an account that is
    /// disabled stops the very next notice, however many are waiting. Only the instant between this question
    /// and the write is open, as it is for any request.
    async fn write(&mut self, resource: Resource) -> Result<(), Close> {
        self.token_stands().await?;
        let frame = updated(&self.id, &resource.uri());
        send_within(&self.tx, frame, self.ctx.listen.write_stall).await?;
        self.sent += 1;
        if let Some(steps) = &self.ctx.listen.steps {
            steps.after_write().await;
        }
        Ok(())
    }

    /// Tells the client about every dirty Resource the person may still hear of. The token is checked by
    /// [`Driver::write`], before each notice.
    async fn flush(&mut self) -> Result<(), Close> {
        while let Some((resource, dirty)) = self.state.pop_dirty() {
            match self.verdict(resource, &dirty).await? {
                Verdict::Deliver => self.write(resource).await?,
                Verdict::Gone => self.gone(resource).await?,
                Verdict::Skip => {}
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use penfii_core::work::{ProjectChange, ProjectChanges};

    fn notice(project: Uuid, ticket: Uuid, seq: i64, kind: &str) -> ChangeNotice {
        ChangeNotice::Ticket {
            project_id: project,
            change_seq: seq,
            ticket_id: ticket,
            ticket_revision_no: 1,
            change_kind: kind.into(),
            write_id: None,
            shown_in: Default::default(),
        }
    }

    fn drain(state: &mut State) -> Vec<(Resource, Dirty)> {
        std::iter::from_fn(|| state.pop_dirty()).collect()
    }

    fn all_three(project: Uuid, ticket: Uuid) -> State {
        State::new([
            (Resource::Ticket(ticket), project),
            (Resource::Comments(ticket), project),
            (Resource::ProjectTickets(project), project),
        ])
    }

    #[test]
    fn a_comment_touches_the_comments_and_nothing_else() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for kind in [
            "ticket.commented",
            "ticket.comment_edited",
            "ticket.comment_deleted",
        ] {
            let mut state = all_three(project, ticket);
            state.on_notice(&notice(project, ticket, 1, kind), me);
            let dirty = drain(&mut state);
            assert_eq!(dirty.len(), 1, "{kind}");
            assert_eq!(dirty[0].0, Resource::Comments(ticket), "{kind}");
        }
    }

    #[test]
    fn a_change_of_the_ticket_touches_the_ticket_and_the_list_but_not_the_comments() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for kind in [
            "ticket.status_changed",
            "ticket.updated",
            "ticket.assigned",
            "ticket.archived",
            "ticket.trashed",
            "ticket.moved_out",
            "ticket.created",
        ] {
            let mut state = all_three(project, ticket);
            state.on_notice(&notice(project, ticket, 1, kind), me);
            let dirty = drain(&mut state);
            let touched: Vec<Resource> = dirty.iter().map(|(r, _)| *r).collect();
            assert_eq!(
                touched,
                vec![Resource::Ticket(ticket), Resource::ProjectTickets(project)],
                "{kind}"
            );
            let list = &dirty[1].1;
            assert!(!list.bulk, "{kind}: a list names the Ticket that changed");
            assert_eq!(list.tickets.get(&ticket).map(String::as_str), Some(kind));
        }
    }

    #[test]
    fn an_unrelated_ticket_or_project_is_silent() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = State::new([
            (Resource::Ticket(ticket), project),
            (Resource::Comments(ticket), project),
        ]);
        // Another Ticket of the same Project: not watched, and a Project is not watched through a Ticket of it.
        state.on_notice(&notice(project, Uuid::new_v4(), 1, "ticket.updated"), me);
        state.on_notice(&notice(project, Uuid::new_v4(), 2, "ticket.commented"), me);
        assert!(drain(&mut state).is_empty());
        for other in [
            ChangeNotice::Inbox { user_id: me },
            ChangeNotice::Space { user_id: me },
            ChangeNotice::Session { user_id: me },
            ChangeNotice::Doc {
                page_id: Uuid::new_v4(),
            },
            ChangeNotice::Access {
                user_id: Uuid::new_v4(),
            },
        ] {
            assert_eq!(state.on_notice(&other, me), None);
        }
        assert!(drain(&mut state).is_empty());
    }

    #[test]
    fn a_reorder_touches_the_list_only_and_a_body_file_nothing() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = all_three(project, ticket);
        state.on_notice(&notice(project, ticket, 1, "ticket.reordered"), me);
        let touched: Vec<Resource> = drain(&mut state).iter().map(|(r, _)| *r).collect();
        assert_eq!(touched, vec![Resource::ProjectTickets(project)]);
        for kind in ["ticket.file_attached", "ticket.file_detached"] {
            state.on_notice(&notice(project, ticket, 2, kind), me);
        }
        assert!(drain(&mut state).is_empty());
    }

    #[test]
    fn a_bulk_change_of_a_project_touches_its_list_and_its_tickets() {
        let (project, other, ticket, elsewhere, me) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let mut state = State::new([
            (Resource::Ticket(ticket), project),
            (Resource::Ticket(elsewhere), other),
            (Resource::ProjectTickets(project), project),
        ]);
        state.on_notice(
            &ChangeNotice::Project {
                project_id: project,
                change_seq: None,
                write_id: None,
            },
            me,
        );
        let dirty = drain(&mut state);
        let touched: Vec<Resource> = dirty.iter().map(|(r, _)| *r).collect();
        assert_eq!(
            touched,
            vec![Resource::Ticket(ticket), Resource::ProjectTickets(project)]
        );
        assert!(dirty.iter().all(|(_, d)| d.bulk));
    }

    #[test]
    fn many_changes_before_the_writer_is_ready_are_one_entry_per_resource() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = all_three(project, ticket);
        for seq in 1..=1000 {
            state.on_notice(&notice(project, ticket, seq, "ticket.updated"), me);
            state.on_notice(&notice(project, ticket, 2000 + seq, "ticket.commented"), me);
        }
        // Three Resources, however many events: a slow client costs the number of URIs, not of events.
        assert_eq!(drain(&mut state).len(), 3);
    }

    #[test]
    fn a_list_that_is_told_of_too_many_tickets_falls_back_to_the_bulk_check() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = State::new([(Resource::ProjectTickets(project), project)]);
        for _ in 0..=TRIGGERS_PER_LIST {
            state.on_notice(&notice(project, Uuid::new_v4(), 5, "ticket.updated"), me);
        }
        let dirty = drain(&mut state);
        assert_eq!(dirty.len(), 1);
        assert!(dirty[0].1.bulk);
        assert!(dirty[0].1.tickets.is_empty());
        let _ = ticket;
    }

    #[test]
    fn a_lagged_receiver_makes_everything_dirty() {
        let (project, ticket) = (Uuid::new_v4(), Uuid::new_v4());
        let mut state = all_three(project, ticket);
        state.on_lagged();
        let dirty = drain(&mut state);
        assert_eq!(dirty.len(), 3);
        assert!(dirty.iter().all(|(_, d)| d.bulk));
    }

    #[test]
    fn only_my_own_access_change_asks_for_a_recheck() {
        let (project, ticket, me, other) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let mut state = all_three(project, ticket);
        assert_eq!(
            state.on_notice(&ChangeNotice::Access { user_id: me }, me),
            Some(Effect::Recheck)
        );
        assert_eq!(
            state.on_notice(&ChangeNotice::Access { user_id: other }, me),
            None
        );
    }

    #[test]
    fn the_head_follows_the_next_change_and_a_known_change_is_not_told_again() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = State::new([(Resource::Ticket(ticket), project)]);
        // Before the first look at the feed nothing is known: the notice is taken as it is.
        state.on_notice(&notice(project, ticket, 8, "ticket.updated"), me);
        assert_eq!(drain(&mut state).len(), 1);
        state.set_head(project, 10);
        // At or before the head: already accounted for.
        state.on_notice(&notice(project, ticket, 10, "ticket.updated"), me);
        state.on_notice(&notice(project, ticket, 3, "ticket.updated"), me);
        assert!(drain(&mut state).is_empty());
        // The next one is told and moves the head, so that the catch-up does not read it again.
        state.on_notice(&notice(project, ticket, 11, "ticket.updated"), me);
        assert_eq!(drain(&mut state).len(), 1);
        assert_eq!(state.watched(), vec![(project, Some(11))]);
        // A gap: told, but the head stays so the missing one is read.
        state.on_notice(&notice(project, ticket, 13, "ticket.updated"), me);
        assert_eq!(drain(&mut state).len(), 1);
        assert_eq!(state.watched(), vec![(project, Some(11))]);
    }

    #[test]
    fn the_feed_catch_up_maps_rows_like_notices_and_moves_the_head() {
        let (project, ticket, other_ticket) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = all_three(project, ticket);
        state.set_head(project, 4);
        let feed = work::ProjectChanges {
            head: 7,
            floor: 0,
            changes: vec![
                ProjectChange {
                    change_seq: 5,
                    ticket_id: ticket,
                    ticket_revision_no: 2,
                    change_kind: "ticket.commented".into(),
                },
                ProjectChange {
                    change_seq: 6,
                    ticket_id: other_ticket,
                    ticket_revision_no: 3,
                    change_kind: "ticket.status_changed".into(),
                },
                ProjectChange {
                    change_seq: 7,
                    ticket_id: other_ticket,
                    ticket_revision_no: 4,
                    change_kind: "ticket.file_attached".into(),
                },
            ],
            truncated: false,
        };
        state.apply_feed(project, 4, &feed);
        let dirty = drain(&mut state);
        let touched: Vec<Resource> = dirty.iter().map(|(r, _)| *r).collect();
        assert_eq!(
            touched,
            vec![
                Resource::Comments(ticket),
                Resource::ProjectTickets(project)
            ]
        );
        assert_eq!(state.watched(), vec![(project, Some(7))]);
        // A feed that is too long to replay makes the whole Project dirty.
        let long = ProjectChanges {
            head: 900,
            floor: 0,
            changes: vec![],
            truncated: true,
        };
        state.apply_feed(project, 7, &long);
        assert_eq!(drain(&mut state).len(), 3);
        assert_eq!(state.watched(), vec![(project, Some(900))]);
    }

    /// PFI-294: a floor above the stream's head (rows were deleted, or a backup was restored) and a feed behind it.
    #[test]
    fn a_feed_that_does_not_continue_from_the_head_makes_everything_dirty_once() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for (head, floor) in [(13, 13), (15, 13), (9, 0)] {
            let mut state = all_three(project, ticket);
            state.set_head(project, 12);
            let feed = work::ProjectChanges {
                head,
                floor,
                changes: vec![],
                truncated: false,
            };
            state.apply_feed(project, 12, &feed);
            assert_eq!(drain(&mut state).len(), 3, "head {head}, floor {floor}");
            assert_eq!(state.watched(), vec![(project, Some(head))]);
            // The notice of what the feed was already read for.
            let late = ChangeNotice::Project {
                project_id: project,
                change_seq: Some(head),
                write_id: None,
            };
            state.on_notice(&late, me);
            assert!(drain(&mut state).is_empty());
        }
    }

    #[test]
    fn a_ticket_that_moves_to_another_project_is_followed_there() {
        let (old, new, ticket, me) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let mut state = State::new([(Resource::Ticket(ticket), old)]);
        state.on_notice(&notice(new, ticket, 1, "ticket.project_moved"), me);
        let watched: Vec<Uuid> = state.watched().into_iter().map(|(p, _)| p).collect();
        assert_eq!(watched, vec![new]);
        // The row the old Project keeps about the move does not move the Ticket back.
        state.on_notice(&notice(old, ticket, 9, "ticket.moved_out"), me);
        let watched: Vec<Uuid> = state.watched().into_iter().map(|(p, _)| p).collect();
        assert_eq!(watched, vec![new]);
    }

    #[test]
    fn a_dropped_resource_is_not_watched_or_told_again() {
        let (project, ticket, me) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut state = all_three(project, ticket);
        state.remove(Resource::Ticket(ticket));
        state.remove(Resource::Comments(ticket));
        state.on_notice(&notice(project, ticket, 1, "ticket.updated"), me);
        let touched: Vec<Resource> = drain(&mut state).iter().map(|(r, _)| *r).collect();
        assert_eq!(touched, vec![Resource::ProjectTickets(project)]);
        assert_eq!(state.resources(), vec![Resource::ProjectTickets(project)]);
    }

    #[test]
    fn a_stream_lives_as_long_as_its_token_and_no_longer_than_the_limit() {
        let now = Utc::now();
        let opened = Instant::now();
        let hour = Duration::from_secs(3600);
        let later = opened + Duration::from_secs(10);
        assert!(!lifetime_over(
            now,
            now + chrono::Duration::minutes(5),
            opened,
            later,
            hour
        ));
        assert!(lifetime_over(now, now, opened, later, hour));
        assert!(lifetime_over(
            now,
            now - chrono::Duration::seconds(1),
            opened,
            later,
            hour
        ));
        assert!(lifetime_over(
            now,
            now + chrono::Duration::hours(5),
            opened,
            opened + hour,
            hour
        ));
    }

    #[test]
    fn frames_are_server_sent_events() {
        let text = Frame::Message(json!({"a": 1})).to_sse();
        assert_eq!(text, "event: message\ndata: {\"a\":1}\n\n");
        assert!(Frame::KeepAlive.to_sse().starts_with(':'));
        // No event id and no retry: a stream is not resumable.
        assert!(!text.contains("id:") && !text.contains("retry:"));
    }

    #[test]
    fn the_acknowledgment_names_the_subscription_and_what_was_honoured() {
        let id = Uuid::new_v4();
        let Frame::Message(value) = acknowledged(&json!(7), &[Resource::Ticket(id)]) else {
            panic!("a message")
        };
        assert_eq!(value["method"], "notifications/subscriptions/acknowledged");
        assert_eq!(value["params"]["_meta"][SUBSCRIPTION_ID], 7);
        assert_eq!(
            value["params"]["notifications"]["resourceSubscriptions"],
            json!([format!("penfii://tickets/{id}")])
        );
        assert!(value.get("id").is_none(), "a notification has no id");
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_does_not_read_is_cut_off_after_the_stall() {
        let (tx, mut rx) = mpsc::channel(1);
        let stall = Duration::from_secs(30);
        send_within(&tx, Frame::KeepAlive, stall).await.unwrap();
        // The buffer is full and nobody reads: the write waits for the stall and then gives up.
        assert_eq!(
            send_within(&tx, Frame::KeepAlive, stall).await.unwrap_err(),
            Close::Slow
        );
        // A client that reads is served.
        assert!(rx.recv().await.is_some());
        send_within(&tx, Frame::KeepAlive, stall).await.unwrap();
        // A client that went away is not a stall.
        drop(rx);
        assert_eq!(
            send_within(&tx, Frame::KeepAlive, stall).await.unwrap_err(),
            Close::Client
        );
    }
}
