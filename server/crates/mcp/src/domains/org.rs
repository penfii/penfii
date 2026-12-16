//! MCP operations: Workspace, Teams, Departments, members and invitations (FEA-169).
//!
//! Not here, on purpose (see `web_only`): changing a member's role, forced removal, enabling or
//! disabling an account, and invitations that hand out OWNER or ADMIN. An invitation's secret link
//! is never returned: only the invitation's id, target, role, expiry and mail status.

use penfii_contracts::TeamMemberInput;
use penfii_core::oauth::{Principal, RiskClass};
use penfii_core::{access, admin, conversation, organization, project_access};
use serde_json::{Value, json};

use super::{Handled, cap_arrays, items_of, page};
use crate::McpContext;
use crate::catalog::{
    Dedupe, Operation, Toolset, WorkspaceResolver, idempotency_key_property, object_schema,
    short_markdown_input, uuid_property, workspace_id_property,
};
use crate::content_input::Feedback;
use crate::tools::{
    Done, Failure, announce, done, idempotency, nullable, string_arg, to_value, uuid_arg,
};

const WS_R: &[&str] = &["workspace:read"];
const WS_W: &[&str] = &["workspace:write"];
const MEMBER_R: &[&str] = &["member:read"];
const MEMBER_W: &[&str] = &["member:write"];
const TEAM_W: &[&str] = &["team:write"];
const ARG: WorkspaceResolver = WorkspaceResolver::Argument;

fn ws_only() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property()}),
        &["workspaceId"],
    )
}
fn team_id_prop() -> Value {
    uuid_property("Team id from workspace_overview.")
}
fn schema_paged() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Default 20."},
               "cursor": {"type": "string", "description": "nextCursor of the previous page."}}),
        &["workspaceId"],
    )
}
fn schema_team() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop()}),
        &["workspaceId", "teamId"],
    )
}
fn schema_offboarding() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "userId": uuid_property("Person id from member_search or member_list.")}),
        &["workspaceId", "userId"],
    )
}
fn schema_workspace_create() -> Value {
    object_schema(
        json!({"name": {"type": "string", "minLength": 1},
               "timeZone": {"type": "string", "description": "IANA zone such as Asia/Seoul."}}),
        &["name", "timeZone"],
    )
}
fn schema_workspace_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "name": {"type": "string"},
               "timeZone": {"type": "string"}}),
        &["workspaceId"],
    )
}
fn schema_team_create() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "name": {"type": "string", "minLength": 1},
               "description": short_markdown_input("The Team description, at most 2000 characters.", false),
               "members": {"type": "array", "minItems": 1, "description": "First members; the creator is not added unless listed.",
                   "items": {"type": "object", "properties": {
                       "userId": uuid_property("Person id."),
                       "role": {"type": "string", "enum": ["MANAGER", "MEMBER"]}},
                       "required": ["userId", "role"], "additionalProperties": false}},
               "idempotencyKey": idempotency_key_property()}),
        &["workspaceId", "name", "members"],
    )
}
fn schema_team_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "name": {"type": "string"},
               "description": short_markdown_input("The Team description, at most 2000 characters. null clears it.", true)}),
        &["workspaceId", "teamId"],
    )
}
fn schema_team_member_set() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "userId": uuid_property("An active Workspace member."),
               "role": {"type": "string", "enum": ["MANAGER", "MEMBER"]}}),
        &["workspaceId", "teamId", "userId", "role"],
    )
}
fn schema_team_member() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "userId": uuid_property("The Team member.")}),
        &["workspaceId", "teamId", "userId"],
    )
}
fn schema_department_create() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "name": {"type": "string", "minLength": 1},
               "parentId": {"type": ["string", "null"], "format": "uuid", "description": "Parent department; null for the top level."},
               "idempotencyKey": idempotency_key_property()}),
        &["workspaceId", "name"],
    )
}
fn schema_department_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "departmentId": uuid_property("Department id from department_list."),
               "name": {"type": "string", "minLength": 1},
               "parentId": {"type": ["string", "null"], "format": "uuid"}}),
        &["workspaceId", "departmentId", "name"],
    )
}
fn schema_department() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "departmentId": uuid_property("Department id from department_list.")}),
        &["workspaceId", "departmentId"],
    )
}
fn schema_team_place() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "departmentId": {"type": ["string", "null"], "format": "uuid", "description": "null takes the Team out of any department."}}),
        &["workspaceId", "teamId", "departmentId"],
    )
}
fn schema_invitation_create() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "email": {"type": "string", "format": "email"},
               "teamId": uuid_property("Optional Team the new member joins on accepting (as MEMBER)."),
               "idempotencyKey": idempotency_key_property()}),
        &["workspaceId", "email"],
    )
}
fn schema_invitation() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "invitationId": uuid_property("Invitation id from invitation_list.")}),
        &["workspaceId", "invitationId"],
    )
}
fn schema_invitation_reissue() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "invitationId": uuid_property("Invitation id from invitation_list."),
               "idempotencyKey": idempotency_key_property()}),
        &["workspaceId", "invitationId"],
    )
}

