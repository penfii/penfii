//! What a person keeps for themselves: favorites, Later, reminders and drafts.

use crate::extract::Path;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use penfii_core::drafts;
use penfii_core::personal;
use penfii_core::recent;
use serde_json::json;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Actor, Body};

use axum::Router;
use axum::routing::{delete, get, patch, post, put};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/drafts",
            put(save_draft).get(load_draft).delete(close_draft),
        )
        .route("/v1/drafts/kept", get(kept_draft))
        .route("/v1/drafts/{id}", delete(delete_draft))
        .route("/v1/workspaces/{id}/drafts", get(list_drafts))
        .route(
            "/v1/workspaces/{id}/favorites",
            get(list_favorites).put(add_favorite),
        )
        .route("/v1/workspaces/{id}/favorites/order", put(order_favorites))
        .route(
            "/v1/workspaces/{id}/favorites/{kind}/{target_id}",
            delete(remove_favorite),
        )
        .route("/v1/workspaces/{id}/later", get(list_later).post(add_later))
        .route("/v1/later/{id}", patch(update_later).delete(remove_later))
        .route(
            "/v1/workspaces/{id}/favorite-folders",
            get(list_favorite_folders).post(create_favorite_folder),
        )
        .route(
            "/v1/workspaces/{id}/favorite-folders/order",
            put(order_favorite_folders),
        )
        .route(
            "/v1/favorite-folders/{id}",
            patch(rename_favorite_folder).delete(delete_favorite_folder),
        )
        .route(
            "/v1/workspaces/{id}/favorites/{kind}/{target_id}/folder",
            put(move_favorite),
        )
        .route(
            "/v1/later/{id}/reminder",
            put(set_reminder).delete(cancel_reminder),
        )
        .route("/v1/recent-visits", post(record_recent_visit))
        .route(
            "/v1/workspaces/{id}/recent-visits",
            get(list_recent_visits).delete(clear_recent_visits),
        )
        .route(
            "/v1/workspaces/{id}/recent-visits/settings",
            get(recent_visit_settings).put(set_recent_visit_settings),
        )
        .route(
            "/v1/workspaces/{id}/recent-visits/retention-preview",
            get(recent_visit_retention_preview),
        )
        .route(
            "/v1/workspaces/{id}/recent-visits/{kind}/{target_id}",
            delete(remove_recent_visit),
        )
}

// ---- Recent visits (PFI-149) ----------------------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecentVisitBody {
    kind: String,
    target_id: Uuid,
}

