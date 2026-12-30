//! The answers of the refreshes of the last seconds, in the memory of this process only (PFI-365).
//!
//! An app that sends one refresh token twice, at once or because the answer got lost, gets the same answer again. The
//! tokens in it are random and the database has their digests alone, so the answer itself is kept, here, for
//! [`REFRESH_REPLAY_SECONDS`]. Whether it may be given is decided in the database (`same_answer` in `server.rs`); what is
//! here never decides anything. After a restart nothing is here, and a token used twice ends its connection.
//!
//! Nothing here implements `Debug`, so that a token cannot reach a log by way of this type.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;
use uuid::Uuid;

use super::server::{REFRESH_REPLAY_SECONDS, TokenResponse};

/// Connections with a kept answer at a time; with one more the oldest answer goes. A connection has one, the newest, so
/// refreshing often does not push out the answers of others.
const MOST: usize = 1000;

struct Kept {
    /// Names this entry: a commit that failed takes back its own and not the one a later request put in its place.
    entry: Uuid,
    /// The refresh token (its row) that was exchanged for the answer.
    used: Uuid,
    since: Instant,
    answer: TokenResponse,
}

/// By token family. Clones share the answers; the last one that goes takes them along.
#[derive(Clone, Default)]
pub(crate) struct RecentAnswers(Arc<Mutex<HashMap<Uuid, Kept>>>);

fn lock(answers: &Mutex<HashMap<Uuid, Kept>>) -> MutexGuard<'_, HashMap<Uuid, Kept>> {
    answers.lock().unwrap_or_else(PoisonError::into_inner)
}

fn forget(answers: &Mutex<HashMap<Uuid, Kept>>, family: Uuid, entry: Uuid) {
    let mut answers = lock(answers);
    if answers.get(&family).is_some_and(|kept| kept.entry == entry) {
        answers.remove(&family);
    }
}

impl RecentAnswers {
    /// Keeps the answer that the refresh token `used` gets, until the time is over. The name of the entry is for
    /// [`RecentAnswers::forget`].
    pub(super) fn keep(&self, family: Uuid, used: Uuid, answer: TokenResponse) -> Uuid {
        let entry = Uuid::new_v4();
        {
            let mut answers = lock(&self.0);
            if answers.len() >= MOST && !answers.contains_key(&family) {
                let oldest = answers.iter().min_by_key(|(_, kept)| kept.since);
                if let Some(oldest) = oldest.map(|(family, _)| *family) {
                    answers.remove(&oldest);
                }
            }
            let since = Instant::now();
            answers.insert(
                family,
                Kept {
                    entry,
                    used,
                    since,
                    answer,
                },
            );
        }
        // It goes by itself, not only when somebody asks. The task does not keep the answers of a server that has ended.
        let answers = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(REFRESH_REPLAY_SECONDS)).await;
            if let Some(answers) = answers.upgrade() {
                forget(&answers, family, entry);
            }
        });
        entry
    }

    /// The answer that `used` got, when it is the newest one of the family.
    pub(super) fn find(&self, family: Uuid, used: Uuid) -> Option<TokenResponse> {
        lock(&self.0)
            .get(&family)
            .filter(|kept| kept.used == used)
            .map(|kept| kept.answer.clone())
    }

    pub(super) fn forget(&self, family: Uuid, entry: Uuid) {
        forget(&self.0, family, entry);
    }

    /// The family has ended.
    pub(super) fn forget_family(&self, family: Uuid) {
        lock(&self.0).remove(&family);
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub(super) fn count(&self) -> usize {
        lock(&self.0).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(text: &str) -> TokenResponse {
        TokenResponse {
            access_token: format!("pfa_{text}"),
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: format!("pfr_{text}"),
            scope: "workspace:read".into(),
        }
    }

    fn found(answers: &RecentAnswers, family: Uuid, used: Uuid) -> Option<String> {
        answers.find(family, used).map(|kept| kept.refresh_token)
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_goes_by_itself_when_its_time_is_over() {
        let answers = RecentAnswers::default();
        let (family, first, second) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        answers.keep(family, first, answer("one"));
        tokio::time::sleep(Duration::from_secs(20)).await;
        answers.keep(family, second, answer("two"));
        assert_eq!(found(&answers, family, first), None, "only the newest");
        // The end of the first one's time does not take the second one.
        tokio::time::sleep(Duration::from_secs(REFRESH_REPLAY_SECONDS - 1)).await;
        assert_eq!(found(&answers, family, second).unwrap(), "pfr_two");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(answers.count(), 0, "without anybody asking");
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_commit_takes_back_its_own_answer_only() {
        let answers = RecentAnswers::default();
        let (family, used) = (Uuid::new_v4(), Uuid::new_v4());
        let failed = answers.keep(family, used, answer("failed"));
        // The app has tried again before the failure of the first request was handled.
        answers.keep(family, used, answer("again"));
        answers.forget(family, failed);
        assert_eq!(found(&answers, family, used).unwrap(), "pfr_again");
        answers.forget_family(family);
        assert_eq!(answers.count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_oldest_goes_when_there_are_too_many() {
        let answers = RecentAnswers::default();
        let families: Vec<Uuid> = (0..=MOST).map(|_| Uuid::new_v4()).collect();
        for family in &families[..MOST] {
            answers.keep(*family, *family, answer("x"));
            tokio::time::advance(Duration::from_millis(1)).await;
        }
        // A connection that refreshes again takes nobody else's place.
        answers.keep(families[5], families[5], answer("y"));
        assert!(found(&answers, families[0], families[0]).is_some());
        answers.keep(families[MOST], families[MOST], answer("z"));
        assert_eq!(answers.count(), MOST);
        assert_eq!(found(&answers, families[0], families[0]), None);
        assert!(found(&answers, families[1], families[1]).is_some());
    }
}
