//! Rule management: create, edit the draft, validate, activate (approve), disable, re-approve, delete.
//!
//! Who may do what (PFI-070):
//! - Managing a rule (reading it, editing the draft, activating, disabling) needs the authority over its
//!   scope: a project admin for a `PROJECT` rule, a workspace owner/admin for a `WORKSPACE` rule (and for any
//!   project rule).
//! - Approving (activating, re-approving) needs the authority over *every* Project and channel in the
//!   approved scope. A project admin may approve only their own Project and its channels; anything else
//!   (another Project, a channel outside the Project, a disclosure of ticket text to such a channel) needs a
//!   workspace owner/admin.
//! - The approval is checked again whenever it matters (`approval_problems`): the approver must still be an
//!   active member holding that authority. Losing it suspends the rule until someone with the authority
//!   approves it again.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use penfii_contracts::{
    AutomationApprovalInfo, AutomationProblem, AutomationRecentProblems, AutomationRuleDetail,
    AutomationRuleSummary, AutomationSuspendedTarget, AutomationValidation, AutomationVersionInfo,
    CreateAutomationRuleRequest, UpdateAutomationRuleRequest,
};
use serde_json::{Map, Value, json};
use sqlx::{PgConnection, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

use super::definition::{self, Definition, Problem, Scope};
use super::history;
use crate::access;
use crate::error::CoreError;
use crate::project_role;
use crate::work;

const MAX_DEFINITION_BYTES: usize = 256 * 1024;

pub fn to_api_problems(problems: &[Problem]) -> Vec<AutomationProblem> {
    problems
        .iter()
        .map(|p| AutomationProblem {
            pointer: p.pointer.clone(),
            code: p.code.clone(),
            message: p.message.clone(),
            text_code: Some(p.text_code.clone()),
            text_values: Some(p.values.iter().cloned().collect()),
        })
        .collect()
}

fn invalid(problems: &[Problem]) -> CoreError {
    let mut extra = Map::new();
    extra.insert("problems".into(), json!(problems));
    CoreError::conflict_extra(
        "automation_invalid",
        "the rule has problems; fix them and try again",
        extra,
    )
}

// ---------------------------------------------------------------- the logical actor

/// The workspace's "Penfii Automation" actor, created on first use. It is a user row of kind `AUTOMATION`
/// that cannot be a member and cannot sign in; it only authors what rules write.
pub(crate) async fn ensure_actor(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Uuid, CoreError> {
    crate::locks::automation_actor(&mut *conn, workspace_id).await?;
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM penfii.automation_actors WHERE workspace_id=$1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?
    {
        return Ok(id);
    }
    let id = Uuid::new_v4();
    let email = format!("automation.{id}@actors.invalid");
    sqlx::query(
        "INSERT INTO penfii.users (id, email, email_key, display_name, kind)
         VALUES ($1, $2, $2, 'Penfii Automation', 'AUTOMATION')",
    )
    .bind(id)
    .bind(&email)
    .execute(&mut *conn)
    .await?;
    sqlx::query("INSERT INTO penfii.automation_actors (workspace_id, user_id) VALUES ($1, $2)")
        .bind(workspace_id)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    Ok(id)
}

// ---------------------------------------------------------------- loading

pub(crate) struct RuleRow {
    pub(crate) id: Uuid,
    pub(crate) workspace_id: Uuid,
    pub(crate) scope_kind: String,
    pub(crate) project_id: Option<Uuid>,
    name: String,
    description: Option<String>,
    owner_user_id: Uuid,
    pub(crate) state: String,
    suspended_reason: Option<String>,
    suspended_target_id: Option<Uuid>,
    pub(crate) active_version_id: Option<Uuid>,
    approval_id: Option<Uuid>,
    draft_revision: i32,
    updated_at: DateTime<Utc>,
}

impl RuleRow {
    fn from_row(row: &PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            scope_kind: row.try_get("scope_kind")?,
            project_id: row.try_get("project_id")?,
            name: row.try_get("name")?,
            description: row.try_get("description")?,
            owner_user_id: row.try_get("owner_user_id")?,
            state: row.try_get("state")?,
            suspended_reason: row.try_get("suspended_reason")?,
            suspended_target_id: row.try_get("suspended_target_id")?,
            active_version_id: row.try_get("active_version_id")?,
            approval_id: row.try_get("approval_id")?,
            draft_revision: row.try_get("draft_revision")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

const RULE_COLUMNS: &str = "id,workspace_id,scope_kind,project_id,name,description,owner_user_id,state,suspended_reason,suspended_target_id,active_version_id,approval_id,draft_revision,updated_at";

pub(crate) async fn load_rule(
    conn: &mut PgConnection,
    id: Uuid,
    lock: bool,
) -> Result<RuleRow, CoreError> {
    let sql = format!(
        "SELECT {RULE_COLUMNS} FROM penfii.automation_rules WHERE id=$1 AND state <> 'DELETED'{}",
        if lock { " FOR UPDATE" } else { "" }
    );
    let row = sqlx::query(&sql)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
    Ok(RuleRow::from_row(&row)?)
}

async fn draft_of(
    conn: &mut PgConnection,
    rule_id: Uuid,
) -> Result<(Uuid, Value, Option<DateTime<Utc>>), CoreError> {
    let row = sqlx::query(
        "SELECT id, definition, validated_at FROM penfii.automation_rule_versions WHERE rule_id=$1 AND kind='DRAFT'",
    )
    .bind(rule_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok((
        row.try_get("id")?,
        row.try_get("definition")?,
        row.try_get("validated_at")?,
    ))
}

pub(crate) fn definition_hash(value: &Value) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(
        serde_json::to_vec(value).unwrap_or_default(),
    ))
}

// ---------------------------------------------------------------- authority

/// Whether `actor` is an active workspace owner/admin; non-members get "not found".
pub(crate) async fn workspace_manager(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
) -> Result<bool, CoreError> {
    let role = access::require_member(conn, workspace_id, actor).await?;
    Ok(matches!(role.as_str(), "OWNER" | "ADMIN"))
}

/// The authority to manage a rule of this kind: a workspace owner/admin, or the admin of the rule's Project.
pub(crate) async fn require_manage(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    scope_kind: &str,
    project_id: Option<Uuid>,
) -> Result<(), CoreError> {
    if workspace_manager(conn, workspace_id, actor).await? {
        return Ok(());
    }
    match (scope_kind, project_id) {
        ("PROJECT", Some(project)) => {
            // Hidden project ⇒ not found; a visible project without admin rights ⇒ forbidden.
            let (ws, role) = project_role::project_role(conn, project, actor).await?;
            if ws != workspace_id || role.is_none() {
                return Err(CoreError::NotFound);
            }
            project_role::require_project_admin(conn, project, actor).await
        }
        _ => Err(CoreError::forbidden("workspace owner or admin required")),
    }
}

/// Whether `actor` may manage rules of this project (workspace owner/admin or the project's admin), without
/// raising "not found"/"forbidden".
pub(crate) async fn can_manage_project_rules(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<bool, CoreError> {
    match require_manage(conn, actor, workspace_id, "PROJECT", Some(project_id)).await {
        Ok(()) => Ok(true),
        Err(CoreError::Forbidden(_) | CoreError::NotFound) => Ok(false),
        Err(other) => Err(other),
    }
}

/// What is wrong with approving `scope` as `approver` for a rule of this kind (empty = approvable).
pub(crate) async fn scope_problems(
    conn: &mut PgConnection,
    approver: Uuid,
    workspace_id: Uuid,
    rule_project: Option<Uuid>,
    scope: &Scope,
) -> Result<Vec<Problem>, CoreError> {
    let mut out = Vec::new();
    let disabled: Option<bool> =
        sqlx::query_scalar("SELECT disabled_at IS NOT NULL FROM penfii.users WHERE id = $1")
            .bind(approver)
            .fetch_optional(&mut *conn)
            .await?;
    let Some(role) = access::workspace_role(conn, workspace_id, approver)
        .await?
        .filter(|_| disabled == Some(false))
    else {
        out.push(Problem::said(
            "/scope",
            "approver_inactive",
            "approver_inactive",
            &[],
        ));
        return Ok(out);
    };
    let ws_manager = matches!(role.as_str(), "OWNER" | "ADMIN");
    if scope.project_ids.is_empty() {
        out.push(Problem::said(
            "/scope/projectIds",
            "missing_input",
            "no_project",
            &[],
        ));
    }
    let projects: HashSet<Uuid> = scope.project_ids.iter().copied().collect();
    for (i, project) in scope.project_ids.iter().enumerate() {
        let pointer = format!("/scope/projectIds/{i}");
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.projects WHERE id=$1 AND workspace_id=$2)",
        )
        .bind(project)
        .bind(workspace_id)
        .fetch_one(&mut *conn)
        .await?;
        if !exists {
            out.push(Problem::said(
                pointer,
                "invalid_reference",
                "unknown_project",
                &[],
            ));
            continue;
        }
        if !ws_manager {
            if rule_project != Some(*project) {
                out.push(Problem::said(
                    pointer,
                    "out_of_authority",
                    "admin_other_projects",
                    &[],
                ));
                continue;
            }
            let (_, role) = project_role::project_role(conn, *project, approver).await?;
            if !role.as_deref().is_some_and(project_role::can_manage) {
                out.push(Problem::said(
                    pointer,
                    "out_of_authority",
                    "project_admin",
                    &[],
                ));
            }
        }
    }
    let channels: HashSet<Uuid> = scope.channel_ids.iter().copied().collect();
    let readable = crate::visibility::channels(conn, approver, &scope.channel_ids).await?;
    for (i, channel) in scope.channel_ids.iter().enumerate() {
        let pointer = format!("/scope/channelIds/{i}");
        let row = sqlx::query(
            "SELECT ch.project_id, ch.archived_at FROM penfii.channels ch JOIN penfii.conversations c ON c.id=ch.id
             WHERE ch.id=$1 AND c.workspace_id=$2",
        )
        .bind(channel)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some(row) = row else {
            out.push(Problem::said(
                pointer,
                "invalid_reference",
                "unknown_channel",
                &[],
            ));
            continue;
        };
        if !readable.contains(channel) {
            // Not found, as for anyone else who cannot see the channel.
            out.push(Problem::said(
                pointer,
                "invalid_reference",
                "unknown_channel",
                &[],
            ));
            continue;
        }
        let archived: Option<DateTime<Utc>> = row.try_get("archived_at")?;
        if archived.is_some() {
            out.push(Problem::said(
                pointer.clone(),
                "invalid_reference",
                "channel_archived",
                &[],
            ));
        }
        let channel_project: Option<Uuid> = row.try_get("project_id")?;
        let inside = channel_project.is_some_and(|p| projects.contains(&p));
        if !ws_manager && !inside {
            out.push(Problem::said(
                pointer,
                "out_of_authority",
                "admin_outside_channels",
                &[],
            ));
        }
    }
    for (i, channel) in scope.disclosure_channel_ids.iter().enumerate() {
        let pointer = format!("/scope/disclosureChannelIds/{i}");
        if !channels.contains(channel) {
            out.push(Problem::said(
                pointer,
                "invalid_value",
                "disclosure_not_approved",
                &[],
            ));
            continue;
        }
        let channel_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM penfii.channels WHERE id=$1")
                .bind(channel)
                .fetch_optional(&mut *conn)
                .await?
                .flatten();
        let inside = channel_project.is_some_and(|p| projects.contains(&p));
        if !ws_manager && !inside {
            out.push(Problem::said(
                pointer,
                "out_of_authority",
                "admin_disclosure",
                &[],
            ));
        }
    }
    Ok(out)
}

/// The scope a draft asks for. A project rule's scope is always its own Project (plus approved channels).
fn effective_scope(rule: &RuleRow, value: &Value) -> Scope {
    let mut scope = value
        .get("scope")
        .and_then(|s| serde_json::from_value::<Scope>(s.clone()).ok())
        .unwrap_or_default();
    if let (Some(project), "PROJECT") = (rule.project_id, rule.scope_kind.as_str()) {
        scope.project_ids = vec![project];
    }
    scope.normalized()
}

/// Static problems, plus the ones the database decides: the time zone and the scope.
async fn full_problems(
    conn: &mut PgConnection,
    rule: &RuleRow,
    value: &Value,
    approver: Uuid,
) -> Result<(Vec<Problem>, Scope), CoreError> {
    let scope = effective_scope(rule, value);
    let mut problems = match definition::parse(value) {
        Ok(_) => Vec::new(),
        Err(problems) => problems,
    };
    if let Some(zone) = value.pointer("/settings/timeZone").and_then(Value::as_str) {
        let known: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=$1)")
                .bind(zone)
                .fetch_one(&mut *conn)
                .await?;
        if !known {
            problems.push(Problem::said(
                "/settings/timeZone",
                "invalid_value",
                "unknown_time_zone",
                &[],
            ));
        }
    }
    problems
        .extend(scope_problems(conn, approver, rule.workspace_id, rule.project_id, &scope).await?);
    problems.extend(assignee_problems(conn, rule.workspace_id, &scope, value).await?);
    Ok((problems, scope))
}

/// PR-19: a fixed person a step assigns must be able to take the tickets of the scope's Projects. Otherwise every run
/// would fail at that step while the rule looked valid. A `{{variable}}` is decided per run and not checked here.
async fn assignee_problems(
    conn: &mut PgConnection,
    workspace: Uuid,
    scope: &Scope,
    value: &Value,
) -> Result<Vec<Problem>, CoreError> {
    let mut out = Vec::new();
    let branches = value.get("branches").and_then(Value::as_array);
    for (b, branch) in branches.into_iter().flatten().enumerate() {
        let actions = branch.get("actions").and_then(Value::as_array);
        for (a, action) in actions.into_iter().flatten().enumerate() {
            let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
            if kind != "assign" && kind != "create_ticket" {
                continue;
            }
            let params = action.get("params");
            let Some(who) = params
                .and_then(|p| p.get("assigneeId"))
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
            else {
                continue;
            };
            let named = params
                .and_then(|p| p.get("projectId"))
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok());
            let projects: Vec<Uuid> = match (kind, named) {
                ("create_ticket", Some(project)) => vec![project],
                _ => scope.project_ids.clone(),
            };
            let mut found = None;
            if projects.is_empty() {
                found =
                    work::assignee_problem(conn, workspace, Uuid::nil(), None, who, false).await?;
            }
            for project in projects {
                if found.is_some() {
                    break;
                }
                found = work::assignee_problem(conn, workspace, project, None, who, true).await?;
            }
            if let Some(problem) = found {
                out.push(Problem::said(
                    format!("/branches/{b}/actions/{a}/params/assigneeId"),
                    problem.code(),
                    match problem {
                        work::AssigneeProblem::NotMember => "assignee_not_member",
                        _ => "assignee_outside_project",
                    },
                    &[],
                ));
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------- output

async fn summary(
    conn: &mut PgConnection,
    viewer: Uuid,
    rule: &RuleRow,
    draft: &Value,
    recent_problems: AutomationRecentProblems,
) -> Result<AutomationRuleSummary, CoreError> {
    let owner_name: String =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
            .bind(rule.owner_user_id)
            .fetch_one(&mut *conn)
            .await?;
    let active =
        match rule.active_version_id {
            Some(id) => sqlx::query(
                "SELECT version_no, definition FROM penfii.automation_rule_versions WHERE id=$1",
            )
            .bind(id)
            .fetch_optional(&mut *conn)
            .await?,
            None => None,
        };
    let (active_no, active_def): (Option<i32>, Option<Value>) = match &active {
        Some(row) => (row.try_get("version_no")?, row.try_get("definition")?),
        None => (None, None),
    };
    let trigger_source = active_def.as_ref().unwrap_or(draft);
    let trigger_kind = trigger_source
        .pointer("/trigger/kind")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let has_unpublished_changes = match &active_def {
        Some(def) => definition_hash(def) != definition_hash(draft),
        None => true,
    };
    // The channel a stopped rule names is told by name only to a person who may read it (an archived channel is still
    // readable; one in the trash is not).
    let suspended_target = match rule.suspended_target_id {
        Some(id) => {
            let readable = crate::visibility::channels(conn, viewer, &[id]).await?;
            let name: Option<String> = if readable.contains(&id) {
                sqlx::query_scalar("SELECT name FROM penfii.channels WHERE id=$1")
                    .bind(id)
                    .fetch_optional(&mut *conn)
                    .await?
            } else {
                None
            };
            Some(AutomationSuspendedTarget {
                kind: "CHANNEL".into(),
                id,
                name,
            })
        }
        None => None,
    };
    Ok(AutomationRuleSummary {
        id: rule.id,
        workspace_id: rule.workspace_id,
        scope_kind: rule.scope_kind.clone(),
        project_id: rule.project_id,
        name: rule.name.clone(),
        description: rule.description.clone(),
        owner_user_id: rule.owner_user_id,
        owner_name,
        state: rule.state.clone(),
        suspended_reason: rule.suspended_reason.clone(),
        suspended_target,
        active_version_no: active_no,
        trigger_kind,
        draft_revision: rule.draft_revision,
        has_unpublished_changes,
        recent_problems,
        updated_at: rule.updated_at,
    })
}

async fn approval_info(
    conn: &mut PgConnection,
    approval_id: Uuid,
) -> Result<AutomationApprovalInfo, CoreError> {
    let row = sqlx::query(
        "SELECT a.id, a.approver_user_id, u.display_name, a.kind, a.approved_scope, a.scope_hash, a.approved_at
         FROM penfii.automation_approvals a JOIN penfii.users u ON u.id=a.approver_user_id WHERE a.id=$1",
    )
    .bind(approval_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(AutomationApprovalInfo {
        id: row.try_get("id")?,
        approver_user_id: row.try_get("approver_user_id")?,
        approver_name: row.try_get("display_name")?,
        kind: row.try_get("kind")?,
        approved_scope: row.try_get("approved_scope")?,
        scope_hash: row.try_get("scope_hash")?,
        approved_at: row.try_get("approved_at")?,
    })
}

async fn detail(
    conn: &mut PgConnection,
    viewer: Uuid,
    rule: &RuleRow,
) -> Result<AutomationRuleDetail, CoreError> {
    let (_, draft, _) = draft_of(conn, rule.id).await?;
    let recent = history::recent_problems(&mut *conn, &[rule.id])
        .await?
        .remove(&rule.id)
        .unwrap_or_else(history::no_problems);
    let summary = summary(conn, viewer, rule, &draft, recent).await?;
    let active_version = match rule.active_version_id {
        Some(id) => {
            let row = sqlx::query("SELECT id, version_no, definition, activated_at, created_by FROM penfii.automation_rule_versions WHERE id=$1")
                .bind(id)
                .fetch_one(&mut *conn)
                .await?;
            Some(AutomationVersionInfo {
                id: row.try_get("id")?,
                version_no: row.try_get("version_no")?,
                definition: row.try_get("definition")?,
                activated_at: row.try_get("activated_at")?,
                created_by: row.try_get("created_by")?,
            })
        }
        None => None,
    };
    let (approval, approval_valid) = match rule.approval_id {
        Some(id) => {
            let info = approval_info(conn, id).await?;
            let valid = if rule.state == "ACTIVE" || rule.state == "SUSPENDED" {
                Some(approval_problems(conn, rule.id).await?.is_empty())
            } else {
                None
            };
            (Some(info), valid)
        }
        None => (None, None),
    };
    Ok(AutomationRuleDetail {
        summary,
        draft,
        active_version,
        approval,
        approval_valid,
    })
}

/// Whether the rule's current approval still holds: the approver is an active member with the authority over
/// the approved scope. Used at activation, by the runner before a run and before each step, and by the sweep
/// that runs when roles change. An empty list means valid; no approval at all is a problem.
pub(crate) async fn approval_problems(
    conn: &mut PgConnection,
    rule_id: Uuid,
) -> Result<Vec<Problem>, CoreError> {
    let Some((approver, workspace_id, project_id, scope)) = approved(conn, rule_id).await? else {
        return Ok(vec![Problem::said(
            "/scope",
            "not_approved",
            "not_approved",
            &[],
        )]);
    };
    scope_problems(conn, approver, workspace_id, project_id, &scope).await
}

/// The approver, workspace, project and approved scope of a rule's current approval; `None` without one.
async fn approved(
    conn: &mut PgConnection,
    rule_id: Uuid,
) -> Result<Option<(Uuid, Uuid, Option<Uuid>, Scope)>, CoreError> {
    let row = sqlx::query(
        "SELECT r.workspace_id, r.project_id, a.approver_user_id, a.approved_scope
         FROM penfii.automation_rules r JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.id=$1",
    )
    .bind(rule_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let scope: Scope = serde_json::from_value(row.try_get::<Value, _>("approved_scope")?)
        .map_err(|e| CoreError::Internal(format!("approved scope: {e}")))?;
    Ok(Some((
        row.try_get("approver_user_id")?,
        row.try_get("workspace_id")?,
        row.try_get("project_id")?,
        scope,
    )))
}

/// What the approval of a rule comes to when the engine looks at it (PFI-178).
pub(crate) enum ApprovalCheck {
    /// The approval holds.
    Valid,
    /// The approver lost the authority, or the approved scope no longer matches what exists.
    ApprovalLost,
    /// The approver still has the authority, but a channel the rule writes to is archived or in the trash. Nothing about
    /// the approval changed: the rule stops with its own reason and names that channel.
    TargetClosed { channel_id: Uuid },
}

/// Like `approval_problems`, but tells a lost approval from a closed target. A lost approval wins: when the approver is
/// out of authority the rule needs a new approver whatever the channel is doing.
pub(crate) async fn approval_check(
    conn: &mut PgConnection,
    rule_id: Uuid,
) -> Result<ApprovalCheck, CoreError> {
    let Some((approver, workspace_id, project_id, mut scope)) = approved(conn, rule_id).await?
    else {
        return Ok(ApprovalCheck::ApprovalLost);
    };
    let closed: Vec<Uuid> = sqlx::query_scalar(
        "SELECT ch.id FROM penfii.channels ch JOIN penfii.conversations c ON c.id=ch.id
         WHERE ch.id = ANY($1) AND c.workspace_id=$2 AND (ch.archived_at IS NOT NULL OR ch.trashed_at IS NOT NULL)
         ORDER BY ch.id",
    )
    .bind(&scope.channel_ids)
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    scope.channel_ids.retain(|id| !closed.contains(id));
    scope
        .disclosure_channel_ids
        .retain(|id| !closed.contains(id));
    if !scope_problems(conn, approver, workspace_id, project_id, &scope)
        .await?
        .is_empty()
    {
        return Ok(ApprovalCheck::ApprovalLost);
    }
    Ok(match closed.first() {
        Some(channel_id) => ApprovalCheck::TargetClosed {
            channel_id: *channel_id,
        },
        None => ApprovalCheck::Valid,
    })
}

// ---------------------------------------------------------------- commands

fn clean_name(name: &str) -> Result<String, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(CoreError::validation("name must be 1..120 characters"));
    }
    Ok(name.to_string())
}

fn clean_description(description: Option<&str>) -> Result<Option<String>, CoreError> {
    let Some(text) = description.map(str::trim).filter(|t| !t.is_empty()) else {
        return Ok(None);
    };
    if text.chars().count() > 2000 {
        return Err(CoreError::validation(
            "description must be at most 2000 characters",
        ));
    }
    Ok(Some(text.to_string()))
}

fn check_draft_value(value: &Value) -> Result<(), CoreError> {
    if !value.is_object() {
        return Err(CoreError::validation("definition must be a JSON object"));
    }
    if serde_json::to_vec(value).map_or(usize::MAX, |b| b.len()) > MAX_DEFINITION_BYTES {
        return Err(CoreError::validation("definition is too large"));
    }
    Ok(())
}

/// Forces a project rule's scope to its own Project so the stored draft shows what will be approved.
fn with_forced_scope(rule_scope_kind: &str, project: Option<Uuid>, mut value: Value) -> Value {
    if let (Value::Object(map), "PROJECT", Some(project)) = (&mut value, rule_scope_kind, project) {
        let scope = map.entry("scope").or_insert_with(|| json!({}));
        if let Value::Object(scope) = scope {
            scope.insert("projectIds".into(), json!([project]));
        }
    }
    value
}

fn empty_definition() -> Value {
    json!({
        "schema": definition::SCHEMA,
        "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
        "branches": [],
        "scope": {"projectIds": [], "channelIds": []}
    })
}

pub async fn create_rule(
    pool: &PgPool,
    actor: Uuid,
    request: CreateAutomationRuleRequest,
) -> Result<AutomationRuleDetail, CoreError> {
    create_rule_keyed(pool, actor, request, None).await
}

/// [`create_rule`] with an optional idempotency key: a retry of the same request returns the rule that was made
/// instead of making another, and the same key with another request is `idempotency_conflict`. The rule and its
/// receipt are written in one transaction.
pub async fn create_rule_keyed(
    pool: &PgPool,
    actor: Uuid,
    request: CreateAutomationRuleRequest,
    idempotency_key: Option<&str>,
) -> Result<AutomationRuleDetail, CoreError> {
    let Some(key) = idempotency_key else {
        let mut tx = pool.begin().await?;
        let out = create_rule_in(&mut tx, actor, request).await?;
        tx.commit().await?;
        return Ok(out);
    };
    // Shape, then authority, then the receipt: a replay is only for someone who may still make the rule.
    check_create_shape(&request)?;
    let mut tx = pool.begin().await?;
    require_manage(
        &mut tx,
        actor,
        request.workspace_id,
        &request.scope_kind,
        request.project_id,
    )
    .await?;
    let body =
        serde_json::to_value(&request).map_err(|error| CoreError::Internal(error.to_string()))?;
    if let Some(done) = crate::platform::replay::<AutomationRuleDetail>(
        &mut tx,
        request.workspace_id,
        actor,
        key,
        "automation.rule_create",
        &body,
    )
    .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    let workspace = request.workspace_id;
    let out = create_rule_in(&mut tx, actor, request).await?;
    crate::platform::finish(&mut tx, workspace, actor, key, 201, &out).await?;
    tx.commit().await?;
    Ok(out)
}

/// What can be refused about a new rule before anyone's authority is looked at.
fn check_create_shape(request: &CreateAutomationRuleRequest) -> Result<(), CoreError> {
    clean_name(&request.name)?;
    clean_description(request.description.as_deref())?;
    let scope_kind = request.scope_kind.as_str();
    if !matches!(scope_kind, "PROJECT" | "WORKSPACE") {
        return Err(CoreError::validation(
            "scopeKind must be PROJECT or WORKSPACE",
        ));
    }
    if (scope_kind == "PROJECT") != request.project_id.is_some() {
        return Err(CoreError::validation(
            "a PROJECT rule names its project; a WORKSPACE rule does not",
        ));
    }
    if let Some(definition) = &request.definition {
        check_draft_value(definition)?;
    }
    Ok(())
}

async fn create_rule_in(
    tx: &mut PgConnection,
    actor: Uuid,
    request: CreateAutomationRuleRequest,
) -> Result<AutomationRuleDetail, CoreError> {
    let name = clean_name(&request.name)?;
    let description = clean_description(request.description.as_deref())?;
    let scope_kind = request.scope_kind.as_str();
    if !matches!(scope_kind, "PROJECT" | "WORKSPACE") {
        return Err(CoreError::validation(
            "scopeKind must be PROJECT or WORKSPACE",
        ));
    }
    if (scope_kind == "PROJECT") != request.project_id.is_some() {
        return Err(CoreError::validation(
            "a PROJECT rule names its project; a WORKSPACE rule does not",
        ));
    }
    let definition = request.definition.unwrap_or_else(empty_definition);
    check_draft_value(&definition)?;
    require_manage(
        &mut *tx,
        actor,
        request.workspace_id,
        scope_kind,
        request.project_id,
    )
    .await?;
    if let Some(project) = request.project_id {
        let (ws, _) = project_role::project_role(&mut *tx, project, actor).await?;
        if ws != request.workspace_id {
            return Err(CoreError::NotFound);
        }
    }
    let owner = request.owner_user_id.unwrap_or(actor);
    require_owner(
        &mut *tx,
        request.workspace_id,
        scope_kind,
        request.project_id,
        owner,
    )
    .await?;
    let definition = with_forced_scope(scope_kind, request.project_id, definition);
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.automation_rules(id,workspace_id,scope_kind,project_id,name,description,owner_user_id,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    )
    .bind(id)
    .bind(request.workspace_id)
    .bind(scope_kind)
    .bind(request.project_id)
    .bind(&name)
    .bind(&description)
    .bind(owner)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO penfii.automation_rule_versions(id,rule_id,kind,definition,definition_hash,created_by)
         VALUES($1,$2,'DRAFT',$3,$4,$5)",
    )
    .bind(Uuid::new_v4())
    .bind(id)
    .bind(&definition)
    .bind(definition_hash(&definition))
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    crate::audit::audit(
        &mut *tx,
        request.workspace_id,
        Some(actor),
        "automation.rule_created",
        "AUTOMATION_RULE",
        id,
        json!({"name": name, "scopeKind": scope_kind}),
    )
    .await?;
    let rule = load_rule(&mut *tx, id, false).await?;
    let out = detail(&mut *tx, actor, &rule).await?;
    Ok(out)
}

/// The owner answers for the rule, so it is someone who may manage it: a workspace owner/admin, or for a project
/// rule the admin of that project (PFI-066 #9).
async fn require_owner(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    scope_kind: &str,
    project_id: Option<Uuid>,
    owner: Uuid,
) -> Result<(), CoreError> {
    let kind: Option<String> = sqlx::query_scalar(
        "SELECT u.kind FROM penfii.users u JOIN penfii.workspace_members m ON m.user_id=u.id
         WHERE u.id=$1 AND m.workspace_id=$2 AND m.state='ACTIVE' AND u.disabled_at IS NULL",
    )
    .bind(owner)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if kind.as_deref() != Some("HUMAN") {
        return Err(CoreError::validation(
            "the owner must be an active member of the workspace",
        ));
    }
    match require_manage(conn, owner, workspace_id, scope_kind, project_id).await {
        Ok(()) => Ok(()),
        Err(CoreError::Forbidden(_) | CoreError::NotFound) => Err(CoreError::validation(
            "the owner must be able to manage the rule: a workspace owner or admin, or the admin of its project",
        )),
        Err(other) => Err(other),
    }
}

/// People who may own a rule of this kind (a project rule when `project_id` is given, else a workspace rule), by
/// name or username. Only someone who may manage such a rule asks.
pub async fn owner_candidates(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    query: Option<&str>,
) -> Result<Vec<penfii_contracts::AutomationOwnerCandidate>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let scope_kind = if project_id.is_some() {
        "PROJECT"
    } else {
        "WORKSPACE"
    };
    require_manage(&mut tx, actor, workspace_id, scope_kind, project_id).await?;
    let query = query.map(str::trim).filter(|q| !q.is_empty());
    let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.username FROM penfii.users u
         JOIN penfii.workspace_members m ON m.user_id=u.id
         WHERE m.workspace_id=$1 AND m.state='ACTIVE' AND u.disabled_at IS NULL AND u.kind='HUMAN'
           AND ($2::text IS NULL
                OR u.display_name ILIKE '%' || replace(replace(replace($2,'\\','\\\\'),'%','\\%'),'_','\\_') || '%'
                OR coalesce(u.username,'') ILIKE '%' || replace(replace(replace($2,'\\','\\\\'),'%','\\%'),'_','\\_') || '%')
         ORDER BY (m.role IN ('OWNER','ADMIN')) DESC, lower(u.display_name), u.id
         LIMIT 200",
    )
    .bind(workspace_id)
    .bind(query)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    for (id, display_name, username) in rows {
        let may = match require_manage(&mut tx, id, workspace_id, scope_kind, project_id).await {
            Ok(()) => true,
            Err(CoreError::Forbidden(_) | CoreError::NotFound) => false,
            Err(other) => return Err(other),
        };
        if may {
            out.push(penfii_contracts::AutomationOwnerCandidate {
                id,
                display_name,
                username,
            });
            if out.len() == 20 {
                break;
            }
        }
    }
    tx.commit().await?;
    Ok(out)
}

/// Rules the actor may manage, newest change first. Workspace owners/admins see every rule; a project admin
/// sees the rules of the projects they administer.
pub async fn list_rules(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    state: Option<&str>,
    query: Option<&str>,
) -> Result<Vec<AutomationRuleSummary>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let manager = workspace_manager(&mut tx, workspace_id, actor).await?;
    let rows = sqlx::query(&format!(
        "SELECT {RULE_COLUMNS} FROM penfii.automation_rules
         WHERE workspace_id=$1 AND state <> 'DELETED'
           AND ($2::uuid IS NULL OR project_id=$2)
           AND ($3::text IS NULL OR state=$3)
           AND ($4::text IS NULL OR name ILIKE '%' || replace(replace(replace($4,'\\','\\\\'),'%','\\%'),'_','\\_') || '%')
         ORDER BY updated_at DESC, id LIMIT 500"
    ))
    .bind(workspace_id)
    .bind(project_id)
    .bind(state)
    .bind(query.map(str::trim).filter(|q| !q.is_empty()))
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    // The recent problems of every listed rule in one query, not one per rule (PFI-128).
    let ids: Vec<Uuid> = rows
        .iter()
        .map(|row| row.try_get("id"))
        .collect::<Result<_, _>>()?;
    let mut recent = history::recent_problems(&mut tx, &ids).await?;
    for row in &rows {
        let rule = RuleRow::from_row(row)?;
        if !manager {
            let Some(project) = rule.project_id else {
                continue;
            };
            let (_, role) = project_role::project_role(&mut tx, project, actor).await?;
            if !role.as_deref().is_some_and(project_role::can_manage) {
                continue;
            }
        }
        let (_, draft, _) = draft_of(&mut tx, rule.id).await?;
        let problems = recent.remove(&rule.id).unwrap_or_else(history::no_problems);
        out.push(summary(&mut tx, actor, &rule, &draft, problems).await?);
    }
    tx.commit().await?;
    Ok(out)
}

