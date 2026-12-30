//! Automation rule management: list, edit the draft, validate, activate (approve), disable, re-approve.
//! Everything is decided in `penfii_core::automation`; these handlers only map HTTP to it.

use crate::extract::Path;
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use penfii_contracts::{
    AutomationPreviewRequest, ConfirmAutomationScopeRequest, CreateAutomationRuleRequest,
    RunAutomationRuleRequest, UpdateAutomationRuleRequest,
};
use penfii_core::automation::{history, manual, rules, templates};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{Actor, Body, Q};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/workspaces/{id}/automation/rules", get(list_rules))
        .route("/v1/automation/rules", post(create_rule))
        .route(
            "/v1/workspaces/{id}/automation/owner-candidates",
            get(owner_candidates),
        )
        .route(
            "/v1/projects/{id}/automation/manual-rules",
            get(list_manual_rules),
        )
        .route("/v1/automation/rules/{id}/run", post(run_rule))
        .route("/v1/automation/templates", get(list_templates))
        .route(
            "/v1/automation/templates/{id}/create",
            post(create_from_template),
        )
        .route(
            "/v1/workspaces/{id}/automation/runs",
            get(list_workspace_runs),
        )
        .route("/v1/automation/rules/{id}/runs", get(list_runs))
        .route("/v1/automation/rules/{id}/preview", post(preview_rule))
        .route("/v1/automation/runs/{id}", get(get_run))
        .route("/v1/automation/runs/{id}/retry", post(retry_run))
        .route(
            "/v1/automation/rules/{id}",
            get(get_rule).patch(update_rule).delete(delete_rule),
        )
        .route("/v1/automation/rules/{id}/validate", post(validate_rule))
        .route("/v1/automation/rules/{id}/activate", post(activate_rule))
        .route(
            "/v1/automation/rules/{id}/deactivate",
            post(deactivate_rule),
        )
        .route("/v1/automation/rules/{id}/enable", post(enable_rule))
        .route(
            "/v1/automation/rules/{id}/reapproval",
            get(reapproval_preview),
        )
        .route("/v1/automation/rules/{id}/reapprove", post(reapprove_rule))
        .route("/v1/automation/rules/{id}/duplicate", post(duplicate_rule))
        .route("/v1/automation/rules/{id}/versions", get(list_versions))
        .route(
            "/v1/automation/rules/{id}/versions/{versionNo}/restore",
            post(restore_version),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    project_id: Option<Uuid>,
    state: Option<String>,
    q: Option<String>,
}

async fn list_rules(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(actor): Actor,
    Q(query): Q<ListQuery>,
) -> Result<Response, ApiError> {
    let rules = rules::list_rules(
        &state.pool,
        actor,
        workspace_id,
        query.project_id,
        query.state.as_deref(),
        query.q.as_deref(),
    )
    .await?;
    Ok(Json(json!({ "rules": rules })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateQuery {
    project_id: Option<Uuid>,
    q: Option<String>,
}

async fn owner_candidates(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(actor): Actor,
    Q(query): Q<CandidateQuery>,
) -> Result<Response, ApiError> {
    let people = rules::owner_candidates(
        &state.pool,
        actor,
        workspace_id,
        query.project_id,
        query.q.as_deref(),
    )
    .await?;
    Ok(Json(json!({ "people": people })).into_response())
}

async fn create_rule(
    State(state): State<AppState>,
    Actor(actor): Actor,
    Body(body): Body<CreateAutomationRuleRequest>,
) -> Result<Response, ApiError> {
    let rule = rules::create_rule(&state.pool, actor, body).await?;
    Ok((StatusCode::CREATED, Json(rule)).into_response())
}

async fn get_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(rules::get_rule(&state.pool, actor, id).await?).into_response())
}

async fn update_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<UpdateAutomationRuleRequest>,
) -> Result<Response, ApiError> {
    Ok(Json(rules::update_rule(&state.pool, actor, id, body).await?).into_response())
}

async fn delete_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    rules::delete_rule(&state.pool, actor, id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn validate_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(rules::validate_rule(&state.pool, actor, id).await?).into_response())
}

async fn activate_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<ConfirmAutomationScopeRequest>,
) -> Result<Response, ApiError> {
    let rule = rules::activate_rule(&state.pool, actor, id, &body.confirm_scope_hash).await?;
    Ok(Json(rule).into_response())
}

async fn deactivate_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(rules::deactivate_rule(&state.pool, actor, id).await?).into_response())
}

