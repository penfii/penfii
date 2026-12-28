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
}

pub fn ops_router(state: OpsState) -> Router {
    Router::new()
        .route("/status", get(status))
        .route("/metrics", get(metrics))
        .with_state(state)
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
        "mailSendFailures": state.mailer.as_ref().map_or(0, |mailer| mailer.failures()),
        "pushSendFailures": state.push.as_ref().map_or(0, |push| push.failures()),
        "storageFullSecondsAgo": state.objects.as_ref().and_then(|store| store.seconds_since_full()),
        "databaseFullSecondsAgo": state.database_full.seconds_since(),
        "startedAt": state.started_at,
    })
}

async fn status(State(state): State<OpsState>) -> Json<Value> {
    Json(status_of(&state))
}

/// Prometheus text format. The delivery numbers are those `/readyz` computes once a minute and are absent
/// until the first reading.
async fn metrics(State(state): State<OpsState>) -> impl IntoResponse {
    let status = status_of(&state);
    let mut text = String::new();
    let mut put = |name: &str, kind: &str, value: i64| {
        text.push_str(&format!(
            "# TYPE penfii_{name} {kind}\npenfii_{name} {value}\n"
        ));
    };
    let number = |value: &Value| value.as_i64().unwrap_or(0);
    put("open_sockets", "gauge", number(&status["openSockets"]));
    put("db_pool_size", "gauge", number(&status["dbPool"]["size"]));
    put("db_pool_idle", "gauge", number(&status["dbPool"]["idle"]));
    put("db_pool_max", "gauge", number(&status["dbPool"]["max"]));
    put(
        "mail_send_failures_total",
        "counter",
        number(&status["mailSendFailures"]),
    );
    put(
        "push_send_failures_total",
        "counter",
        number(&status["pushSendFailures"]),
    );
    put("start_time_seconds", "gauge", state.started_at.timestamp());
    if let Some(snapshot) = state.health.current() {
        put("dead_deliveries", "gauge", snapshot.dead);
        put(
            "oldest_waiting_delivery_seconds",
            "gauge",
            snapshot.oldest_waiting_seconds().unwrap_or(0),
        );
    }
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], text)
}