pub async fn get_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

pub async fn update_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    request: UpdateAutomationRuleRequest,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let name = match &request.name {
        Some(n) => clean_name(n)?,
        None => rule.name.clone(),
    };
    let description = match &request.description {
        Some(d) => clean_description(d.as_deref())?,
        None => rule.description.clone(),
    };
    let owner = request.owner_user_id.unwrap_or(rule.owner_user_id);
    if owner != rule.owner_user_id {
        require_owner(
            &mut tx,
            rule.workspace_id,
            &rule.scope_kind,
            rule.project_id,
            owner,
        )
        .await?;
    }
    let mut revision = rule.draft_revision;
    if let Some(definition) = &request.definition {
        check_draft_value(definition)?;
        let expected = request.expected_draft_revision.ok_or_else(|| {
            CoreError::validation("expectedDraftRevision is required with definition")
        })?;
        if expected != rule.draft_revision {
            let mut extra = Map::new();
            extra.insert("draftRevision".into(), json!(rule.draft_revision));
            return Err(CoreError::conflict_extra(
                "version_conflict",
                "the draft changed since you opened it; review it and try again",
                extra,
            ));
        }
        let definition = with_forced_scope(&rule.scope_kind, rule.project_id, definition.clone());
        sqlx::query(
            "UPDATE penfii.automation_rule_versions SET definition=$2, definition_hash=$3, validated_at=NULL
             WHERE rule_id=$1 AND kind='DRAFT'",
        )
        .bind(rule_id)
        .bind(&definition)
        .bind(definition_hash(&definition))
        .execute(&mut *tx)
        .await?;
        revision += 1;
    }
    sqlx::query(
        "UPDATE penfii.automation_rules SET name=$2, description=$3, owner_user_id=$4, draft_revision=$5, updated_at=now() WHERE id=$1",
    )
    .bind(rule_id)
    .bind(&name)
    .bind(&description)
    .bind(owner)
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    if request.definition.is_some() || owner != rule.owner_user_id {
        crate::audit::audit(&mut tx, rule.workspace_id, Some(actor), "automation.rule_updated", "AUTOMATION_RULE", rule_id, json!({"definition": request.definition.is_some(), "ownerChanged": owner != rule.owner_user_id})).await?;
    }
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

