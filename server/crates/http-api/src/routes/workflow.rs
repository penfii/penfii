//! A Project's workflow states.

use crate::extract::Path;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use penfii_core::platform::ChangeNotice;
use penfii_core::work::workflow_definition::{self as definition, DraftBody, DraftTransition};
use penfii_core::work::{self, StateInput, StateUpdate};
use serde_json::json;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{Actor, Body, Q, present_or_null};

use axum::Router;
use axum::routing::put;
use axum::routing::{get, patch, post};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/projects/{id}/workflow", get(project_workflow))
        .route(
            "/v1/projects/{id}/workflow/draft",
            put(save_workflow_draft).delete(delete_workflow_draft),
        )
        .route(
            "/v1/projects/{id}/workflow/validate",
            post(validate_workflow),
        )
        .route("/v1/projects/{id}/workflow/apply", post(apply_workflow))
        .route(
            "/v1/projects/{id}/workflow/states",
            post(create_workflow_state),
        )
        .route(
            "/v1/projects/{id}/workflow/states/{state_id}",
            patch(update_workflow_state).delete(delete_workflow_state),
        )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CreateStateBody {
    expected_workflow_version: i64,
    name: String,
    category: String,
    position: i32,
    #[serde(default)]
    is_initial: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct UpdateStateBody {
    expected_workflow_version: i64,
    name: Option<String>,
    category: Option<String>,
    position: Option<i32>,
    is_initial: Option<bool>,
    #[serde(default, deserialize_with = "present_or_null")]
    wip_limit: Option<Option<i32>>,
}

async fn project_workflow(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(definition::definition(&state.pool, project_id, user_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct SaveDraftBody {
    base_version: i64,
    // The fields of `DraftBody`, written out: `flatten` cannot refuse an unknown field.
    mode: String,
    transitions: Vec<DraftTransition>,
}

async fn save_workflow_draft(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(actor_id): Actor,
    Body(body): Body<SaveDraftBody>,
) -> Result<Response, ApiError> {
    let draft = definition::save_draft(
        &state.pool,
        actor_id,
        project_id,
        body.base_version,
        DraftBody {
            mode: body.mode,
            transitions: body.transitions,
        },
    )
    .await?;
    Ok(Json(draft).into_response())
}

async fn delete_workflow_draft(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(actor_id): Actor,
) -> Result<Response, ApiError> {
    definition::delete_draft(&state.pool, actor_id, project_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn validate_workflow(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(actor_id): Actor,
    Body(body): Body<DraftBody>,
) -> Result<Response, ApiError> {
    Ok(Json(definition::validate(&state.pool, actor_id, project_id, body).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct ApplyBody {
    expected_workflow_version: i64,
    #[serde(default)]
    acknowledged_warnings: Vec<String>,
    mode: String,
    transitions: Vec<DraftTransition>,
}

async fn apply_workflow(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(actor_id): Actor,
    Body(body): Body<ApplyBody>,
) -> Result<Response, ApiError> {
    let applied = definition::apply(
        &state.pool,
        actor_id,
        project_id,
        body.expected_workflow_version,
        DraftBody {
            mode: body.mode,
            transitions: body.transitions,
        },
        &body.acknowledged_warnings,
    )
    .await?;
    state.publish([ChangeNotice::Project {
        project_id,
        change_seq: None,
        write_id: None,
    }]);
    Ok(Json(applied).into_response())
}

async fn create_workflow_state(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(actor_id): Actor,
    Body(body): Body<CreateStateBody>,
) -> Result<Response, ApiError> {
    let (version, state_row) = work::create_state(
        &state.pool,
        actor_id,
        project_id,
        body.expected_workflow_version,
        StateInput {
            name: body.name,
            category: body.category,
            position: body.position,
            is_initial: body.is_initial,
        },
    )
    .await?;
    state.publish([ChangeNotice::Project {
        project_id,
        change_seq: None,
        write_id: None,
    }]);
    Ok((
        StatusCode::CREATED,
        Json(json!({"version":version,"state":state_row})),
    )
        .into_response())
}

async fn update_workflow_state(
    State(state): State<AppState>,
    Path((project_id, state_id)): Path<(Uuid, Uuid)>,
    Actor(actor_id): Actor,
    Body(body): Body<UpdateStateBody>,
) -> Result<Response, ApiError> {
    let (version, state_row) = work::update_state(
        &state.pool,
        actor_id,
        project_id,
        state_id,
        body.expected_workflow_version,
        StateUpdate {
            name: body.name,
            category: body.category,
            position: body.position,
            is_initial: body.is_initial,
            wip_limit: body.wip_limit,
        },
    )
    .await?;
    state.publish([ChangeNotice::Project {
        project_id,
        change_seq: None,
        write_id: None,
    }]);
    Ok(Json(json!({"version":version,"state":state_row})).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteStateQuery {
    expected_workflow_version: i64,
}

async fn delete_workflow_state(
    State(state): State<AppState>,
    Path((project_id, state_id)): Path<(Uuid, Uuid)>,
    Q(query): Q<DeleteStateQuery>,
    Actor(actor_id): Actor,
) -> Result<Response, ApiError> {
    let version = work::delete_state(
        &state.pool,
        actor_id,
        project_id,
        state_id,
        query.expected_workflow_version,
    )
    .await?;
    state.publish([ChangeNotice::Project {
        project_id,
        change_seq: None,
        write_id: None,
    }]);
    Ok(Json(json!({"version":version})).into_response())
}
