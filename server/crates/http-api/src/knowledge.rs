//! Docs (and later Databases) over HTTP. The handlers only translate JSON to core commands; every
//! rule lives in `penfii_core::docs` and `penfii_core::visibility`.

use crate::extract::Path;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use penfii_core::visibility::Share;
use penfii_core::{docs, legacy_markdown};
use serde_json::json;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{
    Actor, Body, BodyLimit, MdBody, OptionalBody, Q, RecentActor, Renamed,
    optional_idempotency_key, present_or_null,
};

use axum::Router;
use axum::routing::{delete, get, patch, post, put};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/markdown/convert",
            post(convert_markdown).layer(Extension(BodyLimit::Bytes(1024 * 1024))),
        )
        .route("/v1/workspaces/{id}/docs/tree", get(doc_tree))
        .route(
            "/v1/workspaces/{id}/docs",
            post(create_doc).layer(Extension(BodyLimit::DocText)),
        )
        .route(
            "/v1/docs/{id}",
            get(get_doc).patch(patch_doc).delete(delete_doc),
        )
        .route(
            "/v1/docs/{id}/content",
            put(save_doc).layer(Extension(BodyLimit::DocText)),
        )
        .route(
            "/v1/docs/{id}/versions",
            get(list_doc_versions).post(create_doc_version),
        )
        .route("/v1/docs/{id}/versions/{versionNo}", get(get_doc_version))
        .route(
            "/v1/docs/{id}/versions/{versionNo}/restore",
            post(restore_doc_version),
        )
        .route("/v1/docs/{id}/records", get(list_doc_records))
        .route(
            "/v1/docs/{id}/records/{recordId}",
            get(get_doc_record).delete(delete_doc_record),
        )
        .route(
            "/v1/docs/{id}/records/{recordId}/restore",
            post(restore_doc_record),
        )
        .route("/v1/docs/{id}/move", post(move_doc))
        .route("/v1/docs/{id}/move-preview", post(preview_move_doc))
        .route("/v1/docs/{id}/delete-preview", get(delete_doc_preview))
        .route("/v1/workspaces/{id}/docs/trash", get(list_doc_trash))
        .route("/v1/docs/{id}/restore-places", get(doc_restore_places))
        .route("/v1/docs/{id}/restore", post(restore_doc))
        .route("/v1/docs/{id}/purge-preview", get(purge_doc_preview))
        .route("/v1/docs/{id}/purge", post(purge_doc))
        .route("/v1/workspaces/{id}/docs/home", get(doc_home))
        .route("/v1/workspaces/{id}/docs/recent", get(doc_recent))
        .route("/v1/workspaces/{id}/docs/activity", get(doc_activity))
        .route(
            "/v1/docs/{id}/view",
            post(record_doc_view).delete(delete_doc_view),
        )
        .route("/v1/workspaces/{id}/doc-views", delete(clear_doc_views))
        .route(
            "/v1/workspaces/{id}/docs/project-conflicts",
            get(list_project_conflicts),
        )
        .route(
            "/v1/docs/{id}/project-conflict-repair",
            post(repair_project_conflict),
        )
        .route("/v1/docs/{id}/visibility", put(set_doc_visibility))
        .route("/v1/docs/{id}/access", put(set_doc_access))
        .route(
            "/v1/docs/{id}/participants",
            get(doc_participants).put(set_doc_participants),
        )
        .route(
            "/v1/docs/{id}/comments",
            get(list_doc_comments).post(create_doc_comment),
        )
        .route(
            "/v1/docs/{id}/comments/{commentId}",
            patch(edit_doc_comment).delete(delete_doc_comment),
        )
        .route("/v1/docs/{id}/files", post(attach_doc_file))
        .route(
            "/v1/workspaces/{id}/doc-templates",
            get(list_doc_templates).post(create_doc_template),
        )
        .route(
            "/v1/workspaces/{id}/doc-templates/{templateId}",
            get(get_doc_template)
                .patch(update_doc_template)
                .delete(delete_doc_template)
                .layer(Extension(BodyLimit::DocText)),
        )
        .route(
            "/v1/workspaces/{id}/references/resolve",
            post(resolve_references),
        )
        .route(
            "/v1/workspaces/{id}/references/candidates",
            get(reference_candidates),
        )
        .route("/v1/tickets/{id}/references", get(ticket_references))
        .route("/v1/docs/{id}/references", get(doc_references))
        .route("/v1/docs/{id}/ticket-source", get(ticket_source))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeQuery {
    project_id: Option<Uuid>,
}

