//! One module per product area, each owning a slice of the Operation Catalog and its handlers.
//! An operation is declared with `Operation::new` in its module's `OPS` and handled in that module's
//! `run`, which `run` below calls by the operation's domain. Argument and result helpers
//! (`uuid_arg`, `Done::about`, ...) are in `crate::tools`, schema helpers in
//! `crate::catalog`, list paging and capping at the end of this file. Adding a tool also means a line
//! in `coverage/<area>.tsv` and the table in `docs/mcp-tools.md`; tests check both.

use penfii_core::oauth::Principal;
use serde_json::{Map, Value, json};

use crate::McpContext;
use crate::catalog::Operation;
use crate::tools::{Done, Failure, limit_arg, string_arg, to_value};

mod admin;
mod automation;
mod conversation;
mod doc;
mod file;
pub(super) use file::describe_file_limit;
mod org;
mod personal;
mod plan;
mod project;
mod search;
mod tickets;
mod workspace;

/// The operation slices of every domain module.
pub fn operations() -> Vec<&'static [Operation]> {
    vec![
        admin::OPS,
        automation::OPS,
        conversation::OPS,
        doc::OPS,
        file::OPS,
        org::OPS,
        personal::OPS,
        plan::OPS,
        project::OPS,
        search::OPS,
        tickets::OPS,
    ]
}

/// Runs an operation in the module of its domain.
pub(crate) async fn run(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    match op.domain {
        "admin" => admin::run(ctx, principal, op, args).await,
        "automation" => automation::run(ctx, principal, op, args).await,
        "conversation" => conversation::run(ctx, principal, op, args).await,
        "doc" => doc::run(ctx, principal, op, args).await,
        "file" => file::run(ctx, principal, op, args).await,
        "org" => org::run(ctx, principal, op, args).await,
        "personal" => personal::run(ctx, principal, op, args).await,
        "plan" => plan::run(ctx, principal, op, args).await,
        "project" => project::run(ctx, principal, op, args).await,
        "search" => search::run(ctx, principal, op, args).await,
        "ticket" => tickets::run(ctx, principal, op, args).await,
        "workspace" | "member" => workspace::run(ctx, principal, op, args).await,
        _ => Err(no_handler(op.id)),
    }
}

/// An operation of the catalog that no module handles: a fault of this server.
fn no_handler(op_id: &str) -> Failure {
    Failure::new(
        "internal_error",
        format!("operation {op_id} has no handler"),
    )
}

// Shared by the domains: lists the server returns whole, and answers that must stay bounded.

/// Offset paging over a list the server returns whole.
/// A scope the call needs because of its arguments, beyond the operation's own `scopes`. The
/// operation checks it itself when it runs.
pub(crate) fn argument_scope(op_id: &str, args: &Value) -> Option<&'static str> {
    match op_id {
        "search.query" => search::kind_scope(args),
        _ => None,
    }
}

pub(super) fn page(items: Vec<Value>, args: &Value) -> Result<Value, Failure> {
    let limit = limit_arg(args, 20)? as usize;
    let offset = match string_arg(args, "cursor") {
        None | Some("") => 0,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| Failure::invalid("cursor is not valid"))?,
    };
    let total = items.len();
    let shown: Vec<Value> = items.into_iter().skip(offset).take(limit).collect();
    let next = (offset + shown.len() < total).then(|| (offset + shown.len()).to_string());
    Ok(json!({"items": shown, "total": total, "nextCursor": next}))
}

pub(super) fn items_of<T: serde::Serialize>(list: &[T]) -> Result<Vec<Value>, Failure> {
    list.iter().map(|item| to_value(item)).collect()
}