/// Validates the draft as the caller would approve it. Read-only apart from remembering that the draft passed.
pub async fn validate_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<AutomationValidation, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let (draft_id, draft, _) = draft_of(&mut tx, rule_id).await?;
    let (problems, scope) = full_problems(&mut tx, &rule, &draft, actor).await?;
    if problems.is_empty() {
        sqlx::query("UPDATE penfii.automation_rule_versions SET validated_at=now() WHERE id=$1")
            .bind(draft_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(AutomationValidation {
        valid: problems.is_empty(),
        problems: to_api_problems(&problems),
        scope_hash: scope.hash(),
        scope: serde_json::to_value(&scope).unwrap_or(Value::Null),
    })
}

/// Publishes the draft as a new immutable version and approves it, as the caller, for the draft's scope.
/// `confirm_scope_hash` must be the hash `validate_rule` returned: the approver has seen what they approve.
pub async fn activate_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    confirm_scope_hash: &str,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let (_, draft, _) = draft_of(&mut tx, rule_id).await?;
    let (problems, scope) = full_problems(&mut tx, &rule, &draft, actor).await?;
    if !problems.is_empty() {
        return Err(invalid(&problems));
    }
    if scope.hash() != confirm_scope_hash {
        let mut extra = Map::new();
        extra.insert("scopeHash".into(), json!(scope.hash()));
        return Err(CoreError::conflict_extra(
            "scope_changed",
            "the approved scope changed since you reviewed it",
            extra,
        ));
    }
    let parsed: Definition = definition::parse(&draft).map_err(|p| invalid(&p))?;
    let trigger_kind = definition::trigger_name(&parsed.trigger);
    let event_kind = definition::event_kind(&parsed).map(str::to_owned);
    let published = with_forced_scope(&rule.scope_kind, rule.project_id, draft.clone());
    let version_no: i32 = sqlx::query_scalar(
        "SELECT coalesce(max(version_no), 0) + 1 FROM penfii.automation_rule_versions WHERE rule_id=$1 AND kind='PUBLISHED'",
    )
    .bind(rule_id)
    .fetch_one(&mut *tx)
    .await?;
    let version_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.automation_rule_versions(id,rule_id,kind,version_no,definition,definition_hash,validated_at,created_by,activated_at)
         VALUES($1,$2,'PUBLISHED',$3,$4,$5,now(),$6,now())",
    )
    .bind(version_id)
    .bind(rule_id)
    .bind(version_no)
    .bind(&published)
    .bind(definition_hash(&published))
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    let approval_id =
        insert_approval(&mut tx, rule_id, version_id, actor, "ACTIVATION", &scope).await?;
    ensure_actor(&mut tx, rule.workspace_id).await?;
    sqlx::query(
        "UPDATE penfii.automation_rules
         SET state='ACTIVE', suspended_reason=NULL, suspended_target_kind=NULL, suspended_target_id=NULL, active_version_id=$2, approval_id=$3, trigger_kind=$4, event_kind=$5,
             consecutive_failures=0, updated_at=now()
         WHERE id=$1",
    )
    .bind(rule_id)
    .bind(version_id)
    .bind(approval_id)
    .bind(trigger_kind)
    .bind(event_kind)
    .execute(&mut *tx)
    .await?;
    crate::audit::audit(
        &mut tx,
        rule.workspace_id,
        Some(actor),
        "automation.rule_activated",
        "AUTOMATION_RULE",
        rule_id,
        json!({"version": version_no, "approvalId": approval_id, "scope": scope}),
    )
    .await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

