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
    /// The kinds whose counts differ, when the counts can be compared.
    pub fn drift(&self) -> impl Iterator<Item = &KindCount> {
        let comparable = self.pending == 0 && !self.moved;
        self.kinds
            .iter()
            .filter(move |count| comparable && count.indexed != count.expected)
    }
}

/// (deliveries the index still waits for, the newest event)
async fn position(pool: &PgPool) -> Result<(i64, i64), CoreError> {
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
    let (pending_before, newest_before) = position(&indexer.pool).await?;
    let mut kinds = Vec::new();
    for kind in KINDS {
        let state = indexer.state(kind).await?;
        if state.phase != "READY" || state.live_index.is_none() {
            continue;
        }
        let alias = indexer.client.alias(kind);
        indexer
            .client
            .admin(Method::POST, &format!("/{alias}/_refresh"), None)
            .await
            .map_err(map_os)?;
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