pub static OPS: &[Operation] = &[
    Operation::new(
        Toolset::Org,
        "member.list",
        "member_list",
        "List Workspace members",
        "The Workspace's member roster with roles and states (needs an owner/admin per Core). Paged (limit up to 50, cursor). Read-only. Changing roles or removing people is done in the web app (workspace_web_only).",
        MEMBER_R,
        RiskClass::Read,
        ARG,
        schema_paged,
    ),
    Operation::new(
        Toolset::Org,
        "member.directory",
        "member_directory",
        "List people in a Workspace",
        "People of a Workspace as every member sees them (name, e-mail, role, `state`: ACTIVE first, then the INACTIVE ones, who no longer sign in). Paged. Read-only. To find one person use member_search.",
        MEMBER_R,
        RiskClass::Read,
        ARG,
        schema_paged,
    ),
    Operation::new(
        Toolset::Org,
        "member.offboarding_impact",
        "member_offboarding_impact",
        "What removing a member would affect",
        "Projects and channels that would be left without an admin or manager if the person left. Read-only; removal itself is web-only.",
        MEMBER_R,
        RiskClass::Read,
        ARG,
        schema_offboarding,
    ),
    Operation::new(
        Toolset::Org,
        "team.projects",
        "team_projects",
        "Projects of a Team",
        "Projects linked to a Team with the Team's participation role. Read-only.",
        WS_R,
        RiskClass::Read,
        ARG,
        schema_team,
    ),
    Operation::new(
        Toolset::Org,
        "team.members",
        "team_members",
        "Members of a Team",
        "A Team's roster with roles (MANAGER, MEMBER). Read-only.",
        MEMBER_R,
        RiskClass::Read,
        ARG,
        schema_team,
    ),
    Operation::new(
        Toolset::Org,
        "department.list",
        "department_list",
        "List departments",
        "The Workspace's department tree (id, name, parent, position). Read-only.",
        WS_R,
        RiskClass::Read,
        ARG,
        ws_only,
    ),
    Operation::new(
        Toolset::Org,
        "invitation.list",
        "invitation_list",
        "List invitations",
        "Invitations of a Workspace with status, role, expiry and mail status (SENT, FAILED, NOT_CONFIGURED). Never includes links. Needs an owner/admin per Core. Read-only.",
        MEMBER_R,
        RiskClass::Read,
        ARG,
        ws_only,
    ),
    Operation::new(
        Toolset::Org,
        "workspace.create",
        "workspace_create",
        "Create a Workspace",
        "Create a Workspace owned by the person, where the instance allows it (usually only the first one; otherwise `workspace_creation_closed`). Needs a connection that is not limited to chosen Workspaces.",
        WS_W,
        RiskClass::Write,
        WorkspaceResolver::None,
        schema_workspace_create,
    ),
    Operation::new(
        Toolset::Org,
        "workspace.update",
        "workspace_update",
        "Update Workspace settings",
        "Change the Workspace name or time zone (owner/admin per Core).",
        WS_W,
        RiskClass::Write,
        ARG,
        schema_workspace_update,
    ),
    Operation::new(
        Toolset::Org,
        "team.create",
        "team_create",
        "Create a Team",
        "Create a Team with its first members (at least one, each MANAGER or MEMBER). Owner/admin per Core. Pass idempotencyKey to retry safely: the same key returns the Team it made, and the same key with another request is idempotency_conflict.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team_create,
    )
    .dedupe(Dedupe::CoreKey),
    Operation::new(
        Toolset::Org,
        "team.update",
        "team_update",
        "Update a Team",
        "Rename a Team or change its description.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team_update,
    ),
    Operation::new(
        Toolset::Org,
        "team.archive",
        "team_archive",
        "Archive a Team",
        "Archive a Team (reversible with team_restore). Its access to Projects follows Core's rules for archived Teams.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team,
    ),
    Operation::new(
        Toolset::Org,
        "team.restore",
        "team_restore",
        "Restore an archived Team",
        "Bring an archived Team back.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team,
    ),
    Operation::new(
        Toolset::Org,
        "team.member_set",
        "team_member_set",
        "Add or change a Team member",
        "Put an active member in a Team, or change their role. Core refuses adding yourself to a Team that would make you admin of a Project you do not administer (`team_self_promotion`) and removing the last manager.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team_member_set,
    ),
    Operation::new(
        Toolset::Org,
        "team.member_remove",
        "team_member_remove",
        "Remove a Team member",
        "Take a person out of a Team (not out of the Workspace). The answer says `removed: false` when the person was not a member of the Team (nothing changed, as in the web app). The last manager cannot be removed.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team_member,
    ),
    Operation::new(
        Toolset::Org,
        "department.create",
        "department_create",
        "Create a department",
        "Create a department, optionally under a parent. Pass idempotencyKey to retry safely: the same key returns the department it made, and the same key with another request is idempotency_conflict.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_department_create,
    )
    .dedupe(Dedupe::CoreKey),
    Operation::new(
        Toolset::Org,
        "department.update",
        "department_update",
        "Update a department",
        "Rename or move a department.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_department_update,
    ),
    Operation::new(
        Toolset::Org,
        "department.delete",
        "department_delete",
        "Delete a department",
        "Delete a department; its Teams and sub-departments move up one level, so no Team, member or Project access is lost.",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_department,
    ),
    Operation::new(
        Toolset::Org,
        "department.place_team",
        "department_place_team",
        "Put a Team in a department",
        "Place a Team in a department, or take it out (departmentId null).",
        TEAM_W,
        RiskClass::Write,
        ARG,
        schema_team_place,
    ),
    Operation::new(
        Toolset::Org,
        "invitation.create",
        "invitation_create",
        "Invite someone as a member",
        "Invite an e-mail address to join as MEMBER (optionally into a Team). The answer carries `inviteLink`, the link to give to the invited person: it starts with the Workspace's configured service address (PENFII_PUBLIC_URL), not with the address this client is connected through. It is shown only in this answer (invitation_list never shows it); if it is lost or may have leaked, re-issue the invitation (the old link stops working). The server also mails the link when e-mail is set up (`emailStatus` SENT / FAILED / NOT_CONFIGURED); a failed mail leaves a valid invitation. An address that already has a valid open invitation is refused with `invitation_open` and the invitation's id, so a link already handed out is never replaced: use invitation_reissue for a new link. If `inviteLink` is absent, `linkProblem` says what the operator must set up (a reachable https PENFII_PUBLIC_URL). Pass idempotencyKey to retry safely: a retry returns the invitation again without a link (the link is not kept), so keep the first answer. The answer may stay in this client's conversation history and logs, which Penfii cannot control. Inviting as OWNER or ADMIN is web-only.",
        MEMBER_W,
        RiskClass::Write,
        ARG,
        schema_invitation_create,
    )
    .dedupe(Dedupe::CoreKey),
    Operation::new(
        Toolset::Org,
        "invitation.reissue",
        "invitation_reissue",
        "Send an invitation again",
        "Give an open MEMBER invitation a new link and expiry. The link it had stops working at once, also when it was already handed out. The answer carries the new `inviteLink` (see invitation_create; shown only here) and the invitation is mailed again when e-mail is set up. Pass idempotencyKey to retry safely: a retry returns the invitation without a link and does not void the new link again. OWNER/ADMIN invitations are re-issued in the web app.",
        MEMBER_W,
        RiskClass::Write,
        ARG,
        schema_invitation_reissue,
    )
    .dedupe(Dedupe::CoreKey),
    Operation::new(
        Toolset::Org,
        "invitation.revoke",
        "invitation_revoke",
        "Revoke an invitation",
        "Cancel an open invitation; its link stops working.",
        MEMBER_W,
        RiskClass::Write,
        ARG,
        schema_invitation,
    ),
];