async fn insert_approval(
    conn: &mut PgConnection,
    rule_id: Uuid,
    version_id: Uuid,
    approver: Uuid,
    kind: &str,
    scope: &Scope,
) -> Result<Uuid, CoreError> {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.automation_approvals(id,rule_id,version_id,approver_user_id,kind,approved_scope,scope_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7)",
    )
    .bind(id)
    .bind(rule_id)
    .bind(version_id)
    .bind(approver)
    .bind(kind)
    .bind(serde_json::to_value(scope).unwrap_or(Value::Null))
    .bind(scope.hash())
    .execute(&mut *conn)
    .await?;
    Ok(id)
}

/// Turns a rule off. Nothing already done is undone; runs that have not started are cancelled by the runner.
pub async fn deactivate_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    if !matches!(rule.state.as_str(), "ACTIVE" | "SUSPENDED") {
        return Err(CoreError::conflict("not_active", "the rule is not active"));
    }
    sqlx::query(
        "UPDATE penfii.automation_rules SET state='DISABLED', suspended_reason=NULL, suspended_target_kind=NULL, suspended_target_id=NULL, trigger_kind=NULL, event_kind=NULL, updated_at=now() WHERE id=$1",
    )
    .bind(rule_id)
    .execute(&mut *tx)
    .await?;
    cancel_queued(&mut tx, rule_id, "rule_disabled").await?;
    crate::audit::audit(
        &mut tx,
        rule.workspace_id,
        Some(actor),
        "automation.rule_disabled",
        "AUTOMATION_RULE",
        rule_id,
        json!({}),
    )
    .await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

