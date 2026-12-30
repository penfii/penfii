//! Does the index hold as many documents as PostgreSQL says it should (PFI-214)? A count per kind: it finds documents
//! that are missing or left over, not ones whose content is old. Nothing is repaired; an operator decides
//! (`admin-cli search-reindex`).

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::PgPool;

use super::client::Method;
use super::docs;
use super::index::{Indexer, map_os};
use super::mapping::KINDS;
use crate::error::CoreError;
use crate::health::ReceiptHealth;

/// How often the running server compares them.
pub const EVERY: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KindCount {
    pub kind: &'static str,
    /// Documents PostgreSQL has for this kind.
    pub expected: i64,
    /// Documents in the live index.
    pub indexed: i64,
}

#[derive(Debug, Clone)]
pub struct IndexCheck {
    pub checked_at: DateTime<Utc>,
    /// Changes not yet delivered to the index. While there are any, a difference says nothing.
    pub pending: i64,
    /// Something changed while the counts were taken, so they do not belong together.
    pub moved: bool,
    /// The kinds that have a ready index.
    pub kinds: Vec<KindCount>,
}

impl IndexCheck {
    pub fn comparable(&self) -> bool {
        self.pending == 0 && !self.moved
    }

    /// The kinds whose counts differ, when the counts can be compared.
    pub fn drift(&self) -> impl Iterator<Item = &KindCount> {
        let comparable = self.comparable();
        self.kinds
            .iter()
            .filter(move |count| comparable && count.indexed != count.expected)
    }
}

/// (deliveries the index still waits for, the newest event)
pub(super) async fn position(pool: &PgPool) -> Result<(i64, i64), CoreError> {
    let row = sqlx::query_as(&format!(
        "SELECT (SELECT count(*) FROM penfii.consumer_receipts WHERE consumer = 'search' AND {})
              + (SELECT count(*) FROM penfii.outbox WHERE dispatched_at IS NULL AND available_at <= now()),
                (SELECT COALESCE(max(seq), 0) FROM penfii.domain_events)",
        crate::events::UNFINISHED
    ))
    .fetch_one(pool)
    .await?;
    Ok(row)
}

pub async fn check(indexer: &Indexer) -> Result<IndexCheck, CoreError> {
    count(indexer, true).await
}

/// The same comparison without asking the index to make recent writes visible first, which changes it: `admin-cli
/// doctor` only reads. OpenSearch refreshes a searched index about every second by itself.
pub async fn check_without_refresh(indexer: &Indexer) -> Result<IndexCheck, CoreError> {
    count(indexer, false).await
}

async fn count(indexer: &Indexer, refresh: bool) -> Result<IndexCheck, CoreError> {
    let (pending_before, newest_before) = position(&indexer.pool).await?;
    let mut kinds = Vec::new();
    // Read here: `Indexer::state` adds a missing row, and `admin-cli doctor` must not write.
    let ready: Vec<String> = sqlx::query_scalar(
        "SELECT kind FROM penfii.search_index_state WHERE phase = 'READY' AND live_index IS NOT NULL",
    )
    .fetch_all(&indexer.pool)
    .await?;
    for kind in KINDS {
        if !ready.iter().any(|name| name == kind) {
            continue;
        }
        let alias = indexer.client.alias(kind);
        if refresh {
            indexer
                .client
                .admin(Method::POST, &format!("/{alias}/_refresh"), None)
                .await
                .map_err(map_os)?;
        }
        let (status, body) = indexer
            .client
            .admin(Method::GET, &format!("/{alias}/_count"), None)
            .await
            .map_err(map_os)?;
        let Some(indexed) = body["count"].as_i64().filter(|_| status == 200) else {
            return Err(CoreError::Internal("search_index_missing".into()));
        };
        let mut conn = indexer.pool.acquire().await?;
        let expected = docs::source_count(&mut conn, kind).await?;
        kinds.push(KindCount {
            kind,
            expected,
            indexed,
        });
    }
    let (pending_after, newest_after) = position(&indexer.pool).await?;
    Ok(IndexCheck {
        checked_at: Utc::now(),
        pending: pending_before.max(pending_after),
        moved: newest_before != newest_after,
        kinds,
    })
}

/// Compares them now and then for `/readyz`, the first time a minute after start.
pub fn spawn(indexer: Arc<Indexer>, health: Arc<ReceiptHealth>) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("search index check", async move {
        crate::lifecycle::pause(Duration::from_secs(60)).await;
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("search index check", check(&indexer)).await {
                Ok(result) => {
                    for count in result.drift() {
                        tracing::warn!(
                            kind = count.kind,
                            expected = count.expected,
                            indexed = count.indexed,
                            "search index differs from the database"
                        );
                    }
                    health.set_index_check(Some(result));
                }
                Err(error) => {
                    tracing::warn!(?error, "search index could not be checked");
                    health.set_index_check(None);
                }
            }
            crate::lifecycle::pause(EVERY).await;
        }
    })
}
