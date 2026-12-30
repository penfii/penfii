//! MCP Resources: what a client can list, read and (in the modern era) subscribe to.
//!
//! A Resource is a view of what an existing tool already returns, under a URI. It has no code of its own:
//! `resources/read` runs the tool's own operation (same scope, Workspace policy, Core permission check and
//! result), so a Resource and its tool cannot drift apart. A URI that does not exist and one the person may
//! not read are the same answer.
//!
//! | URI | Same as | Scope |
//! |---|---|---|
//! | `penfii://tickets/{ticketId}` | `ticket_get` | `ticket:read` |
//! | `penfii://tickets/{ticketId}/comments` | `ticket_comments_list` | `ticket:read` |
//! | `penfii://projects/{projectId}/tickets` | `ticket_list` (first page of 50) | `ticket:read` |

use std::time::Instant;

use penfii_core::fairness::Surface;
use penfii_core::oauth::{Principal, RiskClass, policy, scopes};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::catalog::{self, Operation};
use crate::tools::{self, Failure};
use crate::{Era, McpContext, Reply, Trace};

const SCHEME: &str = "penfii://";
pub(crate) const MIME: &str = "application/json";
/// Items of the Project Tickets resource, and entries of one `resources/list` page.
const PAGE: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Resource {
    Ticket(Uuid),
    Comments(Uuid),
    ProjectTickets(Uuid),
}

impl Resource {
    /// The one spelling of each URI: lower-case hyphenated ids, no query, no fragment, no trailing slash.
    /// Anything else is not a Resource of this server.
    pub(crate) fn parse(uri: &str) -> Option<Self> {
        let rest = uri.strip_prefix(SCHEME)?;
        let parts: Vec<&str> = rest.split('/').collect();
        let id = |text: &str| {
            let parsed = Uuid::parse_str(text).ok()?;
            (parsed.to_string() == text).then_some(parsed)
        };
        match parts.as_slice() {
            ["tickets", ticket] => Some(Self::Ticket(id(ticket)?)),
            ["tickets", ticket, "comments"] => Some(Self::Comments(id(ticket)?)),
            ["projects", project, "tickets"] => Some(Self::ProjectTickets(id(project)?)),
            _ => None,
        }
    }

    pub(crate) fn uri(&self) -> String {
        match self {
            Self::Ticket(id) => format!("{SCHEME}tickets/{id}"),
            Self::Comments(id) => format!("{SCHEME}tickets/{id}/comments"),
            Self::ProjectTickets(id) => format!("{SCHEME}projects/{id}/tickets"),
        }
    }

    /// The operation whose code serves this Resource.
    fn operation(&self) -> &'static Operation {
        let id = match self {
            Self::Ticket(_) => "ticket.get",
            Self::Comments(_) => "ticket.comments",
            Self::ProjectTickets(_) => "ticket.list",
        };
        catalog::all()
            .iter()
            .copied()
            .find(|op| op.id == id)
            .expect("the operation of a Resource is in the catalog")
    }

    fn arguments(&self) -> Value {
        match self {
            Self::Ticket(id) | Self::Comments(id) => json!({"ticketId": id}),
            Self::ProjectTickets(id) => json!({"projectId": id, "limit": PAGE}),
        }
    }

    /// Scope, grant restriction, membership and Workspace policy: the same step as for the tool. Returns the
    /// Workspace the Resource is in.
    pub(crate) async fn authorize(
        &self,
        ctx: &McpContext,
        principal: &Principal,
    ) -> Result<Option<Uuid>, Failure> {
        tools::authorize(ctx, principal, self.operation(), &self.arguments()).await
    }

    /// `authorize`, and then the Core read check without loading the content: the person may read what the URI
    /// names right now. Used when a subscription is made. The Project a Ticket is in, or the Project itself.
    pub(crate) async fn readable(
        &self,
        ctx: &McpContext,
        principal: &Principal,
    ) -> Result<Uuid, Failure> {
        self.authorize(ctx, principal).await?;
        Ok(match self {
            Self::Ticket(id) | Self::Comments(id) => {
                penfii_core::work::ticket_readable(&ctx.pool, principal.user_id, *id).await?
            }
            Self::ProjectTickets(id) => {
                penfii_core::work::project_readable(&ctx.pool, *id, principal.user_id).await?;
                *id
            }
        })
    }

    /// What `resources/read` returns: the tool's own result, and the Workspace the Resource is in (for the call log).
    pub(crate) async fn read(
        &self,
        ctx: &McpContext,
        principal: &Principal,
    ) -> Result<(tools::Done, Option<Uuid>), Failure> {
        let workspace = self.authorize(ctx, principal).await?;
        let mut done = tools::run(ctx, principal, self.operation(), &self.arguments()).await?;
        tools::markdown_keys(&mut done.value);
        Ok((done, workspace))
    }
}

