//! Ticket templates (PFI-150) and label groups (PFI-169): Project settings that shape how Tickets are made and labelled.

use crate::extract::Path;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use penfii_core::work::{self, TemplateInput, TemplateUpdate, label_groups};
use uuid::Uuid;

use super::key;
use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Actor, Body, MdBody, present_or_null};

use axum::Router;
use axum::routing::{get, patch, post};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/projects/{id}/ticket-templates",
            get(list_templates).post(create_template),
        )
        .route(
            "/v1/ticket-templates/{id}",
            get(get_template)
                .patch(update_template)
                .delete(delete_template),
        )
        .route(
            "/v1/projects/{id}/label-groups",
            get(list_label_groups).post(create_label_group),
        )
        .route(
            "/v1/label-groups/{id}",
            patch(update_label_group).delete(delete_label_group),
        )
        .route("/v1/labels/{id}/commands/move", post(move_label))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CreateTemplateBody {
    name: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    description_md: String,
    type_id: Option<Uuid>,
    priority: Option<String>,
    assignee_id: Option<Uuid>,
    #[serde(default)]
    label_ids: Vec<Uuid>,
    estimate: Option<String>,
    #[serde(default)]
    is_default: bool,
}

impl extract::Renamed for CreateTemplateBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("description", "descriptionMd")];
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct UpdateTemplateBody {
    expected_version: i64,
    name: Option<String>,
    summary: Option<String>,
    title: Option<String>,
    description_md: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    type_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "present_or_null")]
    priority: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_or_null")]
    assignee_id: Option<Option<Uuid>>,
    label_ids: Option<Vec<Uuid>>,
    #[serde(default, deserialize_with = "present_or_null")]
    estimate: Option<Option<String>>,
    is_default: Option<bool>,
}

impl extract::Renamed for UpdateTemplateBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("description", "descriptionMd")];
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionQuery {
    expected_version: i64,
}

async fn list_templates(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::list_templates(&state.pool, user_id, project_id).await?).into_response())
}

async fn create_template(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    MdBody(body): MdBody<CreateTemplateBody>,
) -> Result<Response, ApiError> {
    let template = work::create_template(
        &state.pool,
        user_id,
        project_id,
        TemplateInput {
            name: body.name,
            summary: body.summary,
            title: body.title,
            description_md: body.description_md,
            type_id: body.type_id,
            priority: body.priority,
            assignee_id: body.assignee_id,
            label_ids: body.label_ids,
            estimate: body.estimate,
            is_default: body.is_default,
        },
        &key(&headers)?,
    )
    .await?;
    Ok(markdown_template(StatusCode::CREATED, &template))
}

async fn get_template(
    State(state): State<AppState>,
    Path(template_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let template = work::get_template(&state.pool, user_id, template_id).await?;
    Ok(markdown_template(StatusCode::OK, &template))
}

async fn update_template(
    State(state): State<AppState>,
    Path(template_id): Path<Uuid>,
    Actor(user_id): Actor,
    MdBody(body): MdBody<UpdateTemplateBody>,
) -> Result<Response, ApiError> {
    let template = work::update_template(
        &state.pool,
        user_id,
        template_id,
        body.expected_version,
        TemplateUpdate {
            name: body.name,
            summary: body.summary,
            title: body.title,
            description_md: body.description_md,
            type_id: body.type_id,
            priority: body.priority,
            assignee_id: body.assignee_id,
            label_ids: body.label_ids,
            estimate: body.estimate,
            is_default: body.is_default,
        },
    )
    .await?;
    Ok(markdown_template(StatusCode::OK, &template))
}

async fn delete_template(
    State(state): State<AppState>,
    Path(template_id): Path<Uuid>,
    extract::Q(query): extract::Q<VersionQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    work::delete_template(&state.pool, user_id, template_id, query.expected_version).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn markdown_template(status: StatusCode, template: &penfii_contracts::TicketTemplate) -> Response {
    crate::markdown_json(
        status,
        serde_json::to_value(template).unwrap_or_default(),
        "descriptionMd",
    )
}

// Label groups ---------------------------------------------------------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateGroupBody {
    name: String,
    #[serde(default = "multiple")]
    selection: String,
}

fn multiple() -> String {
    "MULTIPLE".into()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateGroupBody {
    expected_version: i64,
    name: Option<String>,
    selection: Option<String>,
    position: Option<i32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveLabelBody {
    /// The group to put the label in; `null` takes it out of its group.
    group_id: Option<Uuid>,
}

async fn list_label_groups(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(label_groups::list_groups(&state.pool, user_id, project_id).await?).into_response())
}

async fn create_label_group(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<CreateGroupBody>,
) -> Result<Response, ApiError> {
    let group = label_groups::create_group(
        &state.pool,
        user_id,
        project_id,
        &body.name,
        &body.selection,
        &key(&headers)?,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(group)).into_response())
}

async fn update_label_group(
    State(state): State<AppState>,
    Path(group_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<UpdateGroupBody>,
) -> Result<Response, ApiError> {
    let group = label_groups::update_group(
        &state.pool,
        user_id,
        group_id,
        body.expected_version,
        label_groups::GroupUpdate {
            name: body.name,
            selection: body.selection,
            position: body.position,
        },
    )
    .await?;
    Ok(Json(group).into_response())
}

async fn delete_label_group(
    State(state): State<AppState>,
    Path(group_id): Path<Uuid>,
    extract::Q(query): extract::Q<VersionQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    label_groups::delete_group(&state.pool, user_id, group_id, query.expected_version).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn move_label(
    State(state): State<AppState>,
    Path(label_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<MoveLabelBody>,
) -> Result<Response, ApiError> {
    let label = label_groups::move_label(&state.pool, user_id, label_id, body.group_id).await?;
    Ok(Json(label).into_response())
}
