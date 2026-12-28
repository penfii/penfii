//! `events-dead` and `events-retry`: deliveries that were given up on.

use super::fail;
use sqlx::PgPool;

pub(crate) async fn events_dead(pool: &PgPool) {
    let dead = penfii_core::events::dead_receipts(pool, 200)
        .await
        .unwrap_or_else(|error| fail(format!("events: {error:?}")));
    println!(
        "attempts: claims so far for a consumer outside the database (a claim after an expired lease counts); handler failures for a consumer that only writes rows"
    );
    for d in &dead {
        println!(
            "{} consumer={} kind={} attempts={} error={}",
            d.event_id,
            d.consumer,
            d.event_kind,
            d.attempts,
            d.last_error_code.as_deref().unwrap_or("-")
        );
    }
    println!("dead deliveries: {}", dead.len());
}

pub(crate) async fn events_retry(
    pool: &PgPool,
    consumer: Option<String>,
    event: Option<uuid::Uuid>,
    all: bool,
) {
    if consumer.is_none() && event.is_none() && !all {
        fail("name --consumer, --event or --all");
    }
    let count = penfii_core::events::requeue_dead(pool, consumer.as_deref(), event)
        .await
        .unwrap_or_else(|error| fail(format!("requeue failed: {error:?}")));
    println!("requeued: {count}");
}
