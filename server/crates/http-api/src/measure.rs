//! Counts and times every request for `/metrics` (PFI-339), by the area of the API it belongs to.

use std::sync::Arc;
use std::time::Instant;

use axum::extract::{MatchedPath, Request, State};
use axum::middleware::Next;
use axum::response::Response;
use http::{HeaderValue, StatusCode, header};
use penfii_core::metrics::Metrics;

/// The area (one of `penfii_core::metrics::GROUPS`) of a route template. `account`: signing in, and what a person keeps
/// for themselves; `admin`: the Workspace, its people and its settings.
fn group_of(route: &str) -> &'static str {
    let segments: Vec<&str> = route.split('/').skip(1).collect();
    let area = match segments.as_slice() {
        ["v1", "workspaces", _, area, ..] | ["v1", area, ..] | [area, ..] => *area,
        [] => "",
    };
    match area {
        "projects" | "tickets" | "sprints" | "milestones" | "views" | "work" | "dependencies"
        | "labels" | "label-groups" | "ticket-templates" | "ticket-archive" | "ticket-trash"
        | "project-prefix" | "automation" | "hooks" | "webhooks" => "work",
        "docs" | "doc-templates" | "doc-views" | "markdown" => "docs",
        "channels"
        | "conversations"
        | "conversation-counts"
        | "dms"
        | "messages"
        | "threads"
        | "pins" => "chat",
        "files" | "attachments" | "transfers" => "files",
        "search" | "references" => "search",
        "auth" | "session" | "me" | "users" | "push" | "inbox" | "later" | "drafts"
        | "favorites" | "favorite-folders" | "recent-visits" | "subscriptions" => "account",
        "workspaces"
        | "members"
        | "people"
        | "organizations"
        | "departments"
        | "teams"
        | "invitations"
        | "audit"
        | "mcp-policy"
        | "storage"
        | "space"
        | "space-archive"
        | "space-trash"
        | "trash-settings"
        | "ticket-field-settings"
        | "channels-without-manager"
        | "docs-without-manager"
        | "projects-without-admin" => "admin",
        "mcp" => "mcp",
        "oauth" | ".well-known" => "oauth",
        "ws" => "ws",
        _ => "other",
    }
}

/// To the head of the answer. A socket and a stream of events stay open for as long as the client wants: no time.
pub(crate) async fn request(
    State(metrics): State<Arc<Metrics>>,
    request: Request,
    next: Next,
) -> Response {
    let group = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("other", |route| group_of(route.as_str()));
    let started = Instant::now();
    let response = next.run(request).await;
    let stream = HeaderValue::from_static("text/event-stream");
    let open = group == "ws"
        || response.status() == StatusCode::SWITCHING_PROTOCOLS
        || response.headers().get(header::CONTENT_TYPE) == Some(&stream);
    let took = (!open).then(|| started.elapsed());
    metrics.request(group, response.status().as_u16(), took);
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A new route must be put into an area.
    #[test]
    fn every_route_of_the_contract_has_an_area() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../../../api/openapi.json")).unwrap();
        let other: Vec<&String> = contract["paths"]
            .as_object()
            .unwrap()
            .keys()
            .filter(|path| group_of(path) == "other")
            .collect();
        assert_eq!(other, ["/healthz", "/readyz", "/v1/server-info"]);
        for (route, group) in [
            ("/v1/workspaces", "admin"),
            ("/v1/workspaces/{id}", "admin"),
            ("/v1/workspaces/{id}/projects", "work"),
            ("/v1/tickets/{id}/attachments", "work"),
            ("/v1/ws/user", "ws"),
        ] {
            assert_eq!(group_of(route), group, "{route}");
        }
    }
}
