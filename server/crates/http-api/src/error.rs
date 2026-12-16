use axum::Json;
use axum::http::StatusCode;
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
        Self { status, body }
    }

    pub fn coded(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            body: json!({
                "code": code,
                "message": message.into(),
            }),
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
        }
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
        (self.status, Json(self.body)).into_response()
    }
}