async fn doc_tree(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<TreeQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::tree(&state.pool, user, workspace_id, query.project_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ParticipantBody {
    #[serde(rename = "userId")]
    user_id: Uuid,
    role: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateDocBody {
    title: String,
    parent_id: Option<Uuid>,
    project_id: Option<Uuid>,
    visibility: String,
    scope_project_id: Option<Uuid>,
    scope_team_id: Option<Uuid>,
    #[serde(default)]
    participants: Vec<ParticipantBody>,
    template_id: Option<Uuid>,
    content_md: Option<String>,
}

async fn create_doc(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    headers: HeaderMap,
    Actor(user): Actor,
    MdBody(body): MdBody<CreateDocBody>,
) -> Result<Response, ApiError> {
    // Optional: with a key, a retry of the same save answers the page it made instead of making another.
    let key = optional_idempotency_key(&headers)?;
    let page = docs::create_once(
        &state.pool,
        &state.knowledge,
        user,
        workspace_id,
        docs::NewPage {
            title: body.title,
            parent_id: body.parent_id,
            project_id: body.project_id,
            visibility: body.visibility,
            scope_project_id: body.scope_project_id,
            scope_team_id: body.scope_team_id,
            participants: body
                .participants
                .into_iter()
                .map(|p| (p.user_id, p.role))
                .collect(),
            template_id: body.template_id,
            content: body.content_md,
        },
        key.as_deref(),
        &[],
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::CREATED, page, "contentMd"))
}

async fn get_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(crate::markdown_json(
        StatusCode::OK,
        docs::get(&state.pool, user, id).await?,
        "contentMd",
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PatchDocBody {
    title: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    project_id: Option<Option<Uuid>>,
    /// The page's layout: shown across the whole space between the panels (`true`) or in the
    /// reading column. A setting of the page, not part of its content or revision.
    #[serde(default)]
    full_width: Option<bool>,
}

async fn patch_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<PatchDocBody>,
) -> Result<Response, ApiError> {
    let page = docs::patch(
        &state.pool,
        user,
        id,
        body.title,
        body.project_id,
        body.full_width,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, page, "contentMd"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveDocBody {
    expected_revision_no: i64,
    title: String,
    content_md: String,
}

/// Save: replaces the title and content with the person's draft if `expectedRevisionNo` is current.
async fn save_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    MdBody(body): MdBody<SaveDocBody>,
) -> Result<Response, ApiError> {
    let page = docs::history::save(
        &state.pool,
        &state.knowledge,
        user,
        id,
        body.expected_revision_no,
        &body.title,
        &body.content_md,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, page, "contentMd"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateVersionBody {
    expected_revision_no: i64,
}

async fn create_doc_version(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<CreateVersionBody>,
) -> Result<Response, ApiError> {
    let version =
        docs::history::create_version(&state.pool, user, id, body.expected_revision_no).await?;
    Ok((StatusCode::CREATED, Json(version)).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreVersionBody {
    expected_revision_no: i64,
}

/// Restores a Version as a new revision of the page, as `doc_version_restore` does: the same core operation, with the
/// rights and the revision check of a save.
async fn restore_doc_version(
    State(state): State<AppState>,
    Path((id, version_no)): Path<(Uuid, i32)>,
    Actor(user): Actor,
    Body(body): Body<RestoreVersionBody>,
) -> Result<Response, ApiError> {
    let page = docs::history::restore_version(
        &state.pool,
        &state.knowledge,
        user,
        id,
        body.expected_revision_no,
        version_no,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, page, "contentMd"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionsQuery {
    before: Option<i32>,
    limit: Option<i64>,
}

async fn list_doc_versions(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<VersionsQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(docs::history::list_versions(&state.pool, user, id, query.before, query.limit).await?)
            .into_response(),
    )
}

async fn get_doc_version(
    State(state): State<AppState>,
    Path((id, version_no)): Path<(Uuid, i32)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(crate::markdown_json(
        StatusCode::OK,
        docs::history::get_version(&state.pool, user, id, version_no).await?,
        "contentMd",
    ))
}

#[derive(serde::Deserialize)]
struct RecordsQuery {
    before: Option<String>,
    limit: Option<i64>,
}

async fn list_doc_records(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<RecordsQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let list = docs::records::list(&state.pool, user, id, query.before.as_deref(), query.limit);
    Ok(Json(list.await?).into_response())
}

async fn get_doc_record(
    State(state): State<AppState>,
    Path((id, record_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(crate::markdown_json(
        StatusCode::OK,
        docs::records::get(&state.pool, user, id, record_id).await?,
        "contentMd",
    ))
}

async fn restore_doc_record(
    State(state): State<AppState>,
    Path((id, record_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
    Body(body): Body<RestoreVersionBody>,
) -> Result<Response, ApiError> {
    let page = docs::history::restore_record(
        &state.pool,
        &state.knowledge,
        user,
        id,
        body.expected_revision_no,
        record_id,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, page, "contentMd"))
}

async fn delete_doc_record(
    State(state): State<AppState>,
    Path((id, record_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::records::delete(&state.pool, user, id, record_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveDocBody {
    parent_id: Option<Uuid>,
    before_id: Option<Uuid>,
    /// Absent: the page keeps its Project. Null: no Project. A Project's id: the page's tree moves there.
    #[serde(default, deserialize_with = "present_or_null")]
    project_id: Option<Option<Uuid>>,
}

impl MoveDocBody {
    fn placement(&self) -> docs::Placement {
        docs::Placement {
            parent_id: self.parent_id,
            before_id: self.before_id,
            project: self.project_id,
        }
    }
}

async fn move_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<MoveDocBody>,
) -> Result<Response, ApiError> {
    let plan = docs::move_to(&state.pool, user, id, body.placement()).await?;
    Ok(Json(json!({"ok": true, "plan": plan})).into_response())
}

/// What the same move would do, or the rule that would stop it, with nothing changed.
async fn preview_move_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<MoveDocBody>,
) -> Result<Response, ApiError> {
    match docs::preview_move(&state.pool, user, id, body.placement()).await {
        Ok(plan) => Ok(Json(json!({"ok": true, "plan": plan})).into_response()),
        Err(penfii_core::CoreError::Rule { code, message, .. }) => {
            Ok(Json(json!({"ok": false, "code": code, "message": message})).into_response())
        }
        Err(other) => Err(other.into()),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HomeQuery {
    project_id: Option<Uuid>,
    kind: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
}

async fn doc_home(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<HomeQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(docs::home::home(&state.pool, user, workspace_id, query.project_id).await?)
            .into_response(),
    )
}

async fn doc_recent(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<HomeQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let answer = docs::home::recent(
        &state.pool,
        user,
        workspace_id,
        query.project_id,
        query.kind.as_deref(),
        query.cursor.as_deref(),
        query.limit,
    )
    .await?;
    Ok(Json(answer).into_response())
}

async fn doc_activity(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<HomeQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let answer = docs::home::activity(
        &state.pool,
        user,
        workspace_id,
        query.project_id,
        query.kind.as_deref(),
        query.cursor.as_deref(),
        query.limit,
    )
    .await?;
    Ok(Json(answer).into_response())
}

async fn record_doc_view(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::home::record_view(&state.pool, user, id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn delete_doc_view(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::home::delete_view(&state.pool, user, id, None).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn clear_doc_views(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::home::clear_views(&state.pool, user, workspace_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn list_project_conflicts(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let items = docs::project_conflicts::list(&state.pool, user, workspace_id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RepairBody {
    parent_id: Uuid,
    action: RepairAction,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum RepairAction {
    AdoptParentProject,
    Detach,
}

async fn repair_project_conflict(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<RepairBody>,
) -> Result<Response, ApiError> {
    let action = match body.action {
        RepairAction::AdoptParentProject => docs::project_conflicts::Repair::AdoptParentProject,
        RepairAction::Detach => docs::project_conflicts::Repair::Detach,
    };
    docs::project_conflicts::repair(&state.pool, user, id, body.parent_id, action).await?;
    Ok(Json(json!({"ok": true})).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VisibilityBody {
    visibility: String,
    scope_project_id: Option<Uuid>,
    scope_team_id: Option<Uuid>,
    /// What the caller read; needed when the change gives more people access.
    expected: Option<Share>,
}

async fn set_doc_visibility(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<VisibilityBody>,
) -> Result<Response, ApiError> {
    let result = docs::set_visibility(
        &state.pool,
        user,
        id,
        Share {
            visibility: body.visibility,
            scope_project_id: body.scope_project_id,
            scope_team_id: body.scope_team_id,
        },
        body.expected,
    )
    .await;
    Ok(Json(result?).into_response())
}

async fn doc_participants(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::participants(&state.pool, user, id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ParticipantsBody {
    participants: Vec<ParticipantBody>,
    /// The list the caller read; needed when the change gives someone more access.
    #[serde(rename = "expectedParticipants")]
    expected_participants: Option<Vec<ParticipantBody>>,
}

fn pairs(participants: Vec<ParticipantBody>) -> Vec<(Uuid, String)> {
    participants
        .into_iter()
        .map(|p| (p.user_id, p.role))
        .collect()
}

async fn set_doc_participants(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<ParticipantsBody>,
) -> Result<Response, ApiError> {
    let result = docs::set_participants(
        &state.pool,
        user,
        id,
        pairs(body.participants),
        body.expected_participants.map(pairs),
    )
    .await;
    Ok(Json(result?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccessBody {
    visibility: String,
    scope_project_id: Option<Uuid>,
    scope_team_id: Option<Uuid>,
    participants: Vec<ParticipantBody>,
    expected: ExpectedAccess,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExpectedAccess {
    visibility: String,
    scope_project_id: Option<Uuid>,
    scope_team_id: Option<Uuid>,
    participants: Vec<ParticipantBody>,
}

/// Visibility and participants in one change. `204` without a body: a person who took themselves off the page is
/// told nothing about it.
async fn set_doc_access(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<AccessBody>,
) -> Result<Response, ApiError> {
    docs::set_access(
        &state.pool,
        user,
        id,
        Share {
            visibility: body.visibility,
            scope_project_id: body.scope_project_id,
            scope_team_id: body.scope_team_id,
        },
        pairs(body.participants),
        Share {
            visibility: body.expected.visibility,
            scope_project_id: body.expected.scope_project_id,
            scope_team_id: body.expected.scope_team_id,
        },
        pairs(body.expected.participants),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Moves the page, and the pages below it that the person manages, to the trash (it stays there until it is restored or
/// erased). `204`.
async fn delete_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::delete(&state.pool, user, id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// What the confirmation of the move to the trash shows: the pages that go with the page and the ones that go up.
async fn delete_doc_preview(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::trash_preview(&state.pool, user, id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrashListQuery {
    project_id: Option<Uuid>,
    cursor: Option<String>,
    limit: Option<i64>,
}

/// The pages of a Workspace that are in the trash and that this person may read, newest first.
async fn list_doc_trash(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<TrashListQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(
        docs::trash::list(
            &state.pool,
            user,
            workspace_id,
            query.project_id,
            query.cursor,
            query.limit,
        )
        .await?,
    )
    .into_response())
}

#[derive(serde::Deserialize)]
struct PlacesQuery {
    q: Option<String>,
}

/// The places a page in the trash can be restored to, for the person who restores it.
async fn doc_restore_places(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<PlacesQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(docs::trash::restore_places(&state.pool, user, id, query.q.as_deref()).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreDocBody {
    /// Absent: the place the page was in. A page id: under that page. `null`: the top of the tree.
    #[serde(default, deserialize_with = "present_or_null")]
    parent_id: Option<Option<Uuid>>,
}

/// Restores a page from the trash, with the pages that went with it, and answers the page as it is now.
async fn restore_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    OptionalBody(body): OptionalBody<RestoreDocBody>,
) -> Result<Response, ApiError> {
    let place = match body.parent_id {
        None => docs::trash::Place::Original,
        Some(parent) => docs::trash::Place::Parent(parent),
    };
    let mut restored = docs::trash::restore(&state.pool, user, id, place).await?;
    restored["doc"] = docs::get(&state.pool, user, id).await?;
    Ok(Json(restored).into_response())
}

/// What erasing the page would remove and keep, for the confirmation.
async fn purge_doc_preview(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::trash::purge_preview(&state.pool, user, id).await?).into_response())
}

/// Erases a page in the trash for good. Needs a recent sign-in (`403 reauth_required` otherwise) and is not offered over
/// MCP (`web_only`).
async fn purge_doc(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user): RecentActor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::trash::purge(&state.pool, user, id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentsQuery {
    cursor: Option<String>,
    limit: Option<i64>,
}

async fn list_doc_comments(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<CommentsQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(
        Json(docs::list_comments(&state.pool, user, id, query.cursor, query.limit).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentBody {
    expected_version: Option<i64>,
    body_md: String,
    #[serde(default)]
    file_ids: Vec<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateCommentBody {
    body_md: String,
    #[serde(default)]
    file_ids: Vec<Uuid>,
}

async fn create_doc_comment(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    headers: HeaderMap,
    MdBody(body): MdBody<CreateCommentBody>,
) -> Result<Response, ApiError> {
    let key = optional_idempotency_key(&headers)?;
    let comment = docs::create_comment(
        &state.pool,
        user,
        id,
        body.body_md,
        &body.file_ids,
        key.as_deref(),
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::CREATED, comment, "bodyMd"))
}

async fn edit_doc_comment(
    State(state): State<AppState>,
    Path((id, comment_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
    MdBody(body): MdBody<CommentBody>,
) -> Result<Response, ApiError> {
    let comment = docs::edit_comment_versioned(
        &state.pool,
        user,
        id,
        comment_id,
        body.body_md,
        body.expected_version,
        &body.file_ids,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, comment, "bodyMd"))
}

async fn delete_doc_comment(
    State(state): State<AppState>,
    Path((id, comment_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::delete_comment(&state.pool, user, id, comment_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn list_doc_templates(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(docs::list_templates(&state.pool, user, workspace_id).await?).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateBody {
    name: String,
    from_doc_id: Uuid,
}

async fn create_doc_template(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<TemplateBody>,
) -> Result<Response, ApiError> {
    let template = docs::create_template(
        &state.pool,
        &state.knowledge,
        user,
        workspace_id,
        &body.name,
        body.from_doc_id,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(template)).into_response())
}

async fn get_doc_template(
    State(state): State<AppState>,
    Path((workspace_id, template_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let template = docs::get_template(&state.pool, user, workspace_id, template_id).await?;
    Ok(crate::markdown_json(StatusCode::OK, template, "contentMd"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateUpdateBody {
    name: Option<String>,
    content_md: Option<String>,
    expected_version: i64,
}

async fn update_doc_template(
    State(state): State<AppState>,
    Path((workspace_id, template_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
    Body(body): Body<TemplateUpdateBody>,
) -> Result<Response, ApiError> {
    let template = docs::update_template(
        &state.pool,
        &state.knowledge,
        user,
        workspace_id,
        template_id,
        body.name.as_deref(),
        body.content_md.as_deref(),
        body.expected_version,
    )
    .await?;
    Ok(crate::markdown_json(StatusCode::OK, template, "contentMd"))
}

async fn delete_doc_template(
    State(state): State<AppState>,
    Path((workspace_id, template_id)): Path<(Uuid, Uuid)>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    docs::delete_template(&state.pool, user, workspace_id, template_id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachBody {
    file_id: Uuid,
}

async fn attach_doc_file(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<AttachBody>,
) -> Result<Response, ApiError> {
    docs::attach_file(&state.pool, user, id, body.file_id).await?;
    Ok(Json(json!({"ok": true})).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum LegacyMarkdownFormat {
    DocV1,
    RichtextV1,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum ConvertContext {
    Document,
    Conversation,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ConvertMarkdownBody {
    from: LegacyMarkdownFormat,
    value: serde_json::Value,
    context: Option<ConvertContext>,
}

async fn convert_markdown(
    State(state): State<AppState>,
    Actor(actor): Actor,
    Body(body): Body<ConvertMarkdownBody>,
) -> Result<Response, ApiError> {
    use legacy_markdown::MarkdownContext;

    penfii_core::identity::admit_draft_conversion(&state.pool, actor).await?;
    let context = match (body.context, &body.from) {
        (Some(ConvertContext::Document), _) | (None, LegacyMarkdownFormat::DocV1) => {
            MarkdownContext::Document
        }
        (Some(ConvertContext::Conversation), _) | (None, LegacyMarkdownFormat::RichtextV1) => {
            MarkdownContext::Conversation
        }
    };
    let converted = match body.from {
        LegacyMarkdownFormat::DocV1 => legacy_markdown::doc_v1_to_markdown(&body.value, context),
        LegacyMarkdownFormat::RichtextV1 => {
            legacy_markdown::richtext_v1_to_markdown(&body.value, context)
        }
    }
    .map_err(|error| ApiError::validation(error.to_string()))?;
    let losses: Vec<_> = converted
        .losses
        .iter()
        .map(|loss| json!({"kind":loss.kind, "count":loss.count}))
        .collect();
    Ok(Json(json!({"markdown": converted.markdown, "losses": losses})).into_response())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveItem {
    kind: String,
    id: Uuid,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveBody {
    items: Vec<ResolveItem>,
}

async fn resolve_references(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Actor(user): Actor,
    Body(body): Body<ResolveBody>,
) -> Result<Response, ApiError> {
    let items = body.items.into_iter().map(|i| (i.kind, i.id)).collect();
    Ok(
        Json(docs::resolve_references(&state.pool, user, workspace_id, items).await?)
            .into_response(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidatesQuery {
    q: String,
    /// Comma-separated `ticket`, `doc`; both when absent.
    kinds: Option<String>,
    limit: Option<i64>,
}

async fn reference_candidates(
    State(state): State<AppState>,
    Path(workspace_id): Path<Uuid>,
    Q(query): Q<CandidatesQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let kinds: Vec<&str> = query
        .kinds
        .as_deref()
        .map(|value| value.split(',').map(str::trim).collect())
        .unwrap_or_else(|| vec!["ticket", "doc"]);
    if kinds.is_empty() || kinds.iter().any(|kind| !matches!(*kind, "ticket" | "doc")) {
        return Err(ApiError::validation("kinds is ticket, doc or both"));
    }
    let found = penfii_core::reference_candidates::candidates(
        &state.pool,
        user,
        workspace_id,
        penfii_core::reference_candidates::CandidateQuery {
            q: query.q,
            tickets: kinds.contains(&"ticket"),
            docs: kinds.contains(&"doc"),
            limit: query.limit,
        },
    )
    .await?;
    Ok(Json(found).into_response())
}

// ---------------------------------------------------------------------------------------------
// Referenced by
// ---------------------------------------------------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesQuery {
    cursor: Option<String>,
    limit: Option<i64>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocReferencesQuery {
    kind: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
}

async fn ticket_references(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<ChangesQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(
        penfii_core::references::for_ticket(&state.pool, user, id, query.cursor, query.limit)
            .await?,
    )
    .into_response())
}

async fn doc_references(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<DocReferencesQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    Ok(Json(
        penfii_core::references::for_doc(
            &state.pool,
            user,
            id,
            query.kind,
            query.cursor,
            query.limit,
        )
        .await?,
    )
    .into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TicketSourceQuery {
    project_id: Uuid,
    comment_id: Option<Uuid>,
}

/// Whether text taken from this Doc (or one of its comments) may go into a Ticket of the Project (PFI-105). The
/// answer is the server's; a Doc, comment or Project the caller cannot read is not found.
async fn ticket_source(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<TicketSourceQuery>,
    Actor(user): Actor,
) -> Result<Response, ApiError> {
    let from = docs::ticket_source::DerivedFrom {
        doc_id: id,
        comment_id: query.comment_id,
    };
    let safe = docs::ticket_source::check(&state.pool, user, from, query.project_id).await?
        == docs::ticket_source::SourceAudience::Safe;
    Ok(Json(serde_json::json!({ "safe": safe })).into_response())
}

impl Renamed for CreateDocBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("content", "contentMd")];
}
impl Renamed for SaveDocBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("content", "contentMd")];
}
impl Renamed for CreateCommentBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("body", "bodyMd")];
}
impl Renamed for CommentBody {
    const RENAMED: &'static [(&'static str, &'static str)] = &[("body", "bodyMd")];
}
