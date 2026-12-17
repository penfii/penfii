//! Archive, unarchive, trash and restore of Projects and channels, the state a link reads, and the Workspace trash
//! (PFI-156). The rules are in `penfii_core::space_lifecycle`.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use penfii_contracts::SpaceLifecycleRequest;
use penfii_core::space_lifecycle::{self, Action};
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Actor, OptionalBody};

use axum::Router;
use axum::routing::{get, post};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/projects/{id}/commands/{command}",
            post(project_command),
        )
        .route(
            "/v1/channels/{id}/commands/{command}",
            post(channel_command),
        )
        .route("/v1/projects/{id}/join-guide", get(join_guide))
        .route("/v1/projects/{id}/lifecycle", get(project_lifecycle))
        .route("/v1/channels/{id}/lifecycle", get(channel_lifecycle))
        .route("/v1/workspaces/{id}/space-trash", get(space_trash))
}

fn action(word: &str) -> Result<Action, ApiError> {
    Action::parse(word).ok_or_else(|| ApiError::from_core(penfii_core::CoreError::NotFound))
}

async fn project_command(
    State(state): State<AppState>,
    Path((id, command)): Path<(Uuid, String)>,
    Actor(user_id): Actor,
    headers: HeaderMap,
    OptionalBody(body): OptionalBody<SpaceLifecycleRequest>,
) -> Result<Response, ApiError> {
    let action = action(&command)?;
    let key = extract::optional_idempotency_key(&headers)?;
    let (state_after, notices) =
        space_lifecycle::project_command(&state.pool, user_id, id, action, &body, key.as_deref())
            .await?;
    state.publish(notices);
    Ok(Json(state_after).into_response())
}

async fn channel_command(
    State(state): State<AppState>,
    Path((id, command)): Path<(Uuid, String)>,
    Actor(user_id): Actor,
    headers: HeaderMap,
    OptionalBody(body): OptionalBody<SpaceLifecycleRequest>,
) -> Result<Response, ApiError> {
    let action = action(&command)?;
    let key = extract::optional_idempotency_key(&headers)?;
    let (state_after, notices) =
        space_lifecycle::channel_command(&state.pool, user_id, id, action, &body, key.as_deref())
            .await?;
    state.publish(notices);
    Ok(Json(state_after).into_response())
}

async fn project_lifecycle(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::project_state(&state.pool, user_id, id).await?).into_response())
}

async fn channel_lifecycle(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::channel_state(&state.pool, user_id, id).await?).into_response())
}

async fn space_trash(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::space_trash(&state.pool, user_id, id).await?).into_response())
}

async fn join_guide(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::join_guide(&state.pool, user_id, id).await?).into_response())
}
