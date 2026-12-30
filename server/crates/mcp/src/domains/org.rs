//! MCP operations: Workspace, Teams, Departments, members and invitations (FEA-169).
//!
//! Not here, on purpose (see `web_only`): changing a member's role, forced removal, enabling or
//! disabling an account, and invitations that hand out OWNER or ADMIN. An invitation's secret link
//! is never returned: only the invitation's id, target, role, expiry and mail status.

use penfii_contracts::TeamMemberInput;
use penfii_core::oauth::scopes;
use penfii_core::oauth::{Principal, RiskClass};
use penfii_core::{admin, conversation, invitations, organization, project_access, teams};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    cap_arrays, expected, expected_property, expected_role, expected_role_property, items_of, page,
};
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

async fn team_archive_or_restore(
    ctx: &McpContext,
    user: Uuid,
    op: &Operation,
    args: &Value,
) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let team = teams::set_team_archived(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        uuid_arg(args, "teamId")?,
        op.id == "team.archive",
    )
    .await?;
    Ok(Done::about_own(to_value(&team)?, "team"))
}
fn schema_offboarding() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "userId": uuid_property("Person id from member_search or member_list.")}),
        &["workspaceId", "userId"],
    )
}

async fn member_offboarding_impact(
    ctx: &McpContext,
    principal: &Principal,
    args: &Value,
) -> Result<Done, Failure> {
    let (pool, user) = (&ctx.pool, principal.user_id);
    let (workspace, target) = (uuid_arg(args, "workspaceId")?, uuid_arg(args, "userId")?);
    let impact = project_access::offboarding_impact(pool, user, workspace, target).await?;
    let channels =
        conversation::recovery::offboarding_impact(pool, user, workspace, target).await?;
    let mut value = json!({"projects": to_value(&impact.projects)?, "channels": to_value(&channels)?,
        "openAssignedTicketsVisible": impact.open_assigned_tickets_visible,
        "note": "Forced removal is done in the web app (workspace_web_only)."});
    // A number about Tickets is about Tickets: an app the person did not let read them does not get it (PFI-359).
    if !scopes::grants(&principal.scopes, "ticket:read")
        && let Some(map) = value.as_object_mut()
    {
        map.remove("openAssignedTicketsVisible");
        map.insert("note".into(), json!("Forced removal is done in the web app (workspace_web_only). openAssignedTicketsVisible is left out: it needs the ticket:read permission."));
    }
    cap_arrays(&mut value, 100);
    Ok(done(value))
}
fn schema_workspace_create() -> Value {
    object_schema(
        json!({"name": {"type": "string", "minLength": 1},
               "timeZone": {"type": "string", "description": "IANA zone such as Asia/Seoul."}}),
        &["name", "timeZone"],
    )
}

async fn workspace_create(
    ctx: &McpContext,
    principal: &Principal,
    args: &Value,
) -> Result<Done, Failure> {
    let user = principal.user_id;
    let pool = &ctx.pool;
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
fn schema_workspace_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "name": {"type": "string"},
               "timeZone": {"type": "string"},
               "expected": expected_property(json!({"name": {"type": "string"}, "timeZone": {"type": "string"}}))}),
        &["workspaceId"],
    )
}

async fn workspace_update(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let workspace = organization::update_workspace(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        string_arg(args, "name"),
        string_arg(args, "timeZone"),
        expected(args)?.as_ref(),
    )
    .await?;
    Ok(Done::about_own(to_value(&workspace)?, "workspace"))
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

async fn team_create(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let mut feedback = Feedback::default();
    let description = feedback.read_short(args, "description")?.flatten();
    let members: Vec<TeamMemberInput> =
        serde_json::from_value(args.get("members").cloned().unwrap_or(Value::Null))
            .map_err(|_| Failure::invalid("members must be a list of {userId, role}"))?;
    let team = teams::create_team_keyed(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        string_arg(args, "name").unwrap_or(""),
        description.as_deref(),
        &members,
        crate::tools::optional_idempotency(args)?.as_deref(),
    )
    .await?;
    Ok(feedback.apply(Done::about_own(to_value(&team)?, "team")))
}
fn schema_team_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "name": {"type": "string"},
               "description": short_markdown_input("The Team description, at most 2000 characters. null clears it.", true),
               "expected": expected_property(json!({"name": {"type": "string"}, "description": {"type": ["string", "null"]}}))}),
        &["workspaceId", "teamId"],
    )
}