/// A refusal that is "no such Resource" to the client: the three denials and a URI that is not ours.
pub(crate) fn is_not_found(failure: &Failure) -> bool {
    matches!(
        failure.code,
        "not_found" | "forbidden" | "policy_denied" | "invalid_arguments"
    )
}

/// A refusal that says the person may not (or no longer) see the Resource, as opposed to a failure of the
/// server (a database that does not answer).
pub(crate) fn is_denial(failure: &Failure) -> bool {
    matches!(
        failure.code,
        "not_found" | "forbidden" | "policy_denied" | "insufficient_scope"
    )
}

pub(crate) fn templates() -> Value {
    json!([
        {
            "uriTemplate": "penfii://tickets/{ticketId}",
            "name": "Ticket",
            "title": "A Ticket",
            "description": "One Ticket, as ticket_get returns it. Needs ticket:read. Subscribe to be told when it changes.",
            "mimeType": MIME,
        },
        {
            "uriTemplate": "penfii://tickets/{ticketId}/comments",
            "name": "Ticket comments",
            "title": "The comments of a Ticket",
            "description": "The comments of one Ticket, as ticket_comments_list returns them. Needs ticket:read. A comment is not a Ticket revision: this changes when a comment is added, edited or deleted.",
            "mimeType": MIME,
        },
        {
            "uriTemplate": "penfii://projects/{projectId}/tickets",
            "name": "Project Tickets",
            "title": "The Tickets of a Project",
            "description": "The first 50 Tickets of a Project in board order, as ticket_list returns them (use ticket_list to page further). Needs ticket:read.",
            "mimeType": MIME,
        },
    ])
}

/// One entry per Project the person takes part in, in the Workspaces this connection reaches, `PAGE` to a
/// page. Nothing without `ticket:read`. Tickets and comments are not listed (there are too many): a client
/// takes Ticket ids from `ticket_list`, `search` or the Project Resource.
pub(crate) async fn list(
    ctx: &McpContext,
    principal: &Principal,
    cursor: Option<&str>,
) -> Result<Value, Failure> {
    let after = match cursor {
        None | Some("") => None,
        Some(text) => {
            Some(Uuid::parse_str(text).map_err(|_| Failure::invalid("cursor is not valid"))?)
        }
    };
    let mut entries: Vec<(Uuid, Value)> = Vec::new();
    if scopes::grants(&principal.scopes, "ticket:read") {
        for policy in tools::reachable_policies(ctx, principal).await? {
            if !policy.allows(RiskClass::Read) {
                continue;
            }
            let space =
                penfii_core::organization::space(&ctx.pool, principal.user_id, policy.workspace_id)
                    .await?;
            for project in space.projects {
                if !project.participating || project.archived_at.is_some() {
                    continue;
                }
                let resource = Resource::ProjectTickets(project.id);
                entries.push((
                    project.id,
                    json!({
                        "uri": resource.uri(),
                        "name": project.ticket_prefix,
                        "title": format!("Tickets of {}", project.name),
                        "description": format!("The Tickets of the Project {}.", project.name),
                        "mimeType": MIME,
                    }),
                ));
            }
        }
    }
    entries.sort_by_key(|(id, _)| *id);
    let mut page: Vec<Value> = entries
        .iter()
        .filter(|(id, _)| after.is_none_or(|after| *id > after))
        .take(PAGE + 1)
        .map(|(_, entry)| entry.clone())
        .collect();
    let more = page.len() > PAGE;
    page.truncate(PAGE);
    let mut result = json!({"resources": page});
    if more && let Some(last) = page_last_id(&result) {
        result["nextCursor"] = json!(last);
    }
    Ok(result)
}

