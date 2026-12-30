//! MCP operations on the Workspaces a person belongs to and on finding people. They are the first operations of
//! the gateway, so they are declared in `crate::catalog`, not in an `OPS` of this module.

use penfii_core::oauth::{Principal, RiskClass, policy};
use penfii_core::{directory, organization};
use serde_json::{Value, json};

use crate::McpContext;
use crate::catalog::Operation;
use crate::tools::{Done, Failure, done, limit_arg, string_arg, to_value, uuid_arg};

pub(super) async fn run(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    let user = principal.user_id;
    async {
        match op.id {
            "workspace.mcp_policy" => {
                let workspace_id = uuid_arg(args, "workspaceId")?;
                let policy =
                    policy::get(&ctx.pool, ctx.oauth.policy_defaults, user, workspace_id).await?;
                Ok(done(to_value(&policy)?))
            }
            "workspace.web_only" => Ok(done(json!({
                "webOnly": crate::web_only::ENTRIES.iter().map(|entry| json!({
                    "action": entry.action,
                    "why": entry.why,
                    "whereInWeb": entry.where_in_web,
                })).collect::<Vec<_>>(),
            }))),
            "workspace.list" => {
                let mut items = Vec::new();
                for workspace in penfii_core::organization::list_workspaces(&ctx.pool, user).await?
                {
                    if principal
                        .workspace_filter
                        .as_ref()
                        .is_some_and(|allowed| !allowed.contains(&workspace.id))
                    {
                        continue;
                    }
                    let effective =
                        policy::effective(&ctx.pool, ctx.oauth.policy_defaults, workspace.id)
                            .await?;
                    if effective.allows(RiskClass::Read) {
                        items.push(to_value(&workspace)?);
                    }
                }
                Ok(done(json!({"workspaces": items})))
            }
            "workspace.overview" => {
                let workspace_id = uuid_arg(args, "workspaceId")?;
                // Read first: access that changes meanwhile then makes the next answer's version differ.
                let version = penfii_core::platform::access_version(&ctx.pool, user).await?;
                let (space, positions) =
                    organization::space_with_positions(&ctx.pool, user, workspace_id).await?;
                let mut overview = to_value(&space)?;
                for (shown, channel) in overview["channels"]
                    .as_array_mut()
                    .into_iter()
                    .flatten()
                    .zip(&space.channels)
                {
                    shown["lastChangeSeq"] = json!(positions.get(&channel.id));
                }
                overview["accessVersion"] = json!(version);
                Ok(done(overview))
            }
            "member.search" => {
                let workspace_id = uuid_arg(args, "workspaceId")?;
                let found = directory::search(
                    &ctx.pool,
                    user,
                    workspace_id,
                    string_arg(args, "query").unwrap_or(""),
                    Some("person"),
                    Some(limit_arg(args, 20)?),
                )
                .await?;
                Ok(done(to_value(&found)?))
            }
            other => Err(super::no_handler(other)),
        }
    }
    .await
}
