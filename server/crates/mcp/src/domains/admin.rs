//! MCP operations: audit, webhooks (list and revoke), trash, archive and orphaned-resource lists (FEA-171).
//!
//! Read-only apart from `webhook_revoke`. Creating or rotating a webhook (the answer carries a secret),
//! recovering a Project/Doc/Channel manager, permanently deleting a Ticket and changing the MCP policy
//! all need a recent sign-in in the web app; they are in `web_only` and not exposed here.
//! `webhook_revoke` is the one deliberate exception (`web_only::EXCEPTIONS`): it returns no secret, only
//! stops a credential, and is Destructive, so a Workspace administrator has to allow it.

use penfii_core::audit;
use penfii_core::oauth::{Principal, RiskClass};
use penfii_core::{conversation, docs, files, project_access, webhooks, work::ticket_lifecycle};
use serde_json::{Value, json};

use super::{cap_arrays, items_of};
use crate::McpContext;
use crate::catalog::{
    Operation, Toolset, WorkspaceResolver, object_schema, uuid_property, workspace_id_property,
};
use crate::tools::{Done, Failure, done, limit_arg, string_arg, to_value, uuid_arg};

const ADMIN_R: &[&str] = &["admin:read"];
const ARG: WorkspaceResolver = WorkspaceResolver::Argument;
const CHANNEL: WorkspaceResolver = WorkspaceResolver::Query {
    arg: "channelId",
    sql: "SELECT workspace_id FROM penfii.conversations WHERE id = $1",
};

fn schema_storage() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property()}),
        &["workspaceId"],
    )
}

fn schema_audit() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "action": {"type": "string", "description": "Exact action code, or a prefix ending in a dot such as `invitation.`."},
               "limit": {"type": "integer", "minimum": 1, "maximum": 50},
               "cursor": {"type": "string", "description": "nextCursor of the previous page."}}),
        &["workspaceId"],
    )
}
const WEBHOOK: WorkspaceResolver = WorkspaceResolver::Query {
    arg: "webhookId",
    sql: "SELECT workspace_id FROM penfii.webhooks WHERE id = $1",
};

fn schema_webhook_id() -> Value {
    object_schema(
        json!({"webhookId": uuid_property("Webhook id from webhook_list.")}),
        &["webhookId"],
    )
}

fn schema_webhooks() -> Value {
    object_schema(
        json!({"channelId": uuid_property("Channel id from workspace_overview.")}),
        &["channelId"],
    )
}
/// A page of the archive or the trash, newest first: `limit` (1 to 50, default 20) and the opaque `cursor`.
fn lifecycle_page(args: &Value) -> Result<ticket_lifecycle::TicketListQuery, Failure> {
    let archived = match args.get("archived") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(Failure::invalid("archived must be true or false")),
    };
    Ok(ticket_lifecycle::TicketListQuery {
        limit: Some(limit_arg(args, 20)?),
        cursor: string_arg(args, "cursor").map(str::to_owned),
        text: string_arg(args, "text").map(str::to_owned),
        kind: string_arg(args, "kind").map(str::to_owned),
        archived,
        sort: string_arg(args, "sort").map(str::to_owned),
        project_id: None,
    })
}

fn schema_archive_list() -> Value {
    object_schema(
        json!({"projectId": uuid_property("Project id from workspace_overview."),
               "text": {"type": "string", "description": "Only Tickets whose key or title contains this text (case ignored)."},
               "kind": {"type": "string", "enum": ["EPIC", "TASK", "SUBTASK"], "description": "Only this kind of Ticket."},
               "sort": {"type": "string", "enum": ["recent", "oldest", "key"], "description": "Default recent. A cursor belongs to the sort it came with."},
               "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Default 20."},
               "cursor": {"type": "string", "description": "nextCursor of the previous page, as given."}}),
        &["projectId"],
    )
}

fn schema_trash_list() -> Value {
    object_schema(
        json!({"projectId": uuid_property("Project id from workspace_overview."),
               "text": {"type": "string", "description": "Only Tickets whose key or title contains this text (case ignored)."},
               "archived": {"type": "boolean", "description": "true: only Tickets that were also archived; false: only the others."},
               "sort": {"type": "string", "enum": ["recent", "purge", "key"], "description": "Default recent (latest trashed first); purge: soonest to be purged first. A cursor belongs to the sort it came with."},
               "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Default 20."},
               "cursor": {"type": "string", "description": "nextCursor of the previous page, as given."}}),
        &["projectId"],
    )
}
fn schema_ws() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property()}),
        &["workspaceId"],
    )
}