/// The beacon of a screen that was really shown. Nothing but the web app calls it.
async fn record_recent_visit(
    State(state): State<AppState>,
    Actor(user_id): Actor,
    Body(body): Body<RecentVisitBody>,
) -> Result<Response, ApiError> {
    recent::record(&state.pool, user_id, &body.kind, body.target_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecentVisitsQuery {
    kind: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
}

async fn list_recent_visits(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    extract::Q(query): extract::Q<RecentVisitsQuery>,
) -> Result<Response, ApiError> {
    let page = recent::list(
        &state.pool,
        user_id,
        workspace_id,
        query.kind.as_deref(),
        query.cursor.as_deref(),
        query.limit,
    )
    .await?;
    Ok(Json(page).into_response())
}

async fn clear_recent_visits(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let removed = recent::clear(&state.pool, user_id, workspace_id).await?;
    Ok(Json(json!({"removed": removed})).into_response())
}

async fn remove_recent_visit(
    State(state): State<AppState>,
    Path((workspace_id, kind, target_id)): Path<(Uuid, String, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    recent::remove(&state.pool, user_id, workspace_id, &kind, target_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn recent_visit_settings(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(recent::settings(&state.pool, user_id, workspace_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecentVisitSettingsBody {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    retention_days: Option<i32>,
}

async fn set_recent_visit_settings(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<RecentVisitSettingsBody>,
) -> Result<Response, ApiError> {
    let (settings, removed) = recent::update_settings(
        &state.pool,
        user_id,
        workspace_id,
        body.enabled,
        body.retention_days,
    )
    .await?;
    Ok(Json(json!({
        "enabled": settings.enabled,
        "retentionDays": settings.retention_days,
        "count": settings.count,
        "maxCount": settings.max_count,
        "removed": removed,
    }))
    .into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetentionPreviewQuery {
    days: i32,
}

async fn recent_visit_retention_preview(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    extract::Q(query): extract::Q<RetentionPreviewQuery>,
) -> Result<Response, ApiError> {
    let count = recent::retention_preview(&state.pool, user_id, workspace_id, query.days).await?;
    Ok(Json(json!({"count": count})).into_response())
}

// ---- Personal Work: Favorites, Later, Pins ------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedTargetBody {
    kind: String,
    target_id: Uuid,
    #[serde(default)]
    note: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FavoriteOrderBody {
    items: Vec<FavoriteRef>,
    /// `ALL` (default) or `LISTED`: see `personal::FavoriteOrderScope`.
    #[serde(default)]
    scope: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FavoriteRef {
    kind: String,
    target_id: Uuid,
}

async fn list_favorites(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(personal::list_favorites(&state.pool, user_id, workspace_id).await?).into_response())
}

async fn add_favorite(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<FavoriteRef>,
) -> Result<Response, ApiError> {
    let item = personal::add_favorite(
        &state.pool,
        user_id,
        workspace_id,
        &body.kind,
        body.target_id,
    )
    .await?;
    Ok(Json(item).into_response())
}

async fn remove_favorite(
    State(state): State<AppState>,
    Path((workspace_id, kind, target_id)): Path<(Uuid, String, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    personal::remove_favorite(&state.pool, user_id, workspace_id, &kind, target_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn order_favorites(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<FavoriteOrderBody>,
) -> Result<Response, ApiError> {
    let scope = personal::FavoriteOrderScope::parse(body.scope.as_deref())?;
    personal::order_favorites(
        &state.pool,
        user_id,
        workspace_id,
        body.items
            .into_iter()
            .map(|i| (i.kind, i.target_id))
            .collect(),
        scope,
    )
    .await?;
    Ok(Json(personal::list_favorites(&state.pool, user_id, workspace_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaterQuery {
    #[serde(default)]
    state: Option<String>,
}

async fn list_later(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    extract::Q(query): extract::Q<LaterQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let state_name = query.state.as_deref().unwrap_or("ACTIVE");
    Ok(
        Json(personal::list_later(&state.pool, user_id, workspace_id, state_name).await?)
            .into_response(),
    )
}

async fn add_later(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<SavedTargetBody>,
) -> Result<Response, ApiError> {
    let item = personal::add_later(
        &state.pool,
        user_id,
        workspace_id,
        &body.kind,
        body.target_id,
        body.note,
    )
    .await?;
    Ok(Json(item).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateLaterBody {
    expected_version: i64,
    state: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    note: Option<Option<String>>,
}

fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    Ok(Some(<Option<T> as serde::Deserialize>::deserialize(
        deserializer,
    )?))
}

async fn update_later(
    State(state): State<AppState>,
    Path(later_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<UpdateLaterBody>,
) -> Result<Response, ApiError> {
    let item = personal::update_later(
        &state.pool,
        user_id,
        later_id,
        body.expected_version,
        body.state,
        body.note,
    )
    .await?;
    Ok(Json(item).into_response())
}

async fn remove_later(
    State(state): State<AppState>,
    Path(later_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    personal::remove_later(&state.pool, user_id, later_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

// ---- Drafts ---------------------------------------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveDraftBody {
    context_kind: String,
    context_id: Uuid,
    /// The input session (see `drafts::save_draft`).
    generation: Uuid,
    #[serde(default)]
    expected_version: Option<i64>,
    payload: SaveDraftPayload,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveDraftPayload {
    schema_version: i16,
    body: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftContextQuery {
    context_kind: String,
    context_id: Uuid,
}

async fn save_draft(
    State(state): State<AppState>,
    Actor(user_id): Actor,
    Body(body): Body<SaveDraftBody>,
) -> Result<Response, ApiError> {
    if body.payload.schema_version != 2 {
        return Err(ApiError::validation("unsupported draft schema version"));
    }
    let (draft, created) = drafts::save_draft(
        &state.pool,
        user_id,
        &body.context_kind,
        body.context_id,
        body.generation,
        body.expected_version,
        body.payload.body,
    )
    .await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(draft)).into_response())
}

async fn load_draft(
    State(state): State<AppState>,
    extract::Q(query): extract::Q<DraftContextQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        match drafts::load_draft(&state.pool, user_id, &query.context_kind, query.context_id)
            .await?
        {
            Some(draft) => Json(draft).into_response(),
            None => StatusCode::NO_CONTENT.into_response(),
        },
    )
}

/// The caller's own unsent text of a box whose conversation they may no longer open (M53): `{"text"}` only, or 204.
async fn kept_draft(
    State(state): State<AppState>,
    extract::Q(query): extract::Q<DraftContextQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        match drafts::kept_text(&state.pool, user_id, &query.context_kind, query.context_id).await?
        {
            Some(text) => Json(serde_json::json!({ "text": text })).into_response(),
            None => StatusCode::NO_CONTENT.into_response(),
        },
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseDraftQuery {
    context_kind: String,
    context_id: Uuid,
    generation: Uuid,
}

/// Ends the input session of a compose box (the message was sent, or the box was emptied).
async fn close_draft(
    State(state): State<AppState>,
    extract::Q(query): extract::Q<CloseDraftQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    drafts::close_draft(
        &state.pool,
        user_id,
        &query.context_kind,
        query.context_id,
        query.generation,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn delete_draft(
    State(state): State<AppState>,
    Path(draft_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    drafts::delete_draft(&state.pool, user_id, draft_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn list_drafts(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(drafts::list_drafts(&state.pool, user_id, workspace_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct ReminderBody {
    due_at: chrono::DateTime<chrono::Utc>,
    time_zone: String,
}

async fn set_reminder(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<ReminderBody>,
) -> Result<Response, ApiError> {
    let reminder =
        penfii_core::reminders::set(&state.pool, user_id, id, body.due_at, &body.time_zone).await?;
    Ok(Json(reminder).into_response())
}

async fn cancel_reminder(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    penfii_core::reminders::cancel(&state.pool, user_id, id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FolderBody {
    name: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FolderOrderBody {
    ids: Vec<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveFavoriteBody {
    folder_id: Option<Uuid>,
}

async fn list_favorite_folders(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(json!({"items": personal::list_folders(&state.pool, user_id, id).await?}))
            .into_response(),
    )
}

async fn create_favorite_folder(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<FolderBody>,
) -> Result<Response, ApiError> {
    let folder = personal::create_folder(&state.pool, user_id, id, &body.name).await?;
    Ok((StatusCode::CREATED, Json(folder)).into_response())
}

async fn order_favorite_folders(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<FolderOrderBody>,
) -> Result<Response, ApiError> {
    personal::order_folders(&state.pool, user_id, id, body.ids).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn rename_favorite_folder(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<FolderBody>,
) -> Result<Response, ApiError> {
    Ok(Json(personal::rename_folder(&state.pool, user_id, id, &body.name).await?).into_response())
}

async fn delete_favorite_folder(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let moved = personal::delete_folder(&state.pool, user_id, id).await?;
    Ok(Json(json!({"movedToTopLevel": moved})).into_response())
}

async fn move_favorite(
    State(state): State<AppState>,
    Path((id, kind, target)): Path<(Uuid, String, Uuid)>,
    Actor(user_id): Actor,
    Body(body): Body<MoveFavoriteBody>,
) -> Result<Response, ApiError> {
    personal::move_favorite(&state.pool, user_id, id, &kind, target, body.folder_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