/// Turns a disabled rule's active version back on, approved by the caller for the version's scope.
pub async fn enable_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    confirm_scope_hash: &str,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    if rule.state != "DISABLED" || rule.active_version_id.is_none() {
        return Err(CoreError::conflict(
            "not_disabled",
            "only a disabled rule with a published version can be enabled",
        ));
    }
    reapprove_in(&mut tx, actor, &rule, confirm_scope_hash, "REAPPROVAL").await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

/// What re-approval shows before the approver confirms: the scope of the active version and whether the
/// caller may approve it now.
pub async fn reapproval_preview(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<AutomationValidation, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let scope = active_scope(&mut tx, &rule).await?;
    let problems =
        scope_problems(&mut tx, actor, rule.workspace_id, rule.project_id, &scope).await?;
    tx.commit().await?;
    Ok(AutomationValidation {
        valid: problems.is_empty(),
        problems: to_api_problems(&problems),
        scope_hash: scope.hash(),
        scope: serde_json::to_value(&scope).unwrap_or(Value::Null),
    })
}

async fn active_scope(conn: &mut PgConnection, rule: &RuleRow) -> Result<Scope, CoreError> {
    let version = rule
        .active_version_id
        .ok_or_else(|| CoreError::conflict("not_published", "the rule has no published version"))?;
    let definition: Value =
        sqlx::query_scalar("SELECT definition FROM penfii.automation_rule_versions WHERE id=$1")
            .bind(version)
            .fetch_one(&mut *conn)
            .await?;
    Ok(effective_scope(rule, &definition))
}