/// Caps every array in `value` at `max` items. Names what was cut in `truncated` (path -> total
/// count) on the top-level object, so a client knows the answer is partial.
pub(super) fn cap_arrays(value: &mut Value, max: usize) {
    fn walk(value: &mut Value, path: String, max: usize, cut: &mut Map<String, Value>) {
        match value {
            Value::Array(items) => {
                if items.len() > max {
                    cut.insert(path.clone(), json!(items.len()));
                    items.truncate(max);
                }
                for (index, item) in items.iter_mut().enumerate() {
                    walk(item, format!("{path}[{index}]"), max, cut);
                }
            }
            Value::Object(map) => {
                for (key, item) in map.iter_mut() {
                    let child = if path.is_empty() {
                        key.clone()
                    } else {
                        format!("{path}.{key}")
                    };
                    walk(item, child, max, cut);
                }
            }
            _ => {}
        }
    }
    let mut cut = Map::new();
    walk(value, String::new(), max, &mut cut);
    if !cut.is_empty()
        && let Value::Object(map) = value
    {
        map.insert("truncated".into(), Value::Object(cut));
    }
}

/// PFI-239: the values the caller says it read (`expected`), if it names any.
fn expected<T: serde::de::DeserializeOwned>(args: &Value) -> Result<Option<T>, Failure> {
    match args.get("expected") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|_| Failure::invalid("expected is not valid")),
    }
}

/// `expectedRole`: absent compares nothing, `null` says there was no role.
fn expected_role(args: &Value) -> Result<Option<Option<&str>>, Failure> {
    match args.get("expectedRole") {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(role)) => Ok(Some(Some(role))),
        Some(_) => Err(Failure::invalid("expectedRole must be a role or null")),
    }
}

fn expected_property(properties: Value) -> Value {
    json!({"type": "object", "additionalProperties": false, "properties": properties,
           "description": "The values you read of what you change. A value that someone else changed since is refused with version_conflict."})
}

fn expected_role_property(roles: &[&str]) -> Value {
    let mut values: Vec<Value> = roles.iter().map(|role| json!(role)).collect();
    values.push(Value::Null);
    json!({"type": ["string", "null"], "enum": values,
           "description": "The role you read; null: none."})
}

#[cfg(test)]
mod routing_tests {
    use std::sync::Arc;
    use std::time::Duration;

    use penfii_core::oauth::{HttpClientFetcher, OAuthConfig};
    use sqlx::postgres::PgPoolOptions;
    use uuid::Uuid;

    use super::*;
    use crate::{ListenTuning, Services};

    /// A context that can do nothing: nothing listens at the database's address, and there is no search, object
    /// store or mail server.
    fn context() -> McpContext {
        let pool = PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(1))
            .connect_lazy("postgres://nobody@127.0.0.1:1/none")
            .unwrap();
        let oauth = OAuthConfig::from_lookup(
            "https://penfii.test",
            Arc::new(HttpClientFetcher::new()),
            &|_| None,
        )
        .unwrap();
        let services = Services {
            knowledge: Default::default(),
            objects: None,
            limits: penfii_core::Limits::from_lookup(&|_| None).unwrap(),
            mailer: None,
            invite_links: penfii_core::invite_link::InviteLinks::from_public_url(None),
            turns: Arc::new(penfii_core::fairness::UserGates::new(1)),
            metrics: Default::default(),
        };
        let changes = tokio::sync::broadcast::channel(1).0;
        McpContext::new(
            pool,
            oauth,
            None,
            changes,
            services,
            ListenTuning::default(),
        )
    }

    /// Whatever else an operation answers to no arguments and no rights, it is its handler that answers.
    #[tokio::test]
    async fn every_operation_of_the_catalog_reaches_a_handler() {
        let ctx = context();
        let principal = Principal {
            user_id: Uuid::new_v4(),
            grant_id: Uuid::new_v4(),
            token_id: Uuid::new_v4(),
            expires_at: chrono::Utc::now(),
            client_pk: Uuid::new_v4(),
            client_id: String::new(),
            client_name: String::new(),
            scopes: Vec::new(),
            workspace_filter: None,
        };
        let mut unhandled = Vec::new();
        for op in crate::catalog::all() {
            if let Err(failure) = run(&ctx, &principal, op, &json!({})).await
                && failure.message == no_handler(op.id).message
            {
                unhandled.push(op.id);
            }
        }
        assert_eq!(unhandled, Vec::<&str>::new());
    }
}
