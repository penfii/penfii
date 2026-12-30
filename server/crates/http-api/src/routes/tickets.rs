//! Tickets: the Board, Labels, the Ticket commands, comments, revisions and activity.

use crate::extract::Path;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, NaiveDate, Utc};
use penfii_core::work::plan_fields;
use penfii_core::work::{self, TicketInput, TicketUpdate};
use serde_json::Value;
use uuid::Uuid;

use super::key;
use crate::AppState;
use crate::error::ApiError;
use crate::extract::{self, Actor, Body, MdBody, RawJson, present_or_null};

use axum::Router;
use axum::routing::{get, patch, post};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/projects/{id}/board", get(project_board))
        .route("/v1/projects/{id}/board/cards", get(project_board_cards))
        .route(
            "/v1/projects/{id}/labels",
            get(project_labels).post(create_project_label),
        )
        .route(
            "/v1/projects/{id}/tickets",
            get(project_tickets).post(create_ticket),
        )
        .route("/v1/projects/{id}/activity", get(project_activity))
        .route("/v1/tickets/{id}", get(get_ticket).patch(update_ticket))
        .route(
            "/v1/tickets/{id}/comments",
            get(ticket_comments).post(create_ticket_comment),
        )
        .route(
            "/v1/tickets/{id}/comments/{commentId}",
            patch(edit_ticket_comment).delete(delete_ticket_comment),
        )
        .route(
            "/v1/tickets/{id}/commands/change-status",
            post(change_ticket_status),
        )
        .route("/v1/tickets/{id}/transitions", get(ticket_transitions))
        .route("/v1/tickets/{id}/revisions", get(ticket_revisions))
        .route(
            "/v1/tickets/{id}/revisions/{revision_no}",
            get(ticket_revision_detail),
        )
        .route("/v1/tickets/{id}/children", get(ticket_children))
        .route(
            "/v1/tickets/{id}/child-candidates",
            get(ticket_child_candidates),
        )
        .route("/v1/tickets/{id}/activity", get(ticket_activity))
        .route("/v1/tickets/{id}/commands/restore", post(restore_ticket))
        .route("/v1/tickets/{id}/commands/copy", post(copy_ticket))
        .route(
            "/v1/tickets/{id}/mirrors",
            get(list_mirrors).post(add_mirror),
        )
        .route(
            "/v1/tickets/{id}/mirrors/{mirror_id}",
            patch(place_mirror).delete(remove_mirror),
        )
        .route(
            "/v1/tickets/{id}/commands/move-to-project",
            post(move_ticket_to_project),
        )
        .route(
            "/v1/workspaces/{id}/tickets/by-key/{key}",
            get(ticket_by_key),
        )
        .route(
            "/v1/tickets/{id}/watchers",
            get(ticket_watchers).post(add_ticket_watcher),
        )
        .route(
            "/v1/tickets/{id}/watchers/{userId}",
            axum::routing::delete(remove_ticket_watcher),
        )
        .route(
            "/v1/workspaces/{id}/ticket-field-settings",
            get(ticket_field_settings).put(put_ticket_field_settings),
        )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CreateTicketBody {
    title: String,
    #[serde(default)]
    description_md: String,
    #[serde(default = "default_hierarchy")]
    hierarchy_kind: String,
    parent_id: Option<Uuid>,
    channel_id: Option<Uuid>,
    status_id: Option<Uuid>,
    assignee_id: Option<Uuid>,
    priority: Option<String>,
    due_on: Option<NaiveDate>,
    #[serde(default)]
    label_ids: Vec<Uuid>,
    type_id: Option<Uuid>,
    estimate: Option<EstimateBody>,
    schedule: Option<ScheduleBody>,
    #[serde(default)]
    file_ids: Vec<Uuid>,
    origin_message_id: Option<Uuid>,
    derived_from: Option<DerivedFromBody>,
    requester_id: Option<Uuid>,
}

/// The Doc (or Doc comment) a Ticket's title, quote and link were taken from (PFI-105).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DerivedFromBody {
    doc_id: Uuid,
    comment_id: Option<Uuid>,
}

