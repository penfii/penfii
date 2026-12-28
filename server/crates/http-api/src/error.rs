use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use axum::Json;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use penfii_core::CoreError;
use serde_json::{Map, Value, json};

/// The public error code of a request the database could not serve right now (HTTP 503): a lock not
/// granted in time, a deadlock, no connection to be had, a connection that was lost. The body is
/// the usual `{code, message}`; it says nothing about the database and offers no retry hint.
pub const DB_UNAVAILABLE: &str = "db_unavailable";

/// The public error code of a file read whose bytes the object storage could not give right now
/// (HTTP 503), after the person's access was checked. The body is `{code, message,
/// retryAfterSeconds}` and says nothing about the store.
pub const STORAGE_UNAVAILABLE: &str = "storage_unavailable";
const STORAGE_RETRY_AFTER_SECONDS: u64 = 5;

pub struct ApiError {
    status: StatusCode,
    body: Value,
    /// Set on the refusal of a write the database had no room for; the response carries it on.
    database_full: bool,
}

/// When the database last refused a write of this process for lack of space (Unix seconds; 0 is never).
/// `doctor` only reads, so this is how a full database shows there. Shared by the router and `/status`.
#[derive(Debug, Clone, Default)]
pub struct DatabaseFullMark(Arc<AtomicI64>);

impl DatabaseFullMark {
    pub fn seconds_since(&self) -> Option<u64> {
        let at = self.0.load(Ordering::SeqCst);
        (at > 0).then(|| u64::try_from(chrono::Utc::now().timestamp() - at).unwrap_or(0))
    }
}

/// The response extension of such a refusal.
#[derive(Clone, Copy)]
struct RefusedByFullDatabase;

pub(crate) async fn mark_database_full(
    State(mark): State<DatabaseFullMark>,
    request: Request,
    next: Next,
) -> Response {
    let response = next.run(request).await;
    if response
        .extensions()
        .get::<RefusedByFullDatabase>()
        .is_some()
    {
        mark.0
            .store(chrono::Utc::now().timestamp(), Ordering::SeqCst);
    }
    response
}

impl ApiError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self::coded(StatusCode::BAD_REQUEST, "validation", message)
    }

    pub fn csrf() -> Self {
        Self::coded(StatusCode::FORBIDDEN, "csrf", "missing X-Penfii-Client")
    }

    pub fn coded_with(
        status: StatusCode,
        code: &str,
        message: impl Into<String>,
        extra: Value,
    ) -> Self {
        let mut body = json!({"code": code, "message": message.into()});
        if let (Some(map), Value::Object(extra)) = (body.as_object_mut(), extra) {
            map.extend(extra);
        }
        Self {
            status,
            body,
            database_full: false,
        }
    }

    pub fn coded(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            body: json!({
                "code": code,
                "message": message.into(),
            }),
            database_full: false,
        }
    }

    /// A coded error whose typed details are fields of the body next to `code` and `message`.
    fn with_extra(
        status: StatusCode,
        code: &str,
        message: String,
        extra: Map<String, Value>,
    ) -> Self {
        let mut body = Map::new();
        body.insert("code".into(), json!(code));
        body.insert("message".into(), json!(message));
        for (key, value) in extra {
            body.entry(key).or_insert(value);
        }
        Self {
            status,
            body: Value::Object(body),
            database_full: false,
        }
    }

    fn full(cause: &str) -> Self {
        tracing::error!(%cause, "no space left to store what was sent");
        Self::coded(
            StatusCode::INSUFFICIENT_STORAGE,
            "storage_full",
            "there is no space left to save this; ask your administrator",
        )
    }

    pub fn from_core(error: CoreError) -> Self {
        match error {
            CoreError::NotFound => Self::coded(StatusCode::NOT_FOUND, "not_found", "not found"),
            CoreError::Unauthenticated => Self::coded(
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "unauthenticated",
            ),
            CoreError::Validation(message) => {
                Self::coded(StatusCode::BAD_REQUEST, "validation", message)
            }
            CoreError::Forbidden(message) => {
                Self::coded(StatusCode::FORBIDDEN, "forbidden", message)
            }
            CoreError::Conflict {
                code,
                message,
                extra,
            } => {
                let mut body = Map::new();
                body.insert("code".into(), json!(code));
                body.insert("message".into(), json!(message));
                for (key, value) in extra {
                    body.insert(key, value);
                }
                Self {
                    status: StatusCode::CONFLICT,
                    body: Value::Object(body),
                    database_full: false,
                }
            }
            CoreError::Rule {
                code,
                message,
                extra,
            } => Self::with_extra(StatusCode::UNPROCESSABLE_ENTITY, code, message, extra),
            CoreError::Denied {
                code,
                message,
                extra,
            } => Self::with_extra(StatusCode::FORBIDDEN, code, message, extra),
            CoreError::ReauthRequired { methods } => Self::coded_with(
                StatusCode::FORBIDDEN,
                "reauth_required",
                "recent authentication is required",
                json!({"methods": methods}),
            ),
            CoreError::MfaRequired => Self::coded(
                StatusCode::UNAUTHORIZED,
                "mfa_required",
                "a verification code is required",
            ),
            CoreError::MfaCodeInvalid => Self::coded(
                StatusCode::UNAUTHORIZED,
                "mfa_code_invalid",
                "the verification code is not valid",
            ),
            CoreError::RateLimited {
                retry_after_seconds,
            } => Self::coded_with(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many attempts, try again later",
                json!({"retryAfterSeconds": retry_after_seconds}),
            ),
            CoreError::DbUnavailable(cause) => {
                // Availability or contention, not a defect: a warning, and the cause is a fixed name
                // (no SQLSTATE, no driver text) that stays in the log.
                tracing::warn!(cause, "database unavailable for this request");
                Self::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    DB_UNAVAILABLE,
                    "the database is temporarily unavailable",
                )
            }
            CoreError::StorageUnavailable(cause) => {
                tracing::warn!(%cause, "object storage unavailable for this request");
                Self::coded_with(
                    StatusCode::SERVICE_UNAVAILABLE,
                    STORAGE_UNAVAILABLE,
                    "file storage is temporarily unavailable; try again in a moment",
                    json!({"retryAfterSeconds": STORAGE_RETRY_AFTER_SECONDS}),
                )
            }
            CoreError::StorageFull(cause) => Self::full(&cause),
            CoreError::DatabaseFull(cause) => {
                let mut error = Self::full(&cause);
                error.database_full = true;
                error
            }
            CoreError::Internal(message) => {
                tracing::error!("{message}");
                Self::coded(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "internal error",
                )
            }
        }
    }
}

impl From<CoreError> for ApiError {
    fn from(error: CoreError) -> Self {
        Self::from_core(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // Every 429 says when to come back (PFI-230): the body's seconds, at least one.
        let wait = (self.status == StatusCode::TOO_MANY_REQUESTS).then(|| {
            let seconds = self.body.get("retryAfterSeconds").and_then(Value::as_u64);
            seconds.unwrap_or(1).max(1)
        });
        let mut response = (self.status, Json(self.body)).into_response();
        if let Some(seconds) = wait {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
        }
        if self.database_full {
            response.extensions_mut().insert(RefusedByFullDatabase);
        }
        response
    }
}
