//! How many requests of one person are served at once (PFI-230). One person's flood of heavy reads must not slow
//! everyone else, so past the limit a request waits its turn; only a queue that is full or too slow is refused.
//! The count is per process and covers every session and MCP connection of the person.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use uuid::Uuid;

use crate::CoreError;
use crate::metrics::{Counter, Histogram, Page};

pub const DEFAULT_USER_CONCURRENCY: usize = 8;
pub const MAX_USER_CONCURRENCY: usize = 256;
/// Requests of one person that may wait for a turn.
const WAITING: usize = 128;
/// How long a request waits for its turn.
const WAIT: Duration = Duration::from_secs(10);
/// Idle people are forgotten once the map holds this many.
const SWEEP_AT: usize = 1024;

/// Where a request came in: the web API, which scripts with a session use too, or the MCP gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Surface {
    Web,
    Mcp,
}

struct Gate {
    running: Arc<Semaphore>,
    waiting: AtomicUsize,
    /// How many of the turns that are held belong to MCP requests.
    mcp: AtomicUsize,
}

/// A request's turn; dropping it lets the next one of the same person run.
pub struct Turn {
    gate: Arc<Gate>,
    surface: Surface,
    _permit: OwnedSemaphorePermit,
}

impl Drop for Turn {
    // Before the permit is given back: whoever gets it next does not count this one.
    fn drop(&mut self) {
        if self.surface == Surface::Mcp {
            self.gate.mcp.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// What became of the requests that did not get their turn at once.
#[derive(Debug, Default)]
struct Waits {
    waited: Counter,
    /// Those of them that got none.
    refused: Counter,
    seconds: Histogram,
}

pub struct UserGates {
    limit: usize,
    gates: Mutex<HashMap<Uuid, Arc<Gate>>>,
    web: Waits,
    mcp: Waits,
    web_behind_mcp: Counter,
}

/// Leaves the queue however the wait ends, also when the client goes away.
struct Waiting<'a>(&'a AtomicUsize);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn busy() -> CoreError {
    CoreError::RateLimited {
        retry_after_seconds: 1,
    }
}

impl UserGates {
    /// `limit` requests of one person run at once; 0: no limit.
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            gates: Mutex::default(),
            web: Waits::default(),
            mcp: Waits::default(),
            web_behind_mcp: Counter::default(),
        }
    }

    fn gate(&self, user: Uuid) -> Arc<Gate> {
        let mut gates = self.gates.lock().unwrap_or_else(|e| e.into_inner());
        if gates.len() >= SWEEP_AT {
            // A turn and a waiting request both hold their gate.
            gates.retain(|_, gate| Arc::strong_count(gate) > 1);
        }
        gates
            .entry(user)
            .or_insert_with(|| {
                Arc::new(Gate {
                    running: Arc::new(Semaphore::new(self.limit)),
                    waiting: AtomicUsize::new(0),
                    mcp: AtomicUsize::new(0),
                })
            })
            .clone()
    }

    /// How many of the person's requests wait for a turn.
    pub fn waiting(&self, user: Uuid) -> usize {
        self.gate(user).waiting.load(Ordering::SeqCst)
    }