async fn team_update(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let mut feedback = Feedback::default();
    let description = feedback.read_short(args, "description")?;
    let team = teams::update_team(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        uuid_arg(args, "teamId")?,
        string_arg(args, "name"),
        description.as_ref().map(|text| text.as_deref()),
        expected(args)?.as_ref(),
    )
    .await?;
    Ok(feedback.apply(Done::about_own(to_value(&team)?, "team")))
}
fn schema_team_member_set() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "userId": uuid_property("An active Workspace member."),
               "role": {"type": "string", "enum": ["MANAGER", "MEMBER"]},
               "expectedRole": expected_role_property(&["MANAGER", "MEMBER"])}),
        &["workspaceId", "teamId", "userId", "role"],
    )
}

async fn team_member_set(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let team_id = uuid_arg(args, "teamId")?;
    let (added, notices) = teams::add_team_member(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        team_id,
        uuid_arg(args, "userId")?,
        string_arg(args, "role").unwrap_or(""),
        expected_role(args)?,
    )
    .await?;
    announce(ctx, notices);
    Ok(Done::about(
        json!({"added": added, "teamId": team_id}),
        "team",
        team_id,
    ))
}
fn schema_team_member() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "teamId": team_id_prop(),
               "userId": uuid_property("The Team member.")}),
        &["workspaceId", "teamId", "userId"],
    )
}

async fn team_member_remove(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let team_id = uuid_arg(args, "teamId")?;
    let (removed, notices) = teams::remove_team_member_reporting(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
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
fn schema_department_create() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(), "name": {"type": "string", "minLength": 1},
               "parentId": {"type": ["string", "null"], "format": "uuid", "description": "Parent department; null for the top level."},
               "idempotencyKey": idempotency_key_property()}),
        &["workspaceId", "name"],
    )
}

async fn department_create(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let parent = nullable(args, "parentId", crate::tools::parse_uuid)?.flatten();
    let department = organization::create_department_keyed(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        string_arg(args, "name").unwrap_or(""),
        parent,
        crate::tools::optional_idempotency(args)?.as_deref(),
    )
    .await?;
    Ok(Done::about_own(to_value(&department)?, "department"))
}
fn schema_department_update() -> Value {
    object_schema(
        json!({"workspaceId": workspace_id_property(),
               "departmentId": uuid_property("Department id from department_list."),
               "name": {"type": "string", "minLength": 1},
               "parentId": {"type": ["string", "null"], "format": "uuid"},
               "expected": expected_property(json!({"name": {"type": "string"}, "parentId": {"type": ["string", "null"], "format": "uuid"}}))}),
        &["workspaceId", "departmentId", "name"],
    )
}

async fn department_update(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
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
        uuid_arg(args, "workspaceId")?,
        department_id,
        string_arg(args, "name").unwrap_or(""),
        parent,
        expected(args)?.as_ref(),
    )
    .await?;
    Ok(Done::about_own(to_value(&department)?, "department"))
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

async fn department_place_team(
    ctx: &McpContext,
    user: Uuid,
    args: &Value,
) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let department = nullable(args, "departmentId", crate::tools::parse_uuid)?
        .ok_or_else(|| Failure::invalid("departmentId is required (null removes)"))?;
    let team = organization::place_team(
        pool,
        user,
        uuid_arg(args, "workspaceId")?,
        uuid_arg(args, "teamId")?,
        department,
    )
    .await?;
    Ok(Done::about_own(to_value(&team)?, "team"))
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

