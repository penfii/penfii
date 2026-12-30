//! Workspace administration, Ticket trash and purge, and the health probes.
//!
//! Every route here authorizes in core from the signed-in person's current membership; the HTTP layer
//! only parses, requires a recent sign-in for the destructive ones, and tells open sockets that a
//! person's access changed.

use crate::extract::Path;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use penfii_core::accounts;
use penfii_core::audit;
use penfii_core::files;
use penfii_core::invitations;
use penfii_core::teams;
use penfii_core::{
    ChangeNotice, admin, conversation, docs, project_access, work::ticket_lifecycle,
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use uuid::Uuid;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{Actor, Body, Q, RecentActor, Session};

use axum::Router;
use axum::routing::{delete, get, patch, post, put};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/v1/workspaces/{id}/members", get(list_members))
        .route("/v1/workspaces/{id}/people", get(list_people))
        .route(
            "/v1/workspaces/{id}/members/{user_id}",
            patch(change_member_role).delete(remove_member),
        )
        .route(
            "/v1/workspaces/{id}/members/{user_id}/account",
            put(set_account_disabled),
        )
        .route(
            "/v1/workspaces/{id}/invitations/{invitation_id}",
            delete(revoke_invitation),
        )
        .route(
            "/v1/workspaces/{id}/teams/{team_id}/members",
            get(list_team_members),
        )
        .route(
            "/v1/workspaces/{id}/teams/{team_id}/members/{user_id}",
            put(add_team_member).delete(remove_team_member),
        )
        .route(
            "/v1/workspaces/{id}/members/{user_id}/offboarding-impact",
            get(offboarding_impact),
        )
        .route(
            "/v1/workspaces/{id}/projects-without-admin",
            get(projects_without_admin),
        )
        .route(
            "/v1/projects/{id}/admin-recovery",
            post(recover_project_admin),
        )
        .route(
            "/v1/workspaces/{id}/docs-without-manager",
            get(docs_without_manager),
        )
        .route("/v1/docs/{id}/manager-recovery", post(recover_doc_manager))
        .route(
            "/v1/workspaces/{id}/channels-without-manager",
            get(channels_without_manager),
        )
        .route(
            "/v1/channels/{id}/manager-recovery",
            post(recover_channel_manager),
        )
        .route("/v1/workspaces/{id}/audit", get(list_audit))
        .route("/v1/projects/{id}/trash", get(project_trash))
        .route("/v1/tickets/{id}/commands/trash", post(trash_ticket))
        .route(
            "/v1/tickets/{id}/commands/restore-from-trash",
            post(restore_ticket_from_trash),
        )
        .route("/v1/tickets/{id}/commands/purge", post(purge_ticket))
        .route("/v1/projects/{id}/archive", get(project_archive))
        .route("/v1/workspaces/{id}/storage", get(workspace_storage))
        .route(
            "/v1/workspaces/{id}/ticket-trash",
            get(workspace_ticket_trash),
        )
        .route(
            "/v1/workspaces/{id}/ticket-archive",
            get(workspace_ticket_archive),
        )
        .route("/v1/tickets/{id}/commands/archive", post(archive_ticket))
        .route(
            "/v1/tickets/{id}/commands/unarchive",
            post(unarchive_ticket),
        )
}

fn access_changed(state: &AppState, user_id: Uuid) {
    state.publish([ChangeNotice::Access { user_id }]);
}

fn no_content() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