/// Approval was lost (or the rule was disabled): the caller, who must hold the authority now, approves the
/// same version and scope again. History keeps the earlier approvals.
pub async fn reapprove_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    confirm_scope_hash: &str,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    if rule.state != "SUSPENDED" {
        return Err(CoreError::conflict(
            "not_suspended",
            "only a suspended rule needs re-approval",
        ));
    }
    reapprove_in(&mut tx, actor, &rule, confirm_scope_hash, "REAPPROVAL").await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

async fn reapprove_in(
    conn: &mut PgConnection,
    actor: Uuid,
    rule: &RuleRow,
    confirm_scope_hash: &str,
    kind: &str,
) -> Result<(), CoreError> {
    let scope = active_scope(conn, rule).await?;
    let problems = scope_problems(conn, actor, rule.workspace_id, rule.project_id, &scope).await?;
    if !problems.is_empty() {
        return Err(invalid(&problems));
    }
    if scope.hash() != confirm_scope_hash {
        let mut extra = Map::new();
        extra.insert("scopeHash".into(), json!(scope.hash()));
        return Err(CoreError::conflict_extra(
            "scope_changed",
            "confirm the scope shown",
            extra,
        ));
    }
    let version = rule.active_version_id.ok_or(CoreError::NotFound)?;
    let approval_id = insert_approval(conn, rule.id, version, actor, kind, &scope).await?;
    let definition: Value =
        sqlx::query_scalar("SELECT definition FROM penfii.automation_rule_versions WHERE id=$1")
            .bind(version)
            .fetch_one(&mut *conn)
            .await?;
    let parsed = definition::parse(&definition).map_err(|p| invalid(&p))?;
    sqlx::query(
        "UPDATE penfii.automation_rules
         SET state='ACTIVE', suspended_reason=NULL, suspended_target_kind=NULL, suspended_target_id=NULL, approval_id=$2, trigger_kind=$3, event_kind=$4, consecutive_failures=0, updated_at=now()
         WHERE id=$1",
    )
    .bind(rule.id)
    .bind(approval_id)
    .bind(definition::trigger_name(&parsed.trigger))
    .bind(definition::event_kind(&parsed).map(str::to_owned))
    .execute(&mut *conn)
    .await?;
    crate::audit::audit(
        conn,
        rule.workspace_id,
        Some(actor),
        "automation.rule_reapproved",
        "AUTOMATION_RULE",
        rule.id,
        json!({"approvalId": approval_id}),
    )
    .await?;
    Ok(())
}

