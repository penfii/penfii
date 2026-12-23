//! Archive, unarchive, trash and restore of Projects and channels, the state a link reads, and the Workspace trash
//! (PFI-156). The rules are in `penfii_core::space_lifecycle`.

use crate::extract::Path;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use penfii_contracts::{SpaceLifecycleRequest, SpacePurgeRequest, TrashSettingsUpdate};
use penfii_core::identity;
use penfii_core::space_lifecycle::{self, Action, Kind};
use penfii_core::space_purge::{self, Who};
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Actor, Body, OptionalBody, RecentActor, Session};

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
        .route("/v1/workspaces/{id}/space-archive", get(space_archive))
        .route("/v1/projects/{id}/purge-impact", get(project_purge_impact))
        .route("/v1/channels/{id}/purge-impact", get(channel_purge_impact))
        .route("/v1/projects/{id}/purge", post(purge_project))
        .route("/v1/channels/{id}/purge", post(purge_channel))
        .route(
            "/v1/workspaces/{id}/trash-settings",
            get(get_trash_settings).put(put_trash_settings),
        )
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

async fn space_archive(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::space_archive(&state.pool, user_id, id).await?).into_response())
}

async fn join_guide(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_lifecycle::join_guide(&state.pool, user_id, id).await?).into_response())
}

async fn purge_impact(
    state: &AppState,
    session: identity::AuthSession,
    kind: Kind,
    id: Uuid,
) -> Result<Response, ApiError> {
    let recent = identity::require_recent_authentication(&state.pool, &session)
        .await
        .is_ok();
    Ok(
        Json(space_purge::impact(&state.pool, session.user.id, kind, id, recent).await?)
            .into_response(),
    )
}

async fn project_purge_impact(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Session(session): Session,
) -> Result<Response, ApiError> {
    purge_impact(&state, session, Kind::Project, id).await
}

async fn channel_purge_impact(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Session(session): Session,
) -> Result<Response, ApiError> {
    purge_impact(&state, session, Kind::Channel, id).await
}

/// Deletes a Project in the trash for good. The web app's session with a recent sign-in is the only way in: no tool of MCP
/// calls this (`mcp::web_only`).
async fn purge_project(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
    headers: HeaderMap,
    Body(body): Body<SpacePurgeRequest>,
) -> Result<Response, ApiError> {
    let key = extract::optional_idempotency_key(&headers)?;
    let (result, notices) = space_purge::purge(
        &state.pool,
        Who::Person(user_id),
        Kind::Project,
        id,
        Some(&body),
        key.as_deref(),
    )
    .await?;
    state.publish(notices);
    Ok(Json(result).into_response())
}

async fn purge_channel(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
    headers: HeaderMap,
    Body(body): Body<SpacePurgeRequest>,
) -> Result<Response, ApiError> {
    let key = extract::optional_idempotency_key(&headers)?;
    let (result, notices) = space_purge::purge(
        &state.pool,
        Who::Person(user_id),
        Kind::Channel,
        id,
        Some(&body),
        key.as_deref(),
    )
    .await?;
    state.publish(notices);
    Ok(Json(result).into_response())
}

async fn get_trash_settings(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(space_purge::trash_settings(&state.pool, user_id, id).await?).into_response())
}

async fn put_trash_settings(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<TrashSettingsUpdate>,
) -> Result<Response, ApiError> {
    Ok(
        Json(space_purge::set_trash_settings(&state.pool, user_id, id, &body).await?)
            .into_response(),
    )
}