/// The id of the last Project of a page, which is the cursor of the next one.
fn page_last_id(result: &Value) -> Option<String> {
    let uri = result["resources"].as_array()?.last()?["uri"].as_str()?;
    match Resource::parse(uri)? {
        Resource::ProjectTickets(id) => Some(id.to_string()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------------------------
// The methods
// ---------------------------------------------------------------------------------------------

fn answer(id: &Value, mut result: Value, era: Era) -> Reply {
    crate::complete(&mut result, era);
    Reply::ok(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

fn limited(id: &Value, wait: u64) -> Reply {
    Reply::too_many(id, wait).at("policy", None, "rate_limited")
}

/// `resources/templates/list`: what a URI looks like. The same for everybody.
pub(crate) fn rpc_templates(era: Era, id: &Value) -> Reply {
    let mut result = json!({"resourceTemplates": templates()});
    if era == Era::Modern {
        result["ttlMs"] = json!(3_600_000);
        result["cacheScope"] = json!("public");
    }
    answer(id, result, era)
}

/// `resources/list`: the Projects the person takes part in.
pub(crate) async fn rpc_list(
    ctx: &McpContext,
    principal: &Principal,
    era: Era,
    id: &Value,
    params: &Map<String, Value>,
) -> Reply {
    if let Err(wait) = ctx.within_rate_limit(principal.grant_id) {
        return limited(id, wait);
    }
    let cursor = params.get("cursor").and_then(Value::as_str);
    match list(ctx, principal, cursor).await {
        Ok(mut result) => {
            if era == Era::Modern {
                // It varies with the token, and a Project the person joins appears at once for a client that asks.
                result["ttlMs"] = json!(0);
                result["cacheScope"] = json!("private");
            }
            answer(id, result, era)
        }
        Err(failure) if failure.code == "invalid_arguments" => {
            Reply::rpc_error(200, id, -32602, &failure.message, None).at(
                "input",
                None,
                failure.code,
            )
        }
        Err(failure) => {
            Reply::rpc_error(200, id, -32603, "Internal error", None).at("core", None, failure.code)
        }
    }
}

/// `resources/read`. The answer for a URI the person may not read is the one for a URI that does not exist.
pub(crate) async fn rpc_read(
    ctx: &McpContext,
    principal: &Principal,
    era: Era,
    trace: &Trace,
    id: &Value,
    params: &Map<String, Value>,
) -> Reply {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
        return Reply::rpc_error(200, id, -32602, "uri is required", None).at(
            "input",
            None,
            "uri_required",
        );
    };
    if let Err(wait) = ctx.within_rate_limit(principal.grant_id) {
        ctx.services.metrics.mcp_calls.add("rate_limited", 1);
        return limited(id, wait);
    }
    let turns = &ctx.services.turns;
    let Ok(_turn) = turns.enter(principal.user_id, Surface::Mcp).await else {
        ctx.services.metrics.mcp_calls.add("rate_limited", 1);
        return limited(id, 1);
    };
    let call = Uuid::new_v4();
    let started = Instant::now();
    let found = match Resource::parse(uri) {
        Some(resource) => resource.read(ctx, principal).await,
        None => Err(Failure::new("not_found", "not found")),
    };
    let counted = found.as_ref().map_or_else(|f| f.counted_as(), |_| "ok");
    ctx.services.metrics.mcp_calls.add(counted, 1);
    let (outcome, workspace, kind, target) = match &found {
        Ok((done, workspace)) => (
            "ok",
            *workspace,
            done.resource_type,
            done.resource_id.clone(),
        ),
        Err(failure) => (failure.outcome(), None, None, None),
    };
    policy::log_call(
        &ctx.pool,
        policy::CallLog {
            id: call,
            user_id: principal.user_id,
            grant_id: principal.grant_id,
            client_pk: principal.client_pk,
            tool: "resources_read",
            operation: "resources.read",
            risk: RiskClass::Read,
            workspace_id: workspace,
            resource_type: kind,
            resource_id: target,
            resource_revision: None,
            request_id: &trace.request_id,
            outcome,
            duration_ms: started.elapsed().as_millis().min(i32::MAX as u128) as i32,
        },
    )
    .await;
    match found {
        Ok((done, _)) => {
            let text = serde_json::to_string(&done.value).unwrap_or_default();
            let mut result = json!({
                "contents": [{"uri": uri, "mimeType": MIME, "text": text}],
            });
            if era == Era::Modern {
                // A subscription is how a client learns that this is out of date; a cache must not say so.
                result["ttlMs"] = json!(0);
                result["cacheScope"] = json!("private");
            }
            answer(id, result, era)
        }
        Err(failure) if failure.code == "insufficient_scope" => {
            crate::scope_denied(ctx, principal, id, &failure)
        }
        Err(failure) if is_not_found(&failure) => {
            // The modern revision says -32602, earlier ones -32002. Never an empty `contents`.
            let code = if era == Era::Modern { -32602 } else { -32002 };
            Reply::rpc_error(
                200,
                id,
                code,
                "Resource not found",
                Some(json!({"uri": uri})),
            )
            .at("policy", Some("resources_read"), "not_found")
        }
        Err(failure) => Reply::rpc_error(200, id, -32603, "Internal error", None).at(
            "core",
            Some("resources_read"),
            failure.code,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_uri_has_one_spelling() {
        let id = Uuid::new_v4();
        for resource in [
            Resource::Ticket(id),
            Resource::Comments(id),
            Resource::ProjectTickets(id),
        ] {
            assert_eq!(Resource::parse(&resource.uri()), Some(resource));
        }
        let up = id.to_string().to_uppercase();
        let simple = id.simple().to_string();
        for bad in [
            String::new(),
            "penfii://".into(),
            "penfii://tickets".into(),
            "penfii://tickets/".into(),
            format!("penfii://tickets/{up}"),
            format!("penfii://tickets/{simple}"),
            format!("penfii://tickets/{id}/"),
            format!("penfii://tickets/{id}?x=1"),
            format!("penfii://tickets/{id}#top"),
            format!("penfii://tickets/{id}/comments/extra"),
            format!("penfii://tickets/{id}/tickets"),
            format!("penfii://projects/{id}"),
            format!("penfii://projects/{id}/comments"),
            format!("penfii://docs/{id}"),
            format!("PENFII://tickets/{id}"),
            format!("https://tickets/{id}"),
            format!("penfii://tickets/{id}/../{id}"),
            format!("penfii://tickets/%41{id}"),
        ] {
            assert_eq!(Resource::parse(&bad), None, "{bad}");
        }
    }

    #[test]
    fn every_resource_is_served_by_a_read_operation_of_the_catalog() {
        for resource in [
            Resource::Ticket(Uuid::nil()),
            Resource::Comments(Uuid::nil()),
            Resource::ProjectTickets(Uuid::nil()),
        ] {
            let op = resource.operation();
            assert_eq!(op.scopes, &["ticket:read"]);
            assert_eq!(op.risk, RiskClass::Read);
        }
    }

    #[test]
    fn the_templates_match_the_uris_the_parser_takes() {
        let templates = templates();
        let id = Uuid::new_v4().to_string();
        for template in templates.as_array().unwrap() {
            let text = template["uriTemplate"].as_str().unwrap();
            let uri = text.replace("{ticketId}", &id).replace("{projectId}", &id);
            assert!(Resource::parse(&uri).is_some(), "{text}");
        }
    }
}