/// Checks the approval of every active rule of a workspace (all of them, or those a person approved) and
/// suspends the ones whose approver lost the authority. Returns the suspended rules. The event consumer calls
/// it after role, grant and membership changes; the runner re-checks on every run as the final word.
pub async fn sweep_approvals(
    pool: &PgPool,
    workspace_id: Uuid,
    approver: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    let mut tx = pool.begin().await?;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT r.id FROM penfii.automation_rules r JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.workspace_id=$1 AND r.state='ACTIVE' AND ($2::uuid IS NULL OR a.approver_user_id=$2)
         ORDER BY r.id FOR UPDATE OF r",
    )
    .bind(workspace_id)
    .bind(approver)
    .fetch_all(&mut *tx)
    .await?;
    let mut suspended = Vec::new();
    for id in ids {
        let (reason, target) = match approval_check(&mut tx, id).await? {
            ApprovalCheck::Valid => continue,
            ApprovalCheck::ApprovalLost => ("APPROVAL_LOST", None),
            ApprovalCheck::TargetClosed { channel_id } => ("TARGET_ARCHIVED", Some(channel_id)),
        };
        suspend(&mut tx, id, reason, target).await?;
        crate::audit::audit(
            &mut tx,
            workspace_id,
            None,
            "automation.rule_suspended",
            "AUTOMATION_RULE",
            id,
            json!({"reason": reason, "targetChannelId": target}),
        )
        .await?;
        suspended.push(id);
    }
    tx.commit().await?;
    Ok(suspended)
}