pub static OPS: &[Operation] = &[
    Operation::new(
        Toolset::Admin,
        "workspace.storage",
        "workspace_storage",
        "Workspace file storage",
        "How much a Workspace's files take, by where they are used, and the limits and clean-up settings. Only an owner or admin may read it (Core decides). Read-only.",
        ADMIN_R,
        RiskClass::Read,
        ARG,
        schema_storage,
    ),
    Operation::new(
        Toolset::Admin,
        "audit.list",
        "audit_list",
        "Workspace audit log",
        "Audit entries of a Workspace, newest first, paged (limit up to 50, cursor), filtered by `action`. Only an owner, admin or security auditor may read it (Core decides). Entries made through MCP carry via=mcp, the client and grant. Read-only.",
        ADMIN_R,
        RiskClass::Read,
        ARG,
        schema_audit,
    ),
    Operation::new(
        Toolset::Admin,
        "webhook.revoke",
        "webhook_revoke",
        "Revoke a channel webhook",
        "Stop a channel webhook for good: posts to its address are refused from now on. The answer shows no secret. It cannot be undone (a new webhook is made in the web app, as creating and rotating are web-only: workspace_web_only). Only people who manage the channel's webhooks; a second call returns the webhook as it is. Destructive: a Workspace administrator has to allow it.",
        &["conversation:write"],
        RiskClass::Destructive,
        WEBHOOK,
        schema_webhook_id,
    ),
    Operation::new(
        Toolset::Admin,
        "webhook.list",
        "webhook_list",
        "List a channel's webhooks",
        "Webhooks of a channel: id, name, auth mode, acting user, revoked flag and dates. Never includes secrets or URLs with tokens. Creating and rotating webhooks is web-only (workspace_web_only); webhook_revoke stops one. Read-only.",
        ADMIN_R,
        RiskClass::Read,
        CHANNEL,
        schema_webhooks,
    ),
    Operation::new(
        Toolset::Admin,
        "trash.list",
        "trash_list",
        "Tickets in a Project's trash",
        "Trashed Tickets of a Project (key, title, deleted time and who deleted them) for a Project admin, most recently trashed first by default, filtered by `text`, `archived` and `sort`, paged (limit up to 50, opaque cursor; total counts the whole trash). Read-only. Restore a Ticket with the ticket tools; permanent deletion is web-only.",
        ADMIN_R,
        RiskClass::Read,
        WorkspaceResolver::Project,
        schema_trash_list,
    ),
    Operation::new(
        Toolset::Admin,
        "archive.list",
        "archive_list",
        "Archived Tickets of a Project",
        "Archived Tickets of a Project the person can read, newest first by default, filtered by `text`, `kind` and `sort`, paged (limit up to 50, opaque cursor; total counts every archived Ticket the person can see). Read-only.",
        ADMIN_R,
        RiskClass::Read,
        WorkspaceResolver::Project,
        schema_archive_list,
    ),
    Operation::new(
        Toolset::Admin,
        "recovery.projects_without_admin",
        "recovery_projects_without_admin",
        "Projects that have no admin",
        "Projects of a Workspace with no active admin (owner/admin per Core). Read-only. Giving them an admin is done in the web app (re-authentication required).",
        ADMIN_R,
        RiskClass::Read,
        ARG,
        schema_ws,
    ),
    Operation::new(
        Toolset::Admin,
        "recovery.docs_without_manager",
        "recovery_docs_without_manager",
        "Docs that have no manager",
        "Docs with no active manager. Read-only. Recovery is web-only.",
        ADMIN_R,
        RiskClass::Read,
        ARG,
        schema_ws,
    ),
    Operation::new(
        Toolset::Admin,
        "recovery.channels_without_manager",
        "recovery_channels_without_manager",
        "Channels that have no manager",
        "Channels with no active manager. Read-only. Recovery is web-only.",
        ADMIN_R,
        RiskClass::Read,
        ARG,
        schema_ws,
    ),
];

pub(super) async fn run(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    run_admin(ctx, principal, op, args).await
}

async fn run_admin(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    let (user, pool) = (principal.user_id, &ctx.pool);
    match op.id {
        "workspace.storage" => {
            let workspace = uuid_arg(args, "workspaceId")?;
            let storage =
                files::workspace_storage(pool, &ctx.services.limits, user, workspace).await?;
            Ok(done(to_value(&storage)?))
        }
        "audit.list" => {
            let workspace = uuid_arg(args, "workspaceId")?;
            let page = audit::list_audit(
                pool,
                user,
                workspace,
                string_arg(args, "action"),
                Some(limit_arg(args, 20)?),
                string_arg(args, "cursor"),
            )
            .await?;
            let mut value = to_value(&page)?;
            cap_arrays(&mut value, 50);
            Ok(done(value))
        }
        "webhook.revoke" => {
            let webhook_id = uuid_arg(args, "webhookId")?;
            let webhook = webhooks::revoke_webhook(pool, user, webhook_id).await?;
            Ok(Done::about(to_value(&webhook)?, "webhook", webhook_id))
        }
        "webhook.list" => {
            let channel = uuid_arg(args, "channelId")?;
            let list = webhooks::list_webhooks(pool, user, channel).await?;
            Ok(Done::about(to_value(&list)?, "channel", channel))
        }
        "trash.list" => {
            let project = uuid_arg(args, "projectId")?;
            let found =
                ticket_lifecycle::list_trash(pool, user, project, &lifecycle_page(args)?).await?;
            Ok(done(json!({
                "items": items_of(&found.items)?,
                "total": found.total,
                "nextCursor": found.next_cursor,
            })))
        }
        "archive.list" => {
            let project = uuid_arg(args, "projectId")?;
            let found =
                ticket_lifecycle::list_archived(pool, user, project, &lifecycle_page(args)?)
                    .await?;
            Ok(done(json!({
                "items": items_of(&found.items)?,
                "total": found.total,
                "nextCursor": found.next_cursor,
            })))
        }
        "recovery.projects_without_admin" => {
            let items =
                project_access::projects_without_admin(pool, user, uuid_arg(args, "workspaceId")?)
                    .await?;
            Ok(done(
                json!({"items": to_value(&items)?, "recovery": "web-only (re-authentication required)"}),
            ))
        }
        "recovery.docs_without_manager" => {
            let items =
                docs::recovery::docs_without_manager(pool, user, uuid_arg(args, "workspaceId")?)
                    .await?;
            Ok(done(
                json!({"items": to_value(&items)?, "recovery": "web-only (re-authentication required)"}),
            ))
        }
        "recovery.channels_without_manager" => {
            let items = conversation::recovery::channels_without_manager(
                pool,
                user,
                uuid_arg(args, "workspaceId")?,
            )
            .await?;
            Ok(done(
                json!({"items": to_value(&items)?, "recovery": "web-only (re-authentication required)"}),
            ))
        }
        other => Err(super::no_handler(other)),
    }
}