async fn invitation_create(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    // Q1/Q2: only MEMBER invitations; the role is not an argument, so an OWNER/ADMIN
    // invitation cannot be asked for. A role of null is no role, and MEMBER is what the tool makes anyway.
    match args.get("role") {
        None | Some(Value::Null) => {}
        Some(Value::String(role)) if role == "MEMBER" => {}
        Some(_) => return Err(web_only("Inviting with a role other than MEMBER")),
    }
    let invitation = invitations::create_invitation(
        pool,
        &ctx.services.limits,
        ctx.services.mailer.as_deref(),
        &ctx.services.invite_links,
        user,
        uuid_arg(args, "workspaceId")?,
        string_arg(args, "email").unwrap_or(""),
        "MEMBER",
        crate::tools::optional_uuid(args, "teamId")?,
        optional_key(args)?.as_deref(),
    )
    .await?;
    Ok(Done::about_own(invitation_value(&invitation), "invitation"))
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

async fn invitation_reissue(ctx: &McpContext, user: Uuid, args: &Value) -> Result<Done, Failure> {
    let pool = &ctx.pool;
    let (workspace, id) = (
        uuid_arg(args, "workspaceId")?,
        uuid_arg(args, "invitationId")?,
    );
    // An OWNER/ADMIN invitation is re-issued in the web app.
    let invited = invitations::invitation_role(pool, user, workspace, id).await?;
    if invited.is_some_and(|role| role != "MEMBER") {
        return Err(web_only("Re-issuing an OWNER or ADMIN invitation"));
    }
    let invitation = invitations::reissue_invitation(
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
        "Projects and channels that would be left without an admin or manager if the person left, and openAssignedTicketsVisible: the open Tickets assigned to them that you can read (they stay assigned; Tickets you cannot read are never counted; needs ticket:read, else left out). Read-only; removal itself is web-only.",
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
        "Change the Workspace name or time zone (owner/admin per Core). Send `expected` with the values you read, so that another person's change is not overwritten (version_conflict).",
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
        "Rename a Team or change its description. Send `expected` with the values you read, so that another person's change is not overwritten (version_conflict).",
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
        "Put an active member in a Team, or change their role. Core refuses adding yourself to a Team that would make you admin of a Project you do not administer (`team_self_promotion`) and removing the last manager. Send `expectedRole` with the role you read (null: not a member) so that another person's change is not undone (version_conflict).",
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
        "Rename or move a department. `name` is required: send the current one when you only move it. Send `expected` with the values you read, so that another person's change is not undone (version_conflict).",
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
        "Invite an e-mail address to join as MEMBER (optionally into a Team). The answer carries `inviteLink`, the link to give to the invited person: it starts with the Workspace's configured service address (PENFII_PUBLIC_URL), not with the address this client is connected through. It is shown only in this answer (invitation_list never shows it); if it is lost or may have leaked, re-issue the invitation (the old link stops working). The server also mails the link when e-mail is set up (`emailStatus` SENT / FAILED / NOT_CONFIGURED, or PENDING while the mail server has not answered: invitation_list shows the result); a failed mail leaves a valid invitation. An address that already has a valid open invitation is refused with `invitation_open` and the invitation's id, so a link already handed out is never replaced: use invitation_reissue for a new link. If `inviteLink` is absent, `linkProblem` says what the operator must set up (a reachable https PENFII_PUBLIC_URL). Pass idempotencyKey to retry safely: a retry returns the invitation again without a link (the link is not kept), so keep the first answer. The answer may stay in this client's conversation history and logs, which Penfii cannot control. Inviting as OWNER or ADMIN is web-only.",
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
) -> Result<Done, Failure> {
    run_org(ctx, principal, op, args).await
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
        "member.offboarding_impact" => member_offboarding_impact(ctx, principal, args).await,
        "team.projects" => {
            let items = teams::team_projects(pool, user, ws()?, uuid_arg(args, "teamId")?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "team.members" => {
            let items =
                teams::list_team_members(pool, user, ws()?, uuid_arg(args, "teamId")?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "department.list" => {
            let items = organization::list_departments(pool, user, ws()?).await?;
            Ok(done(json!({"items": to_value(&items)?})))
        }
        "invitation.list" => {
            let items = invitations::list_invitations(pool, user, ws()?).await?;
            Ok(done(page(items_of(&items)?, args)?))
        }
        "workspace.create" => workspace_create(ctx, principal, args).await,
        "workspace.update" => workspace_update(ctx, user, args).await,
        "team.create" => team_create(ctx, user, args).await,
        "team.update" => team_update(ctx, user, args).await,
        "team.archive" | "team.restore" => team_archive_or_restore(ctx, user, op, args).await,
        "team.member_set" => team_member_set(ctx, user, args).await,
        "team.member_remove" => team_member_remove(ctx, user, args).await,
        "department.create" => department_create(ctx, user, args).await,
        "department.update" => department_update(ctx, user, args).await,
        "department.delete" => {
            let id = uuid_arg(args, "departmentId")?;
            organization::delete_department(pool, user, ws()?, id).await?;
            Ok(Done::about(json!({"deleted": true}), "department", id))
        }
        "department.place_team" => department_place_team(ctx, user, args).await,
        "invitation.create" => invitation_create(ctx, user, args).await,
        "invitation.reissue" => invitation_reissue(ctx, user, args).await,
        "invitation.revoke" => {
            let id = uuid_arg(args, "invitationId")?;
            invitations::revoke_invitation(pool, user, ws()?, id).await?;
            Ok(Done::about(json!({"revoked": true}), "invitation", id))
        }
        other => Err(super::no_handler(other)),
    }
}