/// Queued runs of a rule that stopped are cancelled; a run already executing finishes its current step and then
/// finds the rule inactive (the runner checks at the start of every run).
pub(crate) async fn cancel_queued(
    conn: &mut PgConnection,
    rule_id: Uuid,
    reason: &str,
) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.automation_runs SET state='CANCELED', state_reason=$2, finished_at=now()
         WHERE rule_id=$1 AND state='QUEUED'",
    )
    .bind(rule_id)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Suspends an active rule for a system reason. Used by the runner and by the sweep after role changes.
/// The owner (and the approver, when the rule asks for it) get an Inbox item through the `automation.rule_suspended`
/// event; queued runs are cancelled.
pub(crate) async fn suspend(
    conn: &mut PgConnection,
    rule_id: Uuid,
    reason: &str,
    target_channel: Option<Uuid>,
) -> Result<(), CoreError> {
    let changed = sqlx::query(
        "UPDATE penfii.automation_rules SET state='SUSPENDED', suspended_reason=$2, suspended_target_kind=$3, suspended_target_id=$4,
                trigger_kind=NULL, event_kind=NULL, updated_at=now()
         WHERE id=$1 AND state='ACTIVE'",
    )
    .bind(rule_id)
    .bind(reason)
    .bind(target_channel.map(|_| "CHANNEL"))
    .bind(target_channel)
    .execute(&mut *conn)
    .await?;
    if changed.rows_affected() == 0 {
        return Ok(());
    }
    cancel_queued(&mut *conn, rule_id, "rule_suspended").await?;
    super::notify::rule_stopped(&mut *conn, rule_id, reason, target_channel).await
}

/// Looks at every active rule's approval, in every workspace. The runner re-checks at each run; this makes a rule
/// whose approver lost authority stop (and tell its owner) even when nothing would have triggered it.
pub async fn sweep_all(pool: &PgPool) -> Result<usize, CoreError> {
    let workspaces: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT workspace_id FROM penfii.automation_rules WHERE state='ACTIVE'",
    )
    .fetch_all(pool)
    .await?;
    let mut stopped = 0;
    for ws in workspaces {
        stopped += sweep_approvals(pool, ws, None).await?.len();
    }
    Ok(stopped)
}

/// Soft delete: the rule stops, history stays readable until retention removes it.
pub async fn delete_rule(pool: &PgPool, actor: Uuid, rule_id: Uuid) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    sqlx::query(
        "UPDATE penfii.automation_rules SET state='DELETED', deleted_at=now(), trigger_kind=NULL, event_kind=NULL, updated_at=now() WHERE id=$1",
    )
    .bind(rule_id)
    .execute(&mut *tx)
    .await?;
    cancel_queued(&mut tx, rule_id, "rule_deleted").await?;
    crate::audit::audit(
        &mut tx,
        rule.workspace_id,
        Some(actor),
        "automation.rule_deleted",
        "AUTOMATION_RULE",
        rule_id,
        json!({"name": rule.name}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn list_versions(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<Vec<AutomationVersionInfo>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let rows = sqlx::query(
        "SELECT id, version_no, definition, activated_at, created_by FROM penfii.automation_rule_versions
         WHERE rule_id=$1 AND kind='PUBLISHED' ORDER BY version_no DESC",
    )
    .bind(rule_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    rows.iter()
        .map(|row| {
            Ok(AutomationVersionInfo {
                id: row.try_get("id")?,
                version_no: row.try_get("version_no")?,
                definition: row.try_get("definition")?,
                activated_at: row.try_get("activated_at")?,
                created_by: row.try_get("created_by")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(Into::into)
}

/// Copies a published version into the draft (replacing it). Nothing runs differently until it is activated.
pub async fn restore_version_as_draft(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    version_no: i32,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, true).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    let definition: Value = sqlx::query_scalar(
        "SELECT definition FROM penfii.automation_rule_versions WHERE rule_id=$1 AND kind='PUBLISHED' AND version_no=$2",
    )
    .bind(rule_id)
    .bind(version_no)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    sqlx::query(
        "UPDATE penfii.automation_rule_versions SET definition=$2, definition_hash=$3, validated_at=NULL WHERE rule_id=$1 AND kind='DRAFT'",
    )
    .bind(rule_id)
    .bind(&definition)
    .bind(definition_hash(&definition))
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE penfii.automation_rules SET draft_revision=draft_revision+1, updated_at=now() WHERE id=$1")
        .bind(rule_id)
        .execute(&mut *tx)
        .await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    let out = detail(&mut tx, actor, &rule).await?;
    tx.commit().await?;
    Ok(out)
}

/// A new draft rule with the same draft definition, owned by the caller.
/// A copy of the rule's draft as a new draft rule owned by the caller. With `idempotency_key` a retry of the same
/// request returns the copy that was made instead of making another; the same key for another rule is a conflict.
pub async fn duplicate_rule_keyed(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    idempotency_key: Option<&str>,
) -> Result<AutomationRuleDetail, CoreError> {
    let mut tx = pool.begin().await?;
    let rule = load_rule(&mut tx, rule_id, false).await?;
    require_manage(
        &mut tx,
        actor,
        rule.workspace_id,
        &rule.scope_kind,
        rule.project_id,
    )
    .await?;
    if let Some(key) = idempotency_key
        && let Some(done) = crate::platform::replay::<AutomationRuleDetail>(
            &mut tx,
            rule.workspace_id,
            actor,
            key,
            "automation.rule_duplicate",
            &json!({"ruleId": rule_id}),
        )
        .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    let (_, draft, _) = draft_of(&mut tx, rule_id).await?;
    let name: String = format!("{} (copy)", rule.name).chars().take(120).collect();
    let out = create_rule_in(
        &mut tx,
        actor,
        CreateAutomationRuleRequest {
            workspace_id: rule.workspace_id,
            scope_kind: rule.scope_kind,
            project_id: rule.project_id,
            name,
            description: rule.description,
            owner_user_id: Some(actor),
            definition: Some(draft),
        },
    )
    .await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, out.summary.workspace_id, actor, key, 201, &out).await?;
    }
    tx.commit().await?;
    Ok(out)
}

pub async fn duplicate_rule(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
) -> Result<AutomationRuleDetail, CoreError> {
    duplicate_rule_keyed(pool, actor, rule_id, None).await
}