async fn list_people(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = admin::list_people(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn list_members(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = admin::list_members(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamMemberBody {
    role: String,
    /// PFI-239: the Team role that was read (`null`: not a member). Absent compares nothing.
    #[serde(default, deserialize_with = "crate::extract::present_or_null")]
    expected_role: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoleBody {
    role: String,
}

async fn change_member_role(
    State(state): State<AppState>,
    Path((id, target)): Path<(Uuid, Uuid)>,
    Session(session): Session,
    Body(body): Body<RoleBody>,
) -> Result<Response, ApiError> {
    // OWNER/ADMIN changes ask for a recent sign-in inside Core (`reauth_required`).
    admin::change_member_role(&state.pool, &session, id, target, &body.role).await?;
    // What an owner or admin may do on a page or in a channel changes with the role: the person's open sockets are told, as
    // for any change of access, and the pages they have open read their rights again when the socket comes back.
    access_changed(&state, target);
    Ok(no_content())
}

async fn remove_member(
    State(state): State<AppState>,
    Path((id, target)): Path<(Uuid, Uuid)>,
    RecentActor(user_id): RecentActor,
) -> Result<Response, ApiError> {
    admin::remove_member(&state.pool, user_id, id, target).await?;
    access_changed(&state, target);
    Ok(no_content())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountBody {
    disabled: bool,
}

async fn set_account_disabled(
    State(state): State<AppState>,
    Path((id, target)): Path<(Uuid, Uuid)>,
    RecentActor(user_id): RecentActor,
    Body(body): Body<AccountBody>,
) -> Result<Response, ApiError> {
    accounts::set_account_disabled(&state.pool, user_id, id, target, body.disabled).await?;
    if body.disabled {
        // The sessions first: a socket that hears the access notice first only closes, with no reason.
        state.session_ended(target);
        access_changed(&state, target);
    }
    Ok(no_content())
}

async fn offboarding_impact(
    State(state): State<AppState>,
    Path((id, target)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let impact = project_access::offboarding_impact(&state.pool, user_id, id, target).await?;
    let channels =
        conversation::recovery::offboarding_impact(&state.pool, user_id, id, target).await?;
    Ok(Json(json!({
        "projects": impact.projects,
        "channels": channels,
        "openAssignedTicketsVisible": impact.open_assigned_tickets_visible,
    }))
    .into_response())
}

async fn projects_without_admin(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = project_access::projects_without_admin(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoverAdminBody {
    user_id: Uuid,
}

async fn recover_project_admin(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
    Body(body): Body<RecoverAdminBody>,
) -> Result<Response, ApiError> {
    let (recovery, notices) =
        project_access::recover_admin(&state.pool, user_id, id, body.user_id).await?;
    state.publish(notices);
    Ok(Json(recovery).into_response())
}

async fn docs_without_manager(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = docs::recovery::docs_without_manager(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn recover_doc_manager(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
    Body(body): Body<RecoverAdminBody>,
) -> Result<Response, ApiError> {
    let recovery = docs::recovery::recover_manager(&state.pool, user_id, id, body.user_id).await?;
    Ok(Json(recovery).into_response())
}

async fn channels_without_manager(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = conversation::recovery::channels_without_manager(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn recover_channel_manager(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
    Body(body): Body<RecoverAdminBody>,
) -> Result<Response, ApiError> {
    let (recovery, notices) =
        conversation::recovery::recover_manager(&state.pool, user_id, id, body.user_id).await?;
    state.publish(notices);
    Ok(Json(recovery).into_response())
}

pub(crate) async fn list_invitations(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = invitations::list_invitations(&state.pool, user_id, id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn revoke_invitation(
    State(state): State<AppState>,
    Path((id, invitation_id)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    invitations::revoke_invitation(&state.pool, user_id, id, invitation_id).await?;
    Ok(no_content())
}

async fn list_team_members(
    State(state): State<AppState>,
    Path((id, team_id)): Path<(Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let items = teams::list_team_members(&state.pool, user_id, id, team_id).await?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn add_team_member(
    State(state): State<AppState>,
    Path((id, team_id, target)): Path<(Uuid, Uuid, Uuid)>,
    Actor(user_id): Actor,
    Body(body): Body<TeamMemberBody>,
) -> Result<Response, ApiError> {
    let (_, notices) = teams::add_team_member(
        &state.pool,
        user_id,
        id,
        team_id,
        target,
        &body.role,
        body.expected_role.as_ref().map(|read| read.as_deref()),
    )
    .await?;
    state.publish(notices);
    Ok(no_content())
}

async fn remove_team_member(
    State(state): State<AppState>,
    Path((id, team_id, target)): Path<(Uuid, Uuid, Uuid)>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let notices = teams::remove_team_member(&state.pool, user_id, id, team_id, target).await?;
    state.publish(notices);
    Ok(no_content())
}

#[derive(Deserialize)]
pub struct AuditQuery {
    action: Option<String>,
    limit: Option<i64>,
    cursor: Option<String>,
}

async fn list_audit(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Q(query): Q<AuditQuery>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let page = audit::list_audit(
        &state.pool,
        user_id,
        id,
        query.action.as_deref(),
        query.limit,
        query.cursor.as_deref(),
    )
    .await?;
    Ok(Json(page).into_response())
}

async fn trash_ticket(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let change = ticket_lifecycle::trash_ticket(&state.pool, user_id, id).await?;
    state.publish([change]);
    Ok(no_content())
}

async fn restore_ticket_from_trash(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let change = ticket_lifecycle::restore_from_trash(&state.pool, user_id, id).await?;
    state.publish([change]);
    Ok(no_content())
}

async fn purge_ticket(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    RecentActor(user_id): RecentActor,
) -> Result<Response, ApiError> {
    let change = ticket_lifecycle::purge_ticket(&state.pool, user_id, id).await?;
    state.publish([change]);
    Ok(no_content())
}

async fn archive_ticket(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let (_, change) = ticket_lifecycle::archive_ticket(&state.pool, user_id, id).await?;
    state.publish(change);
    Ok(no_content())
}

async fn unarchive_ticket(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let change = ticket_lifecycle::unarchive_ticket(&state.pool, user_id, id).await?;
    state.publish([change]);
    Ok(no_content())
}

/// The query of a page of the archive or the trash. Every parameter is optional.
#[derive(serde::Deserialize)]
struct TicketListParams {
    q: Option<String>,
    kind: Option<String>,
    archived: Option<bool>,
    sort: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
    /// The Workspace lists only.
    #[serde(rename = "projectId")]
    project_id: Option<Uuid>,
}

impl From<TicketListParams> for ticket_lifecycle::TicketListQuery {
    fn from(params: TicketListParams) -> Self {
        ticket_lifecycle::TicketListQuery {
            text: params.q,
            kind: params.kind,
            archived: params.archived,
            sort: params.sort,
            cursor: params.cursor,
            limit: params.limit,
            project_id: params.project_id,
        }
    }
}

async fn project_archive(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Q(params): Q<TicketListParams>,
) -> Result<Response, ApiError> {
    let page = ticket_lifecycle::list_archived(&state.pool, user_id, id, &params.into()).await?;
    Ok(Json(page).into_response())
}

async fn project_trash(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Q(params): Q<TicketListParams>,
) -> Result<Response, ApiError> {
    let page = ticket_lifecycle::list_trash(&state.pool, user_id, id, &params.into()).await?;
    Ok(Json(page).into_response())
}

/// What the Workspace's files take, and the limits that bound it (PFI-266).
async fn workspace_storage(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
) -> Result<Response, ApiError> {
    let storage = files::workspace_storage(&state.pool, &state.limits, user_id, id).await?;
    Ok(Json(storage).into_response())
}

/// The Tickets in the trash of every Project of the Workspace that the person administers (PFI-194).
async fn workspace_ticket_trash(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Q(params): Q<TicketListParams>,
) -> Result<Response, ApiError> {
    let page =
        ticket_lifecycle::list_workspace_trash(&state.pool, user_id, id, &params.into()).await?;
    Ok(Json(page).into_response())
}

/// The archived Tickets of every Project of the Workspace that the person administers (PFI-194).
async fn workspace_ticket_archive(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Actor(user_id): Actor,
    Q(params): Q<TicketListParams>,
) -> Result<Response, ApiError> {
    let page =
        ticket_lifecycle::list_workspace_archived(&state.pool, user_id, id, &params.into()).await?;
    Ok(Json(page).into_response())
}

/// Liveness: the process answers. It touches nothing else, so a database outage does not make an
/// orchestrator restart a healthy process.
async fn healthz() -> Response {
    (Extension(crate::Probe), Json(json!({"status": "ok"}))).into_response()
}

/// How long each readiness check may take. The checks run at the same time, so the answer comes
/// within about this long even when every service hangs, well inside the 5 s timeout of the
/// container health checks.
const READY_CHECK_LIMIT: Duration = Duration::from_secs(2);

/// Readiness: PostgreSQL answers (required) and, when configured, OpenSearch is not red and the
/// object storage answers (optional: chat, work and docs keep working without them, so they only
/// mark the instance `degraded`). 503 when the database does not answer.
async fn readyz(State(state): State<AppState>) -> Response {
    let database = async {
        tokio::time::timeout(
            READY_CHECK_LIMIT,
            sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&state.pool),
        )
        .await
        .is_ok_and(|result| result.is_ok())
    };
    let search = async {
        match &state.search {
            None => "disabled",
            Some(engine) => {
                let health = engine
                    .indexer
                    .client
                    .request(
                        http::Method::GET,
                        "/_cluster/health",
                        None,
                        READY_CHECK_LIMIT,
                    )
                    .await;
                match health {
                    Ok((200, body)) if body["status"] != "red" => "ok",
                    _ => "unavailable",
                }
            }
        }
    };
    // A metadata request for a key that is never written: it changes nothing and reads no file.
    let storage = async {
        match &state.objects {
            None => "disabled",
            Some(store) => match store.probe(READY_CHECK_LIMIT).await {
                Ok(()) => "ok",
                Err(error) => {
                    tracing::warn!(%error, "readiness: object storage does not answer");
                    "unavailable"
                }
            },
        }
    };
    let (database, search, storage) = tokio::join!(database, search, storage);
    // Workers: how far the event consumers are behind. Only said when the process keeps a reading; a
    // problem here makes the instance `degraded` and never fails readiness (the status code stays 200).
    let receipts = state.health.as_ref().map(|health| health.current());
    let workers = match &receipts {
        None => None,
        Some(None) => Some("unknown"),
        Some(Some(snapshot)) if snapshot.degraded() => Some("degraded"),
        Some(Some(_)) => Some("ok"),
    };
    let status = if !database {
        "unavailable"
    } else if search == "unavailable" || storage == "unavailable" || workers == Some("degraded") {
        "degraded"
    } else {
        "ok"
    };
    let code = if database {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let mut body = json!({
        "status": status,
        "checks": {
            "database": if database { "ok" } else { "unavailable" },
            "search": search,
            "storage": storage,
        }
    });
    if let Some(workers) = workers {
        body["checks"]["workers"] = json!(workers);
        if let Some(Some(snapshot)) = &receipts {
            body["receipts"] = json!({
                "oldestWaitingSeconds": snapshot.oldest_waiting_seconds(),
                "dead": snapshot.dead,
                "takenAt": snapshot.taken_at,
                "consumers": snapshot.consumers.iter().map(|wait| json!({
                    "consumer": wait.consumer,
                    "oldestWaitingSeconds": wait.oldest_waiting_seconds,
                })).collect::<Vec<_>>(),
            });
        }
    }
    // Only differences: how much there is of anything is not for whoever can reach this route.
    if let Some(check) = state
        .health
        .as_ref()
        .and_then(|health| health.index_check())
    {
        body["searchIndex"] = json!({
            "checkedAt": check.checked_at,
            "compared": check.pending == 0 && !check.moved,
            "drift": check.drift().map(|count| json!({
                "kind": count.kind,
                "difference": count.indexed - count.expected,
            })).collect::<Vec<_>>(),
        });
    }
    (code, Extension(crate::Probe), Json(body)).into_response()
}