/// The invitation as MCP shows it. The link is in the answer of creating or re-issuing it and
/// nowhere else; the bare secret is never shown.
fn invitation_value(invitation: &penfii_contracts::Invitation) -> Value {
    let note = match (&invitation.invite_link, invitation.link_problem.as_deref()) {
        (Some(_), _) => {
            "Give inviteLink to the invited person; it works until expiresAt. It is shown only in this answer, not in invitation_list. If it is lost or may have leaked, re-issue the invitation (the old link stops working)."
        }
        (None, Some("link_not_recoverable")) => {
            "This answer repeats an earlier request and has no link: the link is not kept. Use the link from the first answer, or re-issue the invitation for a new one (the old link stops working)."
        }
        (None, Some(_)) => {
            "The invitation exists but no link can be made: the service address (PENFII_PUBLIC_URL) is missing or not one other people can open (it must be an https address, not localhost). An operator sets it up; then re-issue the invitation to get the link."
        }
        (None, None) => "No link was made.",
    };
    json!({
        "id": invitation.id,
        "workspaceId": invitation.workspace_id,
        "email": invitation.email,
        "role": invitation.role,
        "teamId": invitation.team_id,
        "expiresAt": invitation.expires_at,
        "reissued": invitation.reissued,
        "emailStatus": invitation.email_status,
        "emailError": invitation.email_error,
        "inviteLink": invitation.invite_link,
        "linkProblem": invitation.link_problem,
        "linkNote": note,
    })
}

