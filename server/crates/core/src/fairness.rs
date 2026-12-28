//! How many requests of one person are served at once (PFI-230). One person's flood of heavy reads must not slow
//! everyone else, so past the limit a request waits its turn; only a queue that is full or too slow is refused.
//! The count is per process and covers every session and MCP connection of the person.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::CoreError;

pub const DEFAULT_USER_CONCURRENCY: usize = 8;
pub const MAX_USER_CONCURRENCY: usize = 256;
/// Requests of one person that may wait for a turn.
const WAITING: usize = 128;
/// How long a request waits for its turn.
const WAIT: Duration = Duration::from_secs(10);
/// Idle people are forgotten once the map holds this many.
const SWEEP_AT: usize = 1024;

struct Gate {
    running: Arc<Semaphore>,
    waiting: AtomicUsize,
}

/// A request's turn; dropping it lets the next one of the same person run.
pub struct Turn {
    _gate: Arc<Gate>,
    _permit: OwnedSemaphorePermit,
}

pub struct UserGates {
    limit: usize,
    gates: Mutex<HashMap<Uuid, Arc<Gate>>>,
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
                })
            })
            .clone()
    }

    /// How many of the person's requests wait for a turn.
    pub fn waiting(&self, user: Uuid) -> usize {
        self.gate(user).waiting.load(Ordering::SeqCst)
    }

    /// The person's turn, in the order of asking. `None` while there is no limit.
    pub async fn enter(&self, user: Uuid) -> Result<Option<Turn>, CoreError> {
        if self.limit == 0 {
            return Ok(None);
        }
        let gate = self.gate(user);
        let permit = match gate.running.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                let before = gate.waiting.fetch_add(1, Ordering::SeqCst);
                let _place = Waiting(&gate.waiting);
                if before >= WAITING {
                    return Err(busy());
                }
                match tokio::time::timeout(WAIT, gate.running.clone().acquire_owned()).await {
                    Ok(Ok(permit)) => permit,
                    _ => return Err(busy()),
                }
            }
        };
        Ok(Some(Turn {
            _gate: gate,
            _permit: permit,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    async fn turns(gates: &UserGates, user: Uuid, count: usize) -> Vec<Turn> {
        let mut held = Vec::new();
        for _ in 0..count {
            held.push(gates.enter(user).await.unwrap().unwrap());
        }
        held
    }

    #[tokio::test]
    async fn the_request_past_the_limit_runs_when_one_ends_and_only_its_own_person_waits() {
        let gates = UserGates::new(DEFAULT_USER_CONCURRENCY);
        let (flood, other) = (Uuid::new_v4(), Uuid::new_v4());
        let mut held = turns(&gates, flood, DEFAULT_USER_CONCURRENCY).await;
        let mut next = Box::pin(gates.enter(flood));
        assert!((&mut next).now_or_never().is_none());
        assert_eq!(gates.waiting(flood), 1);
        assert!(
            gates
                .enter(other)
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
        let mut queue: Vec<_> = (0..WAITING).map(|_| Box::pin(gates.enter(user))).collect();
        for waiting in &mut queue {
            assert!(waiting.now_or_never().is_none());
        }
        assert!(matches!(
            gates.enter(user).now_or_never(),
            Some(Err(CoreError::RateLimited {
                retry_after_seconds: 1
            }))
        ));
        drop(queue);
        assert_eq!(gates.waiting(user), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_that_does_not_come_is_refused() {
        let gates = UserGates::new(1);
        let user = Uuid::new_v4();
        let _held = turns(&gates, user, 1).await;
        let started = tokio::time::Instant::now();
        assert!(gates.enter(user).await.is_err());
        assert_eq!(started.elapsed(), WAIT);
    }

    #[tokio::test]
    async fn zero_means_no_limit() {
        let gates = UserGates::new(0);
        assert!(gates.enter(Uuid::new_v4()).await.unwrap().is_none());
    }
}