/// An estimate as sent: a decimal string and, optionally, the unit it is written in.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct EstimateBody {
    value: String,
    unit: Option<String>,
}

impl From<EstimateBody> for plan_fields::EstimateInput {
    fn from(body: EstimateBody) -> Self {
        Self {
            value: body.value,
            unit: body.unit,
        }
    }
}

/// A schedule as sent. A `plannedEndAt` echoed back from a read is ignored: the end is derived.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct ScheduleBody {
    /// Accepted from a caller that echoes a read back, and not used.
    #[serde(default, rename = "plannedEndAt")]
    _planned_end_at: Option<serde::de::IgnoredAny>,
    planned_start_at: Option<DateTime<Utc>>,
    duration_minutes: Option<i64>,
    #[serde(default)]
    is_schedule_milestone: bool,
}

impl From<ScheduleBody> for plan_fields::ScheduleInput {
    fn from(body: ScheduleBody) -> Self {
        Self {
            planned_start_at: body.planned_start_at,
            duration_minutes: body.duration_minutes,
            is_schedule_milestone: body.is_schedule_milestone,
        }
    }
}

fn default_hierarchy() -> String {
    "TASK".into()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct UpdateTicketBody {
    expected_revision: i64,
    title: Option<String>,
    description_md: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    assignee_id: Option<Option<Uuid>>,
    requester_id: Option<Uuid>,
    #[serde(default, deserialize_with = "present_or_null")]
    priority: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_or_null")]
    due_on: Option<Option<NaiveDate>>,
    label_ids: Option<Vec<Uuid>>,
    #[serde(default, deserialize_with = "present_or_null")]
    parent_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "present_or_null")]
    type_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "present_or_null")]
    estimate: Option<Option<EstimateBody>>,
    #[serde(default, deserialize_with = "present_or_null")]
    schedule: Option<Option<ScheduleBody>>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct RestoreTicketBody {
    expected_revision: i64,
    source_revision: i64,
    fields: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageQuery {
    limit: Option<i64>,
    before: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct ChangeStatusBody {
    expected_revision: i64,
    status_id: Uuid,
    /// The path to take when several lead to `statusId` (see `GET /v1/tickets/{id}/transitions`).
    #[serde(default)]
    transition_id: Option<Uuid>,
    /// Values for the fields the path asks for, keyed by field name.
    #[serde(default)]
    inputs: serde_json::Map<String, Value>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    comment: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct EditCommentBody {
    expected_version: Option<i64>,
    #[serde(default)]
    body_md: String,
    #[serde(default)]
    file_ids: Vec<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CreateCommentBody {
    #[serde(default)]
    body_md: String,
    #[serde(default)]
    file_ids: Vec<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CreateProjectLabelBody {
    name: String,
    color: Option<String>,
}

async fn project_board(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::board(&state.pool, project_id, user_id).await?).into_response())
}

#[derive(serde::Deserialize)]
struct BoardCardsQuery {
    /// Ticket ids, separated by commas.
    ids: String,
}

async fn project_board_cards(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
    extract::Q(query): extract::Q<BoardCardsQuery>,
) -> Result<Response, ApiError> {
    let ids = query
        .ids
        .split(',')
        .map(|id| Uuid::parse_str(id.trim()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| penfii_core::CoreError::validation("ids must be Ticket ids"))?;
    Ok(Json(work::board_cards(&state.pool, project_id, user_id, &ids).await?).into_response())
}

async fn project_labels(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::project_labels(&state.pool, user_id, project_id).await?).into_response())
}

async fn create_project_label(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<CreateProjectLabelBody>,
) -> Result<Response, ApiError> {
    let label =
        work::create_project_label(&state.pool, user_id, project_id, &body.name, body.color)
            .await?;
    Ok((StatusCode::CREATED, Json(label)).into_response())
}

async fn project_tickets(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let tickets = work::full_board(&state.pool, project_id, user_id)
        .await?
        .into_tickets();
    Ok(Json(tickets).into_response())
}

async fn create_ticket(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    MdBody(body): MdBody<CreateTicketBody>,
) -> Result<Response, ApiError> {
    let (ticket, change) = work::create_ticket(
        &state.pool,
        user_id,
        project_id,
        TicketInput {
            title: body.title,
            description: body.description_md,
            hierarchy_kind: body.hierarchy_kind,
            parent_id: body.parent_id,
            channel_id: body.channel_id,
            status_id: body.status_id,
            assignee_id: body.assignee_id,
            requester_id: body.requester_id,
            priority: body.priority,
            due_on: body.due_on,
            label_ids: body.label_ids,
            type_id: body.type_id,
            estimate: body.estimate.map(Into::into),
            schedule: body.schedule.map(Into::into),
            file_ids: body.file_ids,
            origin_message_id: body.origin_message_id,
            derived_from: body.derived_from.map(|from| {
                penfii_core::docs::ticket_source::DerivedFrom {
                    doc_id: from.doc_id,
                    comment_id: from.comment_id,
                }
            }),
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok((StatusCode::CREATED, Json(ticket)).into_response())
}

async fn update_ticket(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    MdBody(body): MdBody<UpdateTicketBody>,
) -> Result<Response, ApiError> {
    let (ticket, change) = work::update_ticket(
        &state.pool,
        user_id,
        ticket_id,
        body.expected_revision,
        TicketUpdate {
            title: body.title,
            description: body.description_md,
            assignee_id: body.assignee_id,
            requester_id: body.requester_id,
            priority: body.priority,
            due_on: body.due_on,
            label_ids: body.label_ids,
            parent_id: body.parent_id,
            type_id: body.type_id,
            estimate: body.estimate.map(|e| e.map(Into::into)),
            schedule: body.schedule.map(|s| s.map(Into::into)),
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok(Json(ticket).into_response())
}

async fn get_ticket(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let ticket = work::get_ticket(&state.pool, user_id, ticket_id).await?;
    let content = ticket.description_md.clone();
    Ok(crate::markdown_etag(
        Json(ticket).into_response(),
        Some(&content),
    ))
}

async fn ticket_comments(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::comments(&state.pool, user_id, ticket_id).await?).into_response())
}

async fn create_ticket_comment(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
    headers: HeaderMap,
    MdBody(body): MdBody<CreateCommentBody>,
) -> Result<Response, ApiError> {
    let key = extract::optional_idempotency_key(&headers)?;
    let (comment, change) = work::create_comment(
        &state.pool,
        user_id,
        ticket_id,
        body.body_md,
        &body.file_ids,
        key.as_deref(),
    )
    .await?;
    // A retry that found its comment already made has no notice: the first request sent it.
    state.publish(change);
    Ok((StatusCode::CREATED, Json(comment)).into_response())
}

async fn edit_ticket_comment(
    State(state): State<AppState>,
    Path((ticket_id, comment_id)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
    MdBody(body): MdBody<EditCommentBody>,
) -> Result<Response, ApiError> {
    let (comment, change) = work::edit_comment_versioned(
        &state.pool,
        user_id,
        ticket_id,
        comment_id,
        body.body_md,
        body.expected_version,
        &body.file_ids,
    )
    .await?;
    state.publish([change]);
    Ok(Json(comment).into_response())
}

async fn delete_ticket_comment(
    State(state): State<AppState>,
    Path((ticket_id, comment_id)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let change = work::delete_comment(&state.pool, user_id, ticket_id, comment_id).await?;
    state.publish([change]);
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn change_ticket_status(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<ChangeStatusBody>,
) -> Result<Response, ApiError> {
    let request = work::TransitionRequest {
        transition_id: body.transition_id,
        inputs: body.inputs,
        reason: body.reason,
        comment: body.comment,
    };
    let (ticket, change) = work::transition_ticket(
        &state.pool,
        user_id,
        ticket_id,
        body.expected_revision,
        body.status_id,
        &request,
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok(Json(ticket).into_response())
}

async fn ticket_revisions(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    extract::Q(page): extract::Q<PageQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let before = page
        .before
        .as_deref()
        .map(|text| {
            text.parse::<i64>()
                .map_err(|_| ApiError::validation("invalid before"))
        })
        .transpose()?;
    Ok(
        Json(work::revisions(&state.pool, user_id, ticket_id, page.limit, before).await?)
            .into_response(),
    )
}

async fn ticket_revision_detail(
    State(state): State<AppState>,
    Path((ticket_id, revision_no)): Path<(Uuid, i64)>,
    extract::Q(query): extract::Q<RevisionQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let snapshot = match query.include.as_deref() {
        None => false,
        Some("snapshot") => true,
        Some(_) => return Err(ApiError::validation("include can only be snapshot")),
    };
    Ok(
        Json(work::revision_detail(&state.pool, user_id, ticket_id, revision_no, snapshot).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
struct RevisionQuery {
    include: Option<String>,
}

async fn restore_ticket(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<RestoreTicketBody>,
) -> Result<Response, ApiError> {
    let (ticket, change) = work::restore_ticket(
        &state.pool,
        user_id,
        ticket_id,
        body.expected_revision,
        work::RestoreInput {
            source_revision: body.source_revision,
            fields: body.fields,
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok(Json(ticket).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransitionsQuery {
    to_status_id: Option<Uuid>,
}

/// The paths from the Ticket's State and what each asks for (a dry run; nothing is written).
async fn ticket_transitions(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    extract::Q(query): extract::Q<TransitionsQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(work::transition_options(&state.pool, user_id, ticket_id, query.to_status_id).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChildCandidatesQuery {
    q: Option<String>,
    limit: Option<i64>,
}

async fn ticket_child_candidates(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    extract::Q(query): extract::Q<ChildCandidatesQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(
        work::child_candidates::child_candidates(
            &state.pool,
            user_id,
            ticket_id,
            query.q.as_deref(),
            query.limit,
        )
        .await?,
    )
    .into_response())
}

async fn ticket_children(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::children(&state.pool, user_id, ticket_id).await?).into_response())
}

async fn ticket_activity(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    extract::Q(page): extract::Q<PageQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(
        work::ticket_activity(
            &state.pool,
            user_id,
            ticket_id,
            page.limit,
            page.before.as_deref(),
        )
        .await?,
    )
    .into_response())
}

async fn project_activity(
    State(state): State<AppState>,
    Path(project_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(work::activity(&state.pool, user_id, project_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct CopyTicketBody {
    target_project_id: Uuid,
    title: Option<String>,
    #[serde(default)]
    include: work::CopyInclude,
    status_id: Option<Uuid>,
}

async fn copy_ticket(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<CopyTicketBody>,
) -> Result<Response, ApiError> {
    let (result, change) = work::copy_ticket(
        &state.pool,
        state.objects.as_ref(),
        user_id,
        ticket_id,
        work::CopyInput {
            target_project_id: body.target_project_id,
            title: body.title,
            include: body.include,
            status_id: body.status_id,
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct MirrorPlacementBody {
    after_id: Option<Uuid>,
    before_id: Option<Uuid>,
    position: Option<String>,
}

fn mirror_placement(
    body: Option<MirrorPlacementBody>,
) -> Result<penfii_core::planning::Placement, ApiError> {
    use penfii_core::planning::Placement;
    let body = body.unwrap_or_default();
    match (body.after_id, body.before_id, body.position.as_deref()) {
        (None, None, None) => Ok(Placement::Keep),
        (Some(id), None, None) => Ok(Placement::After(id)),
        (None, Some(id), None) => Ok(Placement::Before(id)),
        (None, None, Some("first")) => Ok(Placement::First),
        (None, None, Some("last")) => Ok(Placement::Last),
        _ => Err(ApiError::validation(
            "give one of afterId, beforeId or position (first, last)",
        )),
    }
}

async fn list_mirrors(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = work::mirror::list_mirrors(&state.pool, user_id, ticket_id).await?;
    Ok(Json(serde_json::json!({"items": items})).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct AddMirrorBody {
    project_id: Uuid,
    status_id: Uuid,
    placement: Option<MirrorPlacementBody>,
}

async fn add_mirror(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<AddMirrorBody>,
) -> Result<Response, ApiError> {
    let (mirror, change) = work::mirror::add_mirror(
        &state.pool,
        user_id,
        ticket_id,
        work::mirror::MirrorAdd {
            project_id: body.project_id,
            status_id: body.status_id,
            placement: mirror_placement(body.placement)?,
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok((StatusCode::CREATED, Json(mirror)).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct PlaceMirrorBody {
    status_id: Option<Uuid>,
    placement: Option<MirrorPlacementBody>,
    expected_version: Option<i64>,
}

async fn place_mirror(
    State(state): State<AppState>,
    Path((ticket_id, mirror_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    Body(body): Body<PlaceMirrorBody>,
) -> Result<Response, ApiError> {
    let (mirror, change) = work::mirror::place_mirror(
        &state.pool,
        user_id,
        ticket_id,
        mirror_id,
        work::mirror::MirrorPlace {
            status_id: body.status_id,
            placement: mirror_placement(body.placement)?,
            expected_version: body.expected_version,
        },
        &key(&headers)?,
    )
    .await?;
    state.publish(change);
    Ok(Json(mirror).into_response())
}

async fn remove_mirror(
    State(state): State<AppState>,
    Path((ticket_id, mirror_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let change =
        work::mirror::remove_mirror(&state.pool, user_id, ticket_id, mirror_id, &key(&headers)?)
            .await?;
    state.publish(change);
    Ok(Json(serde_json::json!({"removed": true})).into_response())
}

async fn move_ticket_to_project(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user_id): Actor,
    RawJson(raw): RawJson,
) -> Result<Response, ApiError> {
    // MCP reads the same type from all of a tool's arguments, so the type cannot refuse unknown keys itself.
    extract::refuse_unknown_keys(&raw, &work::MoveInput::default())?;
    let body: work::MoveInput = extract::parse(raw)?;
    let (result, notices) =
        work::move_to_project(&state.pool, user_id, ticket_id, body, &key(&headers)?).await?;
    for notice in notices {
        state.publish(Some(notice));
    }
    Ok(Json(result).into_response())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TicketByKey {
    ticket: penfii_contracts::Ticket,
    requested_key: String,
    matched_by: &'static str,
}

async fn ticket_by_key(
    State(state): State<AppState>,
    Path((workspace_id, ticket_key)): Path<(Uuid, String)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let (ticket, matched_by) =
        work::resolve_key(&state.pool, user_id, workspace_id, &ticket_key).await?;
    Ok(Json(TicketByKey {
        ticket,
        requested_key: ticket_key,
        matched_by,
    })
    .into_response())
}

async fn ticket_watchers(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(penfii_core::work::ticket_watchers::list(&state.pool, user_id, ticket_id).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct AddWatcherBody {
    user_id: Uuid,
}

async fn add_ticket_watcher(
    State(state): State<AppState>,
    Path(ticket_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<AddWatcherBody>,
) -> Result<Response, ApiError> {
    let watchers =
        penfii_core::work::ticket_watchers::add(&state.pool, user_id, ticket_id, body.user_id)
            .await?;
    Ok(Json(watchers).into_response())
}

async fn remove_ticket_watcher(
    State(state): State<AppState>,
    Path((ticket_id, watcher_id)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let watchers =
        penfii_core::work::ticket_watchers::remove(&state.pool, user_id, ticket_id, watcher_id)
            .await?;
    Ok(Json(watchers).into_response())
}

async fn ticket_field_settings(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(penfii_core::work::ticket_fields::get(&state.pool, user_id, workspace_id).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct PutFieldSettingsBody {
    expected_version: i64,
    groups: Vec<penfii_core::work::ticket_fields::GroupInput>,
}

async fn put_ticket_field_settings(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user_id): Actor,
    Body(body): Body<PutFieldSettingsBody>,
) -> Result<Response, ApiError> {
    Ok(Json(
        penfii_core::work::ticket_fields::put(
            &state.pool,
            user_id,
            workspace_id,
            body.expected_version,
            body.groups,
        )
        .await?,
    )
    .into_response())
}

impl extract::Renamed for CreateTicketBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("description", "descriptionMd")];
}
impl extract::Renamed for UpdateTicketBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("description", "descriptionMd")];
}
impl extract::Renamed for CreateCommentBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("body", "bodyMd")];
}
impl extract::Renamed for EditCommentBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("body", "bodyMd")];
}