/// The caller's own retry key, or `None` when there is none (then nothing is deduplicated).
fn optional_key(args: &Value) -> Result<Option<String>, Failure> {
    match args.get("idempotencyKey") {
        None | Some(Value::Null) => Ok(None),
        Some(_) => idempotency(args).map(Some),
    }
}

fn web_only(what: &str) -> Failure {
    Failure::new(
        "web_only",
        format!("{what} is done in the web app, not through MCP (see workspace_web_only)"),
    )
}

pub(super) async fn run(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Handled {
    Some(run_org(ctx, principal, op, args).await)
}

async fn run_org(
    ctx: &McpContext,
    principal: &Principal,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    let user = principal.user_id;
    let pool = &ctx.pool;
    let ws = || uuid_arg(args, "workspaceId");
    match op.id {
        "member.list" => {
            let members = admin::list_members(pool, user, ws()?).await?;
            Ok(done(page(items_of(&members)?, args)?))
        }
        "member.directory" => {
            let people = admin::list_people(pool, user, ws()?).await?;
            Ok(done(page(items_of(&people)?, args)?))
        }
        "member.offboarding_impact" => {
            let (workspace, target) = (ws()?, uuid_arg(args, "userId")?);
            let projects =
                project_access::offboarding_impact(pool, user, workspace, target).await?;
            let channels =
                conversation::recovery::offboarding_impact(pool, user, workspace, target).await?;
            let mut value = json!({"projects": to_value(&projects)?, "channels": to_value(&channels)?,
                "note": "Forced removal is done in the web app (workspace_web_only)."});
            cap_arrays(&mut value, 100);
            Ok(done(value))
        }
        "team.projects" => {
            let items =
                organization::team_projects(pool, user, ws()?, uuid_arg(args, "teamId")?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "team.members" => {
            let items =
                admin::list_team_members(pool, user, ws()?, uuid_arg(args, "teamId")?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "department.list" => {
            let items = organization::list_departments(pool, user, ws()?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "invitation.list" => {
            let items = admin::list_invitations(pool, user, ws()?).await?;
            Ok(done(page(items_of(&items)?, args)?))
        }
        "workspace.create" => {
            // Not tied to a Workspace yet, so no Workspace policy or restriction applies to the call.
            // A connection limited to chosen Workspaces may not make new ones.
            if principal.workspace_filter.is_some() {
                return Err(Failure::new(
                    "forbidden",
                    "this connection is limited to chosen Workspaces and cannot create one",
                ));
            }
            let workspace = organization::create_workspace(
                pool,
                user,
                string_arg(args, "name").unwrap_or(""),
                string_arg(args, "timeZone").unwrap_or(""),
            )
            .await?;
            Ok(Done::about_own(to_value(&workspace)?, "workspace"))
        }
        "workspace.update" => {
            let workspace = organization::update_workspace(
                pool,
                user,
                ws()?,
                string_arg(args, "name"),
                string_arg(args, "timeZone"),
            )
            .await?;
            Ok(Done::about_own(to_value(&workspace)?, "workspace"))
        }
        "team.create" => {
            let mut feedback = Feedback::default();
            let description = feedback.read_short(args, "description")?.flatten();
            let members: Vec<TeamMemberInput> =
                serde_json::from_value(args.get("members").cloned().unwrap_or(Value::Null))
                    .map_err(|_| Failure::invalid("members must be a list of {userId, role}"))?;
            let team = organization::create_team_keyed(
                pool,
                user,
                ws()?,
                string_arg(args, "name").unwrap_or(""),
                description.as_deref(),
                &members,
                crate::tools::optional_idempotency(args)?.as_deref(),
            )
            .await?;
            Ok(feedback.apply(Done::about_own(to_value(&team)?, "team")))
        }
        "team.update" => {
            let mut feedback = Feedback::default();
            let description = feedback.read_short(args, "description")?;
            let team = organization::update_team(
                pool,
                user,
                ws()?,
                uuid_arg(args, "teamId")?,
                string_arg(args, "name"),
                description.as_ref().map(|text| text.as_deref()),
            )
            .await?;
            Ok(feedback.apply(Done::about_own(to_value(&team)?, "team")))
        }
        "team.archive" | "team.restore" => {
            let team = organization::set_team_archived(
                pool,
                user,
                ws()?,
                uuid_arg(args, "teamId")?,
                op.id == "team.archive",
            )
            .await?;
            Ok(Done::about_own(to_value(&team)?, "team"))
        }
        "team.member_set" => {
            let team_id = uuid_arg(args, "teamId")?;
            let (added, notices) = admin::add_team_member(
                pool,
                user,
                ws()?,
                team_id,
                uuid_arg(args, "userId")?,
                string_arg(args, "role").unwrap_or(""),
            )
            .await?;
            announce(ctx, notices);
            Ok(Done::about(
                json!({"added": added, "teamId": team_id}),
                "team",
                team_id,
            ))
        }
        "team.member_remove" => {
            let team_id = uuid_arg(args, "teamId")?;
            let (removed, notices) = admin::remove_team_member_reporting(
                pool,
                user,
                ws()?,
                team_id,
                uuid_arg(args, "userId")?,
            )
            .await?;
            announce(ctx, notices);
            Ok(Done::about(
                json!({"removed": removed, "teamId": team_id}),
                "team",
                team_id,
            ))
        }
        "department.create" => {
            let parent = nullable(args, "parentId", crate::tools::parse_uuid)?.flatten();
            let department = organization::create_department_keyed(
                pool,
                user,
                ws()?,
                string_arg(args, "name").unwrap_or(""),
                parent,
                crate::tools::optional_idempotency(args)?.as_deref(),
            )
            .await?;
            Ok(Done::about_own(to_value(&department)?, "department"))
        }
        "department.update" => {
            let department_id = uuid_arg(args, "departmentId")?;
            // An absent `parentId` keeps the parent as it is when the update runs (null moves the
            // department to the top level); core reads it under the department's row lock.
            let parent = match nullable(args, "parentId", crate::tools::parse_uuid)? {
                Some(parent) => organization::ParentChange::Set(parent),
                None => organization::ParentChange::Keep,
            };
            let department = organization::update_department_with(
                pool,
                user,
                ws()?,
                department_id,
                string_arg(args, "name").unwrap_or(""),
                parent,
            )
            .await?;
            Ok(Done::about_own(to_value(&department)?, "department"))
        }
        "department.delete" => {
            let id = uuid_arg(args, "departmentId")?;
            organization::delete_department(pool, user, ws()?, id).await?;
            Ok(Done::about(json!({"deleted": true}), "department", id))
        }
        "department.place_team" => {
            let department = nullable(args, "departmentId", crate::tools::parse_uuid)?
                .ok_or_else(|| Failure::invalid("departmentId is required (null removes)"))?;
            let team =
                organization::place_team(pool, user, ws()?, uuid_arg(args, "teamId")?, department)
                    .await?;
            Ok(Done::about_own(to_value(&team)?, "team"))
        }
        "invitation.create" => {
            // Q1/Q2: only MEMBER invitations; the role is not an argument, so an OWNER/ADMIN
            // invitation cannot be asked for. A role of null is no role, and MEMBER is what the tool makes anyway.
            match args.get("role") {
                None | Some(Value::Null) => {}
                Some(Value::String(role)) if role == "MEMBER" => {}
                Some(_) => return Err(web_only("Inviting with a role other than MEMBER")),
            }
            let invitation = organization::create_invitation(
                pool,
                &ctx.services.limits,
                ctx.services.mailer.as_deref(),
                &ctx.services.invite_links,
                user,
                ws()?,
                string_arg(args, "email").unwrap_or(""),
                "MEMBER",
                crate::tools::optional_uuid(args, "teamId")?,
                optional_key(args)?.as_deref(),
            )
            .await?;
            Ok(Done::about_own(invitation_value(&invitation), "invitation"))
        }
        "invitation.reissue" => {
            let (workspace, id) = (ws()?, uuid_arg(args, "invitationId")?);
            // An OWNER/ADMIN invitation is re-issued in the web app. The role is looked up only for
            // someone who is allowed to see invitations at all, so existence is not revealed.
            let mut conn = pool.acquire().await?;
            let role = access::require_member(&mut conn, workspace, user).await?;
            drop(conn);
            if role == "OWNER" || role == "ADMIN" {
                let invited: Option<String> = sqlx::query_scalar(
                    "SELECT role FROM penfii.workspace_invitations WHERE id = $1 AND workspace_id = $2",
                )
                .bind(id)
                .bind(workspace)
                .fetch_optional(pool)
                .await?;
                if invited.is_some_and(|role| role != "MEMBER") {
                    return Err(web_only("Re-issuing an OWNER or ADMIN invitation"));
                }
            }
            let invitation = organization::reissue_invitation(
                pool,
                &ctx.services.limits,
                ctx.services.mailer.as_deref(),
                &ctx.services.invite_links,
                user,
                workspace,
                id,
                optional_key(args)?.as_deref(),
            )
            .await?;
            Ok(Done::about_own(invitation_value(&invitation), "invitation"))
        }
        "invitation.revoke" => {
            let id = uuid_arg(args, "invitationId")?;
            admin::revoke_invitation(pool, user, ws()?, id).await?;
            Ok(Done::about(json!({"revoked": true}), "invitation", id))
        }
        other => Err(Failure::new(
            "internal_error",
            format!("operation {other} has no handler"),
        )),
    }
}