async fn enable_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<ConfirmAutomationScopeRequest>,
) -> Result<Response, ApiError> {
    let rule = rules::enable_rule(&state.pool, actor, id, &body.confirm_scope_hash).await?;
    Ok(Json(rule).into_response())
}

async fn reapproval_preview(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(rules::reapproval_preview(&state.pool, actor, id).await?).into_response())
}

async fn reapprove_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<ConfirmAutomationScopeRequest>,
) -> Result<Response, ApiError> {
    let rule = rules::reapprove_rule(&state.pool, actor, id, &body.confirm_scope_hash).await?;
    Ok(Json(rule).into_response())
}

async fn duplicate_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    let rule = rules::duplicate_rule(&state.pool, actor, id).await?;
    Ok((StatusCode::CREATED, Json(rule)).into_response())
}

async fn list_versions(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    let versions = rules::list_versions(&state.pool, actor, id).await?;
    Ok(Json(json!({ "versions": versions })).into_response())
}

async fn restore_version(
    State(state): State<AppState>,
    Path((id, version_no)): Path<(Uuid, i32)>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    let rule = rules::restore_version_as_draft(&state.pool, actor, id, version_no).await?;
    Ok(Json(rule).into_response())
}

async fn list_manual_rules(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(manual::list_manual(&state.pool, actor, id).await?).into_response())
}

async fn run_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<RunAutomationRuleRequest>,
) -> Result<Response, ApiError> {
    let accepted = manual::run_manual(&state.pool, actor, id, body).await?;
    Ok((StatusCode::ACCEPTED, Json(accepted)).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunsQuery {
    state: Option<String>,
    from: Option<chrono::DateTime<chrono::Utc>>,
    to: Option<chrono::DateTime<chrono::Utc>>,
    limit: Option<i64>,
}

impl RunsQuery {
    fn filter(&self) -> history::RunFilter {
        history::RunFilter {
            state: self.state.clone().filter(|s| !s.is_empty()),
            from: self.from,
            to: self.to,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRunsQuery {
    rule_id: Option<Uuid>,
    state: Option<String>,
    from: Option<chrono::DateTime<chrono::Utc>>,
    to: Option<chrono::DateTime<chrono::Utc>>,
    limit: Option<i64>,
}

async fn list_workspace_runs(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Q(query): Q<WorkspaceRunsQuery>,
) -> Result<Response, ApiError> {
    let filter = history::RunFilter {
        state: query.state.clone().filter(|s| !s.is_empty()),
        from: query.from,
        to: query.to,
    };
    let runs = history::list_workspace_runs(
        &state.pool,
        actor,
        id,
        query.rule_id,
        &filter,
        query.limit.unwrap_or(100),
    )
    .await?;
    Ok(Json(runs).into_response())
}

async fn list_runs(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Q(query): Q<RunsQuery>,
) -> Result<Response, ApiError> {
    let runs = history::list_runs(
        &state.pool,
        actor,
        id,
        &query.filter(),
        query.limit.unwrap_or(50),
    )
    .await?;
    Ok(Json(runs).into_response())
}

async fn get_run(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(history::get_run(&state.pool, actor, id).await?).into_response())
}

async fn retry_run(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
) -> Result<Response, ApiError> {
    Ok((
        StatusCode::ACCEPTED,
        Json(history::retry_run(&state.pool, actor, id).await?),
    )
        .into_response())
}

async fn preview_rule(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(actor): Actor,
    Body(body): Body<AutomationPreviewRequest>,
) -> Result<Response, ApiError> {
    Ok(Json(
        history::preview(
            &state.pool,
            actor,
            id,
            body.ticket_id,
            body.example_event.as_ref(),
        )
        .await?,
    )
    .into_response())
}

async fn list_templates(Actor(_actor): Actor) -> Result<Response, ApiError> {
    Ok(Json(penfii_contracts::AutomationTemplates {
        templates: templates::catalog(),
    })
    .into_response())
}

async fn create_from_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Actor(actor): Actor,
    Body(body): Body<penfii_contracts::CreateFromTemplateRequest>,
) -> Result<Response, ApiError> {
    let rule = templates::create_from_template_with(
        &state.pool,
        actor,
        &id,
        body.workspace_id,
        body.project_id,
        body.name,
        body.description,
        body.owner_user_id,
        &body.inputs,
        body.locale.as_deref(),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(rule)).into_response())
}
