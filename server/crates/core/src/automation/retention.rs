//! How long finished runs are kept (PFI-071). A run and its steps are removed once the run ended in a final state
//! and is older than the retention; a run that is still queued or running is never removed. The rule's own
//! versions, the audit entries and the tickets the run changed stay.
//!
//! The default is 365 days, the same as the security audit of MCP changes (`oauth::retention`): a run that changed
//! work is a change record. `PENFII_AUTOMATION_RUN_RETENTION_DAYS` sets another number of days (not set or `0` is
//! the default; anything else that is not a positive number stops the start).

use std::time::Duration;

use sqlx::PgPool;

use crate::error::CoreError;

pub const DEFAULT_DAYS: i64 = 365;
pub const SETTING: &str = "PENFII_AUTOMATION_RUN_RETENTION_DAYS";

pub fn days_from(lookup: crate::config::Lookup<'_>) -> Result<i64, String> {
    Ok(crate::config::integer(lookup, SETTING, 0)?
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_DAYS))
}

/// Removes the finished runs older than `days`; returns how many runs went.
pub async fn purge(pool: &PgPool, days: i64) -> Result<u64, CoreError> {
    let mut tx = pool.begin().await?;
    let ids: Vec<uuid::Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.automation_runs
         WHERE state NOT IN ('QUEUED', 'RUNNING') AND COALESCE(finished_at, created_at) < now() - make_interval(days => $1::int)
         ORDER BY seq LIMIT 1000 FOR UPDATE SKIP LOCKED",
    )
    .bind(days as i32)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM penfii.automation_run_steps WHERE run_id = ANY($1)")
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    let removed = sqlx::query("DELETE FROM penfii.automation_runs WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    tx.commit().await?;
    Ok(removed)
}

/// Hourly background pass; a failure is logged and tried again on the next tick.
pub fn spawn(pool: PgPool) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("automation run retention", async move {
        let days = days_from(&crate::config::process_env).unwrap_or_else(|error| {
            tracing::error!(%error, "automation run retention: using the default");
            DEFAULT_DAYS
        });
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("automation run retention", purge(&pool, days)).await {
                Ok(removed) if removed > 0 => {
                    tracing::info!(removed, "automation run retention purge");
                }
                Ok(_) => {}
                Err(error) => tracing::warn!(?error, "automation run retention purge failed"),
            }
            crate::lifecycle::pause(Duration::from_secs(3600)).await;
        }
    })
}