    /// The person's turn, in the order of asking. `None` while there is no limit.
    pub async fn enter(&self, user: Uuid, surface: Surface) -> Result<Option<Turn>, CoreError> {
        if self.limit == 0 {
            return Ok(None);
        }
        let gate = self.gate(user);
        let permit = match gate.running.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                let waits = match surface {
                    Surface::Web => &self.web,
                    Surface::Mcp => &self.mcp,
                };
                waits.waited.one();
                if surface == Surface::Web && gate.mcp.load(Ordering::SeqCst) > 0 {
                    self.web_behind_mcp.one();
                }
                let started = Instant::now();
                let permit = Self::wait(&gate).await;
                waits.seconds.record(started.elapsed());
                if permit.is_err() {
                    waits.refused.one();
                }
                permit?
            }
        };
        if surface == Surface::Mcp {
            gate.mcp.fetch_add(1, Ordering::SeqCst);
        }
        Ok(Some(Turn {
            gate,
            surface,
            _permit: permit,
        }))
    }

    async fn wait(gate: &Gate) -> Result<OwnedSemaphorePermit, CoreError> {
        let before = gate.waiting.fetch_add(1, Ordering::SeqCst);
        let _place = Waiting(&gate.waiting);
        if before >= WAITING {
            return Err(busy());
        }
        match tokio::time::timeout(WAIT, gate.running.clone().acquire_owned()).await {
            Ok(Ok(permit)) => Ok(permit),
            _ => Err(busy()),
        }
    }

    pub fn write(&self, page: &mut Page) {
        for (surface, waits) in [("web", &self.web), ("mcp", &self.mcp)] {
            let labels = [("surface", surface)];
            page.counter("request_turns_waited_total", &labels, waits.waited.get());
            page.counter("request_turns_refused_total", &labels, waits.refused.get());
            page.histogram("request_turns_wait_seconds", &labels, &waits.seconds);
        }
        page.counter(
            "request_turns_web_waited_behind_mcp_total",
            &[],
            self.web_behind_mcp.get(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    async fn turns(gates: &UserGates, user: Uuid, count: usize) -> Vec<Turn> {
        let mut held = Vec::new();
        for _ in 0..count {
            held.push(gates.enter(user, Surface::Web).await.unwrap().unwrap());
        }
        held
    }

    #[tokio::test]
    async fn the_request_past_the_limit_runs_when_one_ends_and_only_its_own_person_waits() {
        let gates = UserGates::new(DEFAULT_USER_CONCURRENCY);
        let (flood, other) = (Uuid::new_v4(), Uuid::new_v4());
        let mut held = turns(&gates, flood, DEFAULT_USER_CONCURRENCY).await;
        let mut next = Box::pin(gates.enter(flood, Surface::Web));
        assert!((&mut next).now_or_never().is_none());
        assert_eq!(gates.waiting(flood), 1);
        assert!(
            gates
                .enter(other, Surface::Web)
                .now_or_never()
                .unwrap()
                .unwrap()
                .is_some()
        );
        held.pop();
        assert!(next.now_or_never().unwrap().unwrap().is_some());
        assert_eq!(gates.waiting(flood), 0);
    }

    #[tokio::test]
    async fn a_full_queue_refuses_and_a_request_that_goes_away_leaves_it() {
        let gates = UserGates::new(DEFAULT_USER_CONCURRENCY);
        let user = Uuid::new_v4();
        let _held = turns(&gates, user, DEFAULT_USER_CONCURRENCY).await;
        let mut queue: Vec<_> = (0..WAITING)
            .map(|_| Box::pin(gates.enter(user, Surface::Web)))
            .collect();
        for waiting in &mut queue {
            assert!(waiting.now_or_never().is_none());
        }
        assert!(matches!(
            gates.enter(user, Surface::Web).now_or_never(),
            Some(Err(CoreError::RateLimited {
                retry_after_seconds: 1
            }))
        ));
        let full = WAITING as u64 + 1;
        assert_eq!((gates.web.waited.get(), gates.web.refused.get()), (full, 1));
        drop(queue);
        assert_eq!(gates.waiting(user), 0);
        // Those that went away were not refused.
        assert_eq!(gates.web.refused.get(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_that_does_not_come_is_refused() {
        let gates = UserGates::new(1);
        let user = Uuid::new_v4();
        let _held = turns(&gates, user, 1).await;
        let started = tokio::time::Instant::now();
        assert!(gates.enter(user, Surface::Web).await.is_err());
        assert_eq!(started.elapsed(), WAIT);
        assert_eq!((gates.web.waited.get(), gates.web.refused.get()), (1, 1));
        assert_eq!(gates.web.seconds.count(), 1);
    }

    /// A web request that begins to wait counts as "behind MCP" when an MCP request holds one of the person's turns at
    /// that moment: not one that has ended, not one that itself still waits, not another person's.
    #[tokio::test]
    async fn a_web_request_waits_behind_mcp_only_while_an_mcp_request_holds_a_turn() {
        let gates = UserGates::new(2);
        let (user, other) = (Uuid::new_v4(), Uuid::new_v4());
        let behind = || gates.web_behind_mcp.get();
        let _others = gates.enter(other, Surface::Mcp).await.unwrap();
        let app = gates.enter(user, Surface::Mcp).await.unwrap();
        let web = gates.enter(user, Surface::Web).await.unwrap();

        let mut first = Box::pin(gates.enter(user, Surface::Web));
        assert!((&mut first).now_or_never().is_none());
        assert_eq!(behind(), 1);
        // An MCP request that waits behind MCP is no web request.
        let mut second = Box::pin(gates.enter(user, Surface::Mcp));
        assert!((&mut second).now_or_never().is_none());
        assert_eq!((behind(), gates.mcp.waited.get()), (1, 1));

        drop(app);
        let first = first.now_or_never().unwrap().unwrap();
        // Two web requests hold the turns, and an MCP request waits.
        assert!(gates.enter(user, Surface::Web).now_or_never().is_none());
        assert_eq!((behind(), gates.web.waited.get()), (1, 2));

        drop((web, first));
        let _app = second.now_or_never().unwrap().unwrap();
        let _web = gates.enter(user, Surface::Web).await.unwrap();
        assert!(gates.enter(user, Surface::Web).now_or_never().is_none());
        assert_eq!((behind(), gates.web.waited.get()), (2, 3));
    }

    #[tokio::test]
    async fn zero_means_no_limit() {
        let gates = UserGates::new(0);
        assert!(
            gates
                .enter(Uuid::new_v4(), Surface::Web)
                .await
                .unwrap()
                .is_none()
        );
    }
}
