//! The operator listener (`PENFII_OPS_BIND`, PFI-268): `/status` for `admin-cli doctor` and `/metrics` for a
//! monitoring system. It has no authentication, so it is a port of its own that the deployment never publishes;
//! nothing here is on the public router. Only counts and versions: no id and nothing about a person.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router, http::header};
use chrono::{DateTime, Utc};
use penfii_core::health::Snapshot;
use penfii_core::metrics::{CONSUMERS, Page};
use serde_json::{Value, json};
use sqlx::PgPool;

#[derive(Clone)]
pub struct OpsState {
    pub pool: PgPool,
    /// The same counter as [`crate::RouterConfig::open_sockets`].
    pub open_sockets: Arc<AtomicUsize>,
    pub mailer: Option<Arc<penfii_core::mail::Mailer>>,
    pub push: Option<Arc<penfii_core::push::PushService>>,
    pub health: Arc<penfii_core::health::ReceiptHealth>,
    pub started_at: DateTime<Utc>,
    pub objects: Option<penfii_core::files::ObjectStore>,
    pub database_full: crate::DatabaseFullMark,
    /// The same ones as in [`crate::RouterConfig`].
    pub metrics: Arc<penfii_core::metrics::Metrics>,
    pub turns: Arc<penfii_core::fairness::UserGates>,
}

pub fn ops_router(state: OpsState) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/metrics", get(metrics))
        .with_state(state)
}

fn mail_failures(state: &OpsState) -> u64 {
    state.mailer.as_ref().map_or(0, |mailer| mailer.failures())
}

fn push_failures(state: &OpsState) -> u64 {
    state.push.as_ref().map_or(0, |push| push.failures())
}

fn storage_full(state: &OpsState) -> Option<u64> {
    state.objects.as_ref()?.seconds_since_full()
}

fn status_of(state: &OpsState) -> Value {
    json!({
        "version": penfii_core::doctor::VERSION,
        "openSockets": state.open_sockets.load(Ordering::Relaxed),
        "dbPool": {
            "size": state.pool.size(),
            "idle": state.pool.num_idle(),
            "max": state.pool.options().get_max_connections(),
        },
        "mailSendFailures": mail_failures(state),
        "pushSendFailures": push_failures(state),
        "storageFullSecondsAgo": storage_full(state),
        "databaseFullSecondsAgo": state.database_full.seconds_since(),
        "startedAt": state.started_at,
    })
}

async fn status(State(state): State<OpsState>) -> Json<Value> {
    Json(status_of(&state))
}

/// Prometheus text format. Nothing here asks the database: the numbers that need it are those of the last pass
/// (once a minute, and every ten seconds for the pool and the locks), and are absent before the first one.
async fn metrics(State(state): State<OpsState>) -> impl IntoResponse {
    let mut page = Page::default();
    page.gauge(
        "build_info",
        &[("version", penfii_core::doctor::VERSION)],
        1,
    );
    page.gauge("start_time_seconds", &[], state.started_at.timestamp());
    let count = |value: usize| i64::try_from(value).unwrap_or(i64::MAX);
    page.gauge(
        "open_sockets",
        &[],
        count(state.open_sockets.load(Ordering::Relaxed)),
    );
    page.gauge("db_pool_size", &[], i64::from(state.pool.size()));
    page.gauge("db_pool_idle", &[], count(state.pool.num_idle()));
    let most = state.pool.options().get_max_connections();
    page.gauge("db_pool_max", &[], i64::from(most));
    page.counter("mail_send_failures_total", &[], mail_failures(&state));
    page.counter("push_send_failures_total", &[], push_failures(&state));
    for (name, seconds) in [
        ("storage_full_seconds_ago", storage_full(&state)),
        (
            "database_full_seconds_ago",
            state.database_full.seconds_since(),
        ),
    ] {
        if let Some(seconds) = seconds {
            page.gauge(name, &[], i64::try_from(seconds).unwrap_or(i64::MAX));
        }
    }
    state.metrics.write(&mut page);
    state.turns.write(&mut page);
    if let Some(snapshot) = state.health.current() {
        deliveries(&mut page, &snapshot);
    }
    if let Some(check) = state.health.index_check()
        && check.comparable()
    {
        for kind in &check.kinds {
            let labels = [("kind", kind.kind)];
            page.gauge(
                "search_index_difference",
                &labels,
                kind.expected - kind.indexed,
            );
        }
    }
    (
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
        page.finish(),
    )
}

fn deliveries(page: &mut Page, snapshot: &Snapshot) {
    page.gauge("dead_deliveries", &[], snapshot.dead);
    page.gauge(
        "oldest_waiting_delivery_seconds",
        &[],
        snapshot.oldest_waiting_seconds().unwrap_or(0),
    );
    for name in CONSUMERS {
        let wait = snapshot.consumers.iter().find(|c| c.consumer == name);
        let labels = [("consumer", name)];
        page.gauge("deliveries_due", &labels, wait.map_or(0, |c| c.due));
        page.gauge(
            "delivery_oldest_waiting_seconds",
            &labels,
            wait.map_or(0, |c| c.oldest_waiting_seconds),
        );
    }
    page.gauge("outbox_undispatched", &[], snapshot.outbox.events);
    page.gauge("outbox_oldest_seconds", &[], snapshot.outbox.oldest_seconds);
    if let Some(at) = snapshot.last_backup {
        page.gauge("backup_age_seconds", &[], (Utc::now() - at).num_seconds());
    }
}
