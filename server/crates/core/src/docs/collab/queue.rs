//! What the co-editing queues may hold.
//!
//! The channels between sockets and rooms are unbounded `mpsc` channels, so that a stop, a
//! revocation or a notification from a request never waits for room in a queue. Their size is
//! held by the senders instead:
//!
//! - document and cursor frames are charged in bytes to a [`Budget`] (one per room for what
//!   waits for the room, one per connection and direction), and a frame that does not fit closes
//!   its socket with "try again later" (1013): the client reconnects and the sync exchange sends
//!   again whatever the server did not take;
//! - notifications from requests (permissions changed, page deleted, title or comments changed)
//!   are [`Signals`]: flags that coalesce, with at most one wake-up command in the channel;
//! - the other commands (join, leave, stop, stats) are one per connection or are awaited by
//!   their sender.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Bytes counted for every queued frame on top of its payload: the command, the channel slot
/// and the buffer header. It keeps a flood of tiny frames within the budget too.
pub(super) const FRAME_OVERHEAD: usize = 128;

/// A byte budget of one queue.
#[derive(Debug)]
pub(super) struct Budget {
    queued: AtomicUsize,
    peak: AtomicUsize,
    limit: usize,
}

impl Budget {
    pub(super) fn new(limit: u64) -> Self {
        Self {
            queued: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
        }
    }

    /// Takes `cost` bytes if they fit. An empty queue always takes one frame, so a single frame
    /// larger than the budget (the answer to a sync request can be the whole page) still goes
    /// through; the queue then holds at most that one frame.
    pub(super) fn try_take(&self, cost: usize) -> bool {
        let taken = self
            .queued
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |queued| {
                (queued == 0 || queued.saturating_add(cost) <= self.limit)
                    .then(|| queued.saturating_add(cost))
            });
        match taken {
            Ok(before) => {
                self.peak
                    .fetch_max(before.saturating_add(cost), Ordering::SeqCst);
                true
            }
            Err(_) => false,
        }
    }

    pub(super) fn give_back(&self, cost: usize) {
        let _ = self
            .queued
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |queued| {
                Some(queued.saturating_sub(cost))
            });
    }

    pub(super) fn queued(&self) -> usize {
        self.queued.load(Ordering::SeqCst)
    }

    /// The most this queue has held.
    pub(super) fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }

    pub(super) fn limit(&self) -> usize {
        self.limit
    }
}

/// Bytes a queued frame holds in its budgets; they are given back when the frame is dropped,
/// handled or not.
#[derive(Debug)]
pub(super) struct Charge {
    budgets: [Arc<Budget>; 2],
    cost: usize,
}

impl Charge {
    pub(super) fn new(budgets: [Arc<Budget>; 2], cost: usize) -> Self {
        Self { budgets, cost }
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        for budget in &self.budgets {
            budget.give_back(self.cost);
        }
    }
}

/// Notifications for a room that coalesce: setting one twice before the room looks is the same
/// as setting it once.
#[derive(Debug, Default)]
pub(super) struct Signals {
    /// A wake-up command is in the room's channel.
    queued: AtomicBool,
    pub(super) recheck: AtomicBool,
    pub(super) deleted: AtomicBool,
    pub(super) comments: AtomicBool,
    pub(super) title: Mutex<Option<String>>,
}

impl Signals {
    /// Whether the caller must send a wake-up: true only for the first signal since the room
    /// last looked.
    pub(super) fn needs_wake(&self) -> bool {
        !self.queued.swap(true, Ordering::SeqCst)
    }

    /// The room is about to read the flags; a signal set from now on sends a new wake-up.
    pub(super) fn woken(&self) {
        self.queued.store(false, Ordering::SeqCst);
    }

    pub(super) fn take(flag: &AtomicBool) -> bool {
        flag.swap(false, Ordering::SeqCst)
    }

    pub(super) fn take_title(&self) -> Option<String> {
        self.title.lock().ok().and_then(|mut title| title.take())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_budget_holds_its_limit_but_always_takes_one_frame() {
        let budget = Budget::new(100);
        assert!(budget.try_take(60));
        assert!(budget.try_take(40));
        assert!(!budget.try_take(1), "full");
        budget.give_back(60);
        assert!(!budget.try_take(61));
        assert!(budget.try_take(60));
        budget.give_back(100);
        assert_eq!(budget.queued(), 0);
        assert!(budget.try_take(500), "an empty queue takes one large frame");
        assert!(!budget.try_take(1), "and nothing after it");
        budget.give_back(500);
        assert_eq!(budget.queued(), 0);
        assert_eq!(budget.peak(), 500);
    }

    #[test]
    fn signals_ask_for_one_wake_up_until_the_room_looks() {
        let signals = Signals::default();
        assert!(signals.needs_wake());
        assert!(!signals.needs_wake());
        signals.woken();
        assert!(signals.needs_wake());
    }
}
