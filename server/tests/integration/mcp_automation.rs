//! MCP: Automation rules, templates, manual runs and history (PFI-072). The tools call the same core functions as the
//! web routes, so these tests check the MCP-specific contract: scopes, the policy gate on activation, the scope hash,
//! and that a person who may not manage a project's rules sees nothing of them.

use serde_json::json;
use sqlx::PgPool;

use crate::mcp_oauth::{Env, error_code, modern_call};
use crate::mcp_oauth::{add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

pub(crate) const SCOPES: &str =
    "workspace:read member:read ticket:read ticket:write project:read project:write project:manage";

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_goes_from_a_template_to_a_run_history_through_the_tools(pool: PgPool) {
    let env = setup(pool).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Auto", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;

    let templates = mcp_ok(&env, &owner, "automation_template_list", json!({})).await;
    assert!(
        templates["templates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "escalate_button")
    );

    let made = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Escalate", "templateId": "escalate_button"}),
    )
    .await;
    let rule = made["id"].as_str().unwrap().to_string();
    assert_eq!(
        made["state"], "DRAFT",
        "a template never activates anything"
    );

    // Activation needs the hash that validation showed.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_activate",
            json!({"ruleId": rule, "confirmScopeHash": "stale"})
        )
        .await,
        "scope_changed"
    );
    let validation = mcp_ok(
        &env,
        &owner,
        "automation_rule_validate",
        json!({"ruleId": rule}),
    )
    .await;
    assert_eq!(validation["valid"], true, "{validation}");
    let active = mcp_ok(
        &env,
        &owner,
        "automation_rule_activate",
        json!({"ruleId": rule, "confirmScopeHash": validation["scopeHash"]}),
    )
    .await;
    assert_eq!(active["state"], "ACTIVE");

    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project, "title": "Escalate me"}),
    )
    .await;
    let accepted = mcp_ok(
        &env,
        &owner,
        "automation_rule_run",
        json!({"ruleId": rule, "ticketIds": [ticket["id"]], "inputs": {"note": "customer waiting"}}),
    )
    .await;
    assert_eq!(accepted["runIds"].as_array().unwrap().len(), 1);
    let run = accepted["runIds"][0].clone();
    let runs = mcp_ok(
        &env,
        &owner,
        "automation_rule_runs",
        json!({"ruleId": rule}),
    )
    .await;
    assert_eq!(runs["runs"][0]["id"], run);
    let detail = mcp_ok(&env, &owner, "automation_run_get", json!({"runId": run})).await;
    assert_eq!(detail["run"]["state"], "QUEUED");

    let stopped = mcp_ok(
        &env,
        &owner,
        "automation_rule_deactivate",
        json!({"ruleId": rule}),
    )
    .await;
    assert_eq!(stopped["state"], "DISABLED");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_member_who_cannot_manage_the_project_sees_no_rules_and_the_standard_policy_hides_activation(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Private rules", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let made = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Mine", "templateId": "comment_when_done"}),
    )
    .await;
    let rule = made["id"].clone();

    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let code = mcp_err(
        &env,
        &member,
        "automation_rule_get",
        json!({"ruleId": rule}),
    )
    .await;
    assert_eq!(code, "not_found", "existence is not revealed");
    let listed = mcp_ok(
        &env,
        &member,
        "automation_rule_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    assert!(listed["rules"].as_array().unwrap().is_empty());
    assert_eq!(
        mcp_err(&env, &member, "automation_rule_create", json!({"workspaceId": env.workspace_id, "projectId": project, "name": "x", "templateId": "comment_when_done"})).await,
        "not_found"
    );

    // With the standard policy the administrative tool is not even callable.
    set_policy(&env, true, false, false).await;
    let code = mcp_err(
        &env,
        &owner,
        "automation_rule_activate",
        json!({"ruleId": rule, "confirmScopeHash": "x"}),
    )
    .await;
    assert_ne!(
        code, "scope_changed",
        "the policy refused it before the rule was looked at"
    );
}

pub(crate) async fn new_project(env: &Env, name: &str) -> String {
    rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string()
}

/// A validated, activated `escalate_button` rule, made and approved through the tools by `token`.
pub(crate) async fn active_rule(env: &Env, token: &str, project: &str, name: &str) -> String {
    let made = mcp_ok(
        env,
        token,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": name, "templateId": "escalate_button"}),
    )
    .await;
    let rule = made["id"].as_str().unwrap().to_string();
    let validation = mcp_ok(
        env,
        token,
        "automation_rule_validate",
        json!({"ruleId": rule}),
    )
    .await;
    mcp_ok(
        env,
        token,
        "automation_rule_activate",
        json!({"ruleId": rule, "confirmScopeHash": validation["scopeHash"]}),
    )
    .await;
    rule
}

/// What a re-approval leaves behind for one rule: the audit rows of the business action (the `mcp.*` row that an
/// Administrative tool call adds is counted apart) and the approval history (kind, approver, scope hash).
async fn approval_trail(env: &Env, rule: &str) -> (Vec<String>, Vec<String>) {
    let rule: uuid::Uuid = rule.parse().unwrap();
    let audit = sqlx::query_scalar(
        "SELECT action_code || ':' || outcome_code || ':' || coalesce(actor_user_id::text, '-') || ':' || target_kind
         FROM penfii.audit_entries WHERE target_id = $1 AND action_code NOT LIKE 'mcp.%' ORDER BY occurred_at, id",
    )
    .bind(rule)
    .fetch_all(&env.pool)
    .await
    .unwrap();
    let mut approvals: Vec<String> = sqlx::query_scalar(
        "SELECT kind || ':' || approver_user_id::text || ':' || scope_hash FROM penfii.automation_approvals WHERE rule_id = $1",
    )
    .bind(rule)
    .fetch_all(&env.pool)
    .await
    .unwrap();
    approvals.sort();
    (audit, approvals)
}

async fn mcp_audit_rows(env: &Env, tool: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code = $1 AND outcome_code = 'OK'",
    )
    .bind(format!("mcp.{tool}"))
    .fetch_one(&env.pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn enabling_a_disabled_rule_through_the_tool_is_the_web_route(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Enable").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let by_web = active_rule(&env, &owner, &project, "Enabled over HTTP").await;
    let by_tool = active_rule(&env, &owner, &project, "Enabled by tool").await;
    for rule in [&by_web, &by_tool] {
        let stopped = mcp_ok(
            &env,
            &owner,
            "automation_rule_deactivate",
            json!({"ruleId": rule}),
        )
        .await;
        assert_eq!(stopped["state"], "DISABLED");
    }

    // The same read, the same scope, the same hash.
    let preview = rest(
        &env,
        "GET",
        &format!("/v1/automation/rules/{by_web}/reapproval"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(preview.status.is_success(), "{:?}", preview.body);
    let shown = mcp_ok(
        &env,
        &owner,
        "automation_rule_reapproval_get",
        json!({"ruleId": by_tool}),
    )
    .await;
    assert_eq!(shown["valid"], true, "{shown}");
    for field in ["valid", "problems", "scopeHash", "scope"] {
        assert_eq!(shown[field], preview.body[field], "{field}");
    }
    let hash = shown["scopeHash"].as_str().unwrap().to_string();

    // A stale hash is refused the same way, and says what the scope is now.
    let stale_http = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_web}/enable"),
        &env.owner_cookie,
        None,
        Some(json!({"confirmScopeHash": "stale"})),
    )
    .await;
    assert_eq!(stale_http.status.as_u16(), 409);
    assert_eq!(stale_http.body["code"], "scope_changed");
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_enable",
            json!({"ruleId": by_tool, "confirmScopeHash": "stale"})
        )
        .await,
        "scope_changed"
    );
    let still: String =
        sqlx::query_scalar("SELECT state FROM penfii.automation_rules WHERE id = $1")
            .bind(by_tool.parse::<uuid::Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(still, "DISABLED", "a refused call changes nothing");

    let http = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_web}/enable"),
        &env.owner_cookie,
        None,
        Some(json!({"confirmScopeHash": hash})),
    )
    .await;
    assert!(http.status.is_success(), "{:?}", http.body);
    let tool = mcp_ok(
        &env,
        &owner,
        "automation_rule_enable",
        json!({"ruleId": by_tool, "confirmScopeHash": hash}),
    )
    .await;
    // The two answers differ only in what names the rule or the moment.
    let (mut a, mut b) = (http.body.clone(), tool.clone());
    for value in [&mut a, &mut b] {
        for key in [
            "id",
            "name",
            "updatedAt",
            "activeVersion",
            "approval",
            "draft",
            "ownerName",
        ] {
            value.as_object_mut().unwrap().remove(key);
        }
        // The start of the 7-day window is the moment the answer was made.
        value["recentProblems"]
            .as_object_mut()
            .unwrap()
            .remove("since");
    }
    assert_eq!(a, b);
    assert_eq!(http.body["approval"]["kind"], tool["approval"]["kind"]);
    assert_eq!(
        http.body["approval"]["scopeHash"],
        tool["approval"]["scopeHash"]
    );
    assert_eq!(tool["state"], "ACTIVE");

    // Same rows: audit and approval history, apart from the id of the rule.
    let (web_audit, web_approvals) = approval_trail(&env, &by_web).await;
    let (tool_audit, tool_approvals) = approval_trail(&env, &by_tool).await;
    assert_eq!(web_audit, tool_audit);
    assert!(
        web_audit
            .last()
            .unwrap()
            .starts_with("automation.rule_reapproved:OK:"),
        "{web_audit:?}"
    );
    assert_eq!(web_approvals, tool_approvals);
    assert_eq!(
        web_approvals
            .iter()
            .filter(|a| a.starts_with("REAPPROVAL:"))
            .count(),
        1
    );
    assert_eq!(
        mcp_audit_rows(&env, "automation_rule_enable").await,
        1,
        "the Administrative call is audited once"
    );

    // Enabling an enabled rule: refused, nothing added.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_enable",
            json!({"ruleId": by_tool, "confirmScopeHash": hash})
        )
        .await,
        "not_disabled"
    );
    assert_eq!(approval_trail(&env, &by_tool).await.1, tool_approvals);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_suspended_rule_is_approved_again_by_whoever_holds_the_authority_now(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Reapprove").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let admin_cookie = add_member(&env, "padmin@penfii.test", "MEMBER").await;
    let admin_id = user_id(&env, "padmin@penfii.test").await;
    let grant = |role: &'static str| {
        let (env, project) = (&env, &project);
        async move {
            let put = rest(
                env,
                "PUT",
                &format!("/v1/projects/{project}/grants/{admin_id}"),
                &env.owner_cookie,
                None,
                Some(json!({"role": role})),
            )
            .await;
            assert!(put.status.is_success(), "{:?}", put.body);
        }
    };
    grant("ADMIN").await;
    let admin = token_for(&env, &admin_cookie, SCOPES).await;
    let by_web = active_rule(&env, &admin, &project, "Suspended, web").await;
    let by_tool = active_rule(&env, &admin, &project, "Suspended, tool").await;

    // The approver is demoted; the sweep that follows a role change suspends both rules.
    grant("EDITOR").await;
    penfii_core::automation::rules::sweep_approvals(&env.pool, env.workspace_id, Some(admin_id))
        .await
        .unwrap();
    for rule in [&by_web, &by_tool] {
        let read = mcp_ok(&env, &owner, "automation_rule_get", json!({"ruleId": rule})).await;
        assert_eq!(read["state"], "SUSPENDED", "{read}");
        assert_eq!(read["suspendedReason"], "APPROVAL_LOST");
    }

    // The demoted person can no longer see or approve it: a hidden rule is a missing one.
    for (tool, args) in [
        ("automation_rule_reapproval_get", json!({"ruleId": by_tool})),
        (
            "automation_rule_reapprove",
            json!({"ruleId": by_tool, "confirmScopeHash": "x"}),
        ),
    ] {
        let code = mcp_err(&env, &admin, tool, args).await;
        assert_ne!(
            code, "scope_changed",
            "{tool}: refused before the scope was looked at"
        );
    }
    let http_hidden = rest(
        &env,
        "GET",
        &format!("/v1/automation/rules/{by_web}/reapproval"),
        &admin_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &admin,
            "automation_rule_reapproval_get",
            json!({"ruleId": by_web})
        )
        .await,
        http_hidden.body["code"].as_str().unwrap(),
        "the tool refuses as the route does"
    );
    // enable is for DISABLED rules only.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_enable",
            json!({"ruleId": by_tool, "confirmScopeHash": "x"})
        )
        .await,
        "not_disabled"
    );

    let preview = rest(
        &env,
        "GET",
        &format!("/v1/automation/rules/{by_web}/reapproval"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let shown = mcp_ok(
        &env,
        &owner,
        "automation_rule_reapproval_get",
        json!({"ruleId": by_tool}),
    )
    .await;
    for field in ["valid", "problems", "scopeHash", "scope"] {
        assert_eq!(shown[field], preview.body[field], "{field}");
    }
    let hash = shown["scopeHash"].as_str().unwrap().to_string();
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_reapprove",
            json!({"ruleId": by_tool, "confirmScopeHash": "stale"})
        )
        .await,
        "scope_changed"
    );
    let http = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_web}/reapprove"),
        &env.owner_cookie,
        None,
        Some(json!({"confirmScopeHash": hash})),
    )
    .await;
    assert!(http.status.is_success(), "{:?}", http.body);
    let tool = mcp_ok(
        &env,
        &owner,
        "automation_rule_reapprove",
        json!({"ruleId": by_tool, "confirmScopeHash": hash}),
    )
    .await;
    assert_eq!(tool["state"], "ACTIVE");
    assert_eq!(http.body["state"], "ACTIVE");
    assert_eq!(tool["suspendedReason"], http.body["suspendedReason"]);
    assert_eq!(tool["approvalValid"], true);
    assert_eq!(tool["approval"]["kind"], "REAPPROVAL");
    assert_eq!(tool["approval"]["approverUserId"], env.owner_id.to_string());

    let (web_audit, web_approvals) = approval_trail(&env, &by_web).await;
    let (tool_audit, tool_approvals) = approval_trail(&env, &by_tool).await;
    assert_eq!(web_audit.last(), tool_audit.last());
    assert_eq!(web_audit.len(), tool_audit.len());
    assert!(
        tool_audit
            .last()
            .unwrap()
            .starts_with("automation.rule_reapproved:OK:"),
        "{tool_audit:?}"
    );
    // The new approval is the owner's, and the demoted approver's earlier approval stays as history.
    assert_eq!(web_approvals.len(), 2);
    assert_eq!(tool_approvals.len(), 2);
    assert_eq!(
        tool_approvals
            .iter()
            .filter(|a| a.starts_with(&format!("REAPPROVAL:{}:", env.owner_id)))
            .count(),
        1,
        "{tool_approvals:?}"
    );
    assert_eq!(mcp_audit_rows(&env, "automation_rule_reapprove").await, 1);
    // Approving a rule that is active again is refused.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_reapprove",
            json!({"ruleId": by_tool, "confirmScopeHash": hash})
        )
        .await,
        "not_suspended"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn enabling_and_reapproving_are_administrative_and_need_manage_scope(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Gate").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let rule = active_rule(&env, &owner, &project, "Gate").await;
    mcp_ok(
        &env,
        &owner,
        "automation_rule_deactivate",
        json!({"ruleId": rule}),
    )
    .await;
    let hash = mcp_ok(
        &env,
        &owner,
        "automation_rule_reapproval_get",
        json!({"ruleId": rule}),
    )
    .await["scopeHash"]
        .clone();

    // The standard policy hides them (administrative), and the refusal comes before the rule is looked at.
    set_policy(&env, true, false, false).await;
    for tool in ["automation_rule_enable", "automation_rule_reapprove"] {
        assert_eq!(
            mcp_err(
                &env,
                &owner,
                tool,
                json!({"ruleId": rule, "confirmScopeHash": hash})
            )
            .await,
            "policy_denied",
            "{tool}"
        );
    }
    let state: String =
        sqlx::query_scalar("SELECT state FROM penfii.automation_rules WHERE id = $1")
            .bind(rule.parse::<uuid::Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(state, "DISABLED");

    // A person who cannot manage the Project's rules gets not_found, as for every other rule tool.
    set_policy(&env, true, true, true).await;
    let member = token_for(
        &env,
        &add_member(&env, "plain@penfii.test", "MEMBER").await,
        SCOPES,
    )
    .await;
    for (tool, args) in [
        ("automation_rule_reapproval_get", json!({"ruleId": rule})),
        (
            "automation_rule_enable",
            json!({"ruleId": rule, "confirmScopeHash": hash}),
        ),
        (
            "automation_rule_reapprove",
            json!({"ruleId": rule, "confirmScopeHash": hash}),
        ),
    ] {
        assert_eq!(
            mcp_err(&env, &member, tool, args).await,
            "not_found",
            "{tool}"
        );
    }

    set_policy(&env, true, true, true).await;
    // A new consent replaces the grant, so this comes last. A token without project:manage reads the preview but cannot approve.
    let writer = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read project:read project:write",
    )
    .await;
    mcp_ok(
        &env,
        &writer,
        "automation_rule_reapproval_get",
        json!({"ruleId": rule}),
    )
    .await;
    for tool in ["automation_rule_enable", "automation_rule_reapprove"] {
        let denied = modern_call(
            &env.app,
            &writer,
            tool,
            json!({"ruleId": rule, "confirmScopeHash": hash}),
        )
        .await;
        assert_eq!(denied.status, axum::http::StatusCode::FORBIDDEN, "{tool}");
        assert_eq!(error_code(&denied), "insufficient_scope", "{tool}");
    }
}

/// The error code of a refused route call, in the vocabulary the tools use.
fn route_code(reply: &crate::common::Reply) -> String {
    assert!(!reply.status.is_success(), "{:?}", reply.body);
    match reply.body["code"].as_str().unwrap_or_default() {
        // The tools name a refused value `invalid_arguments`; the route calls it `validation`.
        "validation" => "invalid_arguments".to_string(),
        other => other.to_string(),
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_from_a_template_keeps_its_description_and_owner_and_the_owner_can_change(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = new_project(&env, "Owners").await;
    set_policy(&env, true, true, true).await;
    let manager_cookie = add_member(&env, "manager@penfii.test", "MEMBER").await;
    let manager = user_id(&env, "manager@penfii.test").await;
    let _ = add_member(&env, "plain@penfii.test", "MEMBER").await;
    let plain = user_id(&env, "plain@penfii.test").await;
    let _ = manager_cookie;
    let granted = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{manager}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "ADMIN"})),
    )
    .await;
    assert!(granted.status.is_success(), "{:?}", granted.body);
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;

    // The same call over the route and over the tool: description of the person's own words, another owner.
    let http = rest(
        &env,
        "POST",
        "/v1/automation/templates/comment_when_done/create",
        &env.owner_cookie,
        None,
        Some(json!({
        "workspaceId": env.workspace_id, "projectId": project, "name": "Via route",
        "description": "In my own words", "ownerUserId": manager, "inputs": {}})),
    )
    .await;
    assert!(http.status.is_success(), "{:?}", http.body);
    let tool = mcp_ok(&env, &owner, "automation_rule_create", json!({
        "workspaceId": env.workspace_id, "projectId": project, "name": "Via tool", "templateId": "comment_when_done",
        "templateInputs": {}, "description": "In my own words", "ownerUserId": manager})).await;
    for field in [
        "description",
        "ownerUserId",
        "state",
        "scopeKind",
        "projectId",
        "draft",
        "draftRevision",
    ] {
        assert_eq!(tool[field], http.body[field], "{field}");
    }
    assert_eq!(
        tool["description"], "In my own words",
        "the template's own text is not used"
    );
    assert_eq!(tool["ownerUserId"], manager.to_string());
    // Without them the template's description and the caller as owner, as before.
    let plain_made = mcp_ok(&env, &owner, "automation_rule_create", json!({
        "workspaceId": env.workspace_id, "projectId": project, "name": "Defaults", "templateId": "comment_when_done"})).await;
    assert_eq!(plain_made["ownerUserId"], env.owner_id.to_string());
    assert!(plain_made["description"].as_str().unwrap().len() > 10);

    // A rule from a definition takes the same two fields.
    let by_definition = mcp_ok(&env, &owner, "automation_rule_create", json!({
        "workspaceId": env.workspace_id, "projectId": project, "name": "Blank", "description": "Mine", "ownerUserId": manager})).await;
    assert_eq!(
        (
            by_definition["description"].clone(),
            by_definition["ownerUserId"].clone()
        ),
        (json!("Mine"), json!(manager.to_string()))
    );

    // Same refusals: an owner who may not manage it, a stranger, a description over the limit.
    let long = "x".repeat(2001);
    for (owner_id, description, what) in [
        (
            plain.to_string(),
            "ok".to_string(),
            "owner who cannot manage the rule",
        ),
        (
            uuid::Uuid::new_v4().to_string(),
            "ok".to_string(),
            "unknown owner",
        ),
        (
            manager.to_string(),
            long.clone(),
            "description over 2000 characters",
        ),
    ] {
        let route = rest(&env, "POST", "/v1/automation/templates/comment_when_done/create", &env.owner_cookie, None, Some(json!({
            "workspaceId": env.workspace_id, "projectId": project, "name": "Refused", "description": description, "ownerUserId": owner_id, "inputs": {}}))).await;
        let by_tool = mcp_err(&env, &owner, "automation_rule_create", json!({
            "workspaceId": env.workspace_id, "projectId": project, "name": "Refused", "templateId": "comment_when_done",
            "description": description, "ownerUserId": owner_id})).await;
        assert_eq!(by_tool, route_code(&route), "{what}");
    }
    let rules: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.automation_rules WHERE name = 'Refused'")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(rules, 0, "a refused call creates nothing");

    // Handing a rule to someone else: the route and the tool, and the refusal of a person who may not own it.
    let by_route = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Handover route"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let by_tool = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Handover tool"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let patched = rest(
        &env,
        "PATCH",
        &format!("/v1/automation/rules/{by_route}"),
        &env.owner_cookie,
        None,
        Some(json!({"ownerUserId": manager})),
    )
    .await;
    assert!(patched.status.is_success(), "{:?}", patched.body);
    let updated = mcp_ok(
        &env,
        &owner,
        "automation_rule_update",
        json!({"ruleId": by_tool, "ownerUserId": manager}),
    )
    .await;
    assert_eq!(updated["ownerUserId"], patched.body["ownerUserId"]);
    assert_eq!(updated["ownerName"], patched.body["ownerName"]);
    let refused = rest(
        &env,
        "PATCH",
        &format!("/v1/automation/rules/{by_route}"),
        &env.owner_cookie,
        None,
        Some(json!({"ownerUserId": plain})),
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_update",
            json!({"ruleId": by_tool, "ownerUserId": plain})
        )
        .await,
        route_code(&refused)
    );
    // A null owner is not "no owner": the tool refuses it (its description can be cleared, so unused nulls are errors).
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_update",
            json!({"ruleId": by_tool, "ownerUserId": null})
        )
        .await,
        "invalid_arguments"
    );
    let owner_now: uuid::Uuid =
        sqlx::query_scalar("SELECT owner_user_id FROM penfii.automation_rules WHERE id = $1")
            .bind(by_tool.parse::<uuid::Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(owner_now, manager);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_workspace_rule_is_made_through_the_tool_as_through_the_route(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Wide").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let http = rest(
        &env,
        "POST",
        "/v1/automation/rules",
        &env.owner_cookie,
        None,
        Some(json!({
        "workspaceId": env.workspace_id, "scopeKind": "WORKSPACE", "name": "Wide route"})),
    )
    .await;
    assert!(http.status.is_success(), "{:?}", http.body);
    let tool = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({
        "workspaceId": env.workspace_id, "scopeKind": "WORKSPACE", "name": "Wide tool"}),
    )
    .await;
    for field in [
        "scopeKind",
        "projectId",
        "state",
        "ownerUserId",
        "draft",
        "draftRevision",
    ] {
        assert_eq!(tool[field], http.body[field], "{field}");
    }
    assert_eq!(tool["scopeKind"], "WORKSPACE");
    let created_audit = |id: &serde_json::Value| {
        let id: uuid::Uuid = id.as_str().unwrap().parse().unwrap();
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, String>("SELECT jsonb_build_object('name', data->'name', 'scopeKind', data->'scopeKind')::text FROM penfii.audit_entries WHERE target_id = $1 AND action_code = 'automation.rule_created'")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let (a, b) = (
        created_audit(&http.body["id"]).await,
        created_audit(&tool["id"]).await,
    );
    assert_eq!(a.replace("Wide route", "N"), b.replace("Wide tool", "N"));

    // The default is still a PROJECT rule, and the same refusals as the route for the inconsistent forms.
    let project_rule = mcp_ok(
        &env,
        &owner,
        "automation_rule_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Default"}),
    )
    .await;
    assert_eq!(project_rule["scopeKind"], "PROJECT");
    for (route_body, tool_args, what) in [
        (
            json!({"scopeKind": "PROJECT", "name": "x"}),
            json!({"name": "x"}),
            "a PROJECT rule without a project",
        ),
        (
            json!({"scopeKind": "WORKSPACE", "projectId": project, "name": "x"}),
            json!({"scopeKind": "WORKSPACE", "projectId": project, "name": "x"}),
            "a WORKSPACE rule with a project",
        ),
    ] {
        let mut body = route_body;
        body["workspaceId"] = json!(env.workspace_id);
        let mut args = tool_args;
        args["workspaceId"] = json!(env.workspace_id);
        let route = rest(
            &env,
            "POST",
            "/v1/automation/rules",
            &env.owner_cookie,
            None,
            Some(body),
        )
        .await;
        assert_eq!(
            mcp_err(&env, &owner, "automation_rule_create", args).await,
            route_code(&route),
            "{what}"
        );
    }
    // A template makes a rule of one Project.
    assert_eq!(
        mcp_err(&env, &owner, "automation_rule_create", json!({"workspaceId": env.workspace_id, "scopeKind": "WORKSPACE", "name": "t", "templateId": "comment_when_done"})).await,
        "invalid_arguments"
    );
    // Only a Workspace owner or admin makes one: a Project admin is refused as on the route.
    let admin_cookie = add_member(&env, "padmin@penfii.test", "MEMBER").await;
    let admin_id = user_id(&env, "padmin@penfii.test").await;
    let granted = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{admin_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "ADMIN"})),
    )
    .await;
    assert!(granted.status.is_success());
    let admin = token_for(&env, &admin_cookie, SCOPES).await;
    let route = rest(
        &env,
        "POST",
        "/v1/automation/rules",
        &admin_cookie,
        None,
        Some(json!({"workspaceId": env.workspace_id, "scopeKind": "WORKSPACE", "name": "no"})),
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &admin,
            "automation_rule_create",
            json!({"workspaceId": env.workspace_id, "scopeKind": "WORKSPACE", "name": "no"})
        )
        .await,
        route_code(&route)
    );
    let none: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_rules WHERE name IN ('x', 'no', 't')",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(none, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_preview_takes_an_example_event_and_run_history_a_time_window_like_the_routes(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = new_project(&env, "Preview").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project, "title": "Judge me"}),
    )
    .await;
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let event_rule = mcp_ok(&env, &owner, "automation_rule_create", json!({"workspaceId": env.workspace_id, "projectId": project, "name": "On change", "templateId": "comment_when_done"})).await["id"].as_str().unwrap().to_string();

    // The rule starts when a Ticket's status category changes to DONE; the Ticket is not done, so without an
    // example change the preview says it would not start, and with the change it says what it would do.
    let workflow = mcp_ok(
        &env,
        &owner,
        "project_workflow",
        json!({"projectId": project}),
    )
    .await;
    let state_of = |category: &str| {
        workflow["states"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["category"] == category)
            .unwrap()["id"]
            .clone()
    };
    let done =
        json!({"field": "status", "before": state_of("NOT_STARTED"), "after": state_of("DONE")});
    let started = json!({"field": "status", "before": state_of("NOT_STARTED"), "after": state_of("IN_PROGRESS")});
    let without = mcp_ok(
        &env,
        &owner,
        "automation_rule_preview",
        json!({"ruleId": event_rule, "ticketId": ticket_id}),
    )
    .await;
    assert_eq!(without["outcome"], "NO_MATCH");
    let with = mcp_ok(
        &env,
        &owner,
        "automation_rule_preview",
        json!({"ruleId": event_rule, "ticketId": ticket_id, "exampleEvent": done}),
    )
    .await;
    assert_eq!(with["outcome"], "WOULD_RUN", "{with}");
    assert_eq!(with["actions"].as_array().unwrap().len(), 1);
    for example in [
        done.clone(),
        started,
        json!({"field": "priority", "before": "LOW", "after": "HIGH"}),
        json!({"field": "priority"}),
        json!({"field": "nothing_like_it", "after": 1}),
    ] {
        let route = rest(
            &env,
            "POST",
            &format!("/v1/automation/rules/{event_rule}/preview"),
            &env.owner_cookie,
            None,
            Some(json!({"ticketId": ticket_id, "exampleEvent": example})),
        )
        .await;
        let args = json!({"ruleId": event_rule, "ticketId": ticket_id, "exampleEvent": example});
        if route.status.is_success() {
            assert_eq!(
                mcp_ok(&env, &owner, "automation_rule_preview", args).await,
                route.body,
                "{example}"
            );
        } else {
            assert_eq!(
                mcp_err(&env, &owner, "automation_rule_preview", args).await,
                route_code(&route),
                "{example}"
            );
        }
    }
    // Without it nothing changes; with a malformed one the tool refuses before the rule is read.
    let plain = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{event_rule}/preview"),
        &env.owner_cookie,
        None,
        Some(json!({"ticketId": ticket_id})),
    )
    .await;
    assert_eq!(
        mcp_ok(
            &env,
            &owner,
            "automation_rule_preview",
            json!({"ruleId": event_rule, "ticketId": ticket_id})
        )
        .await,
        plain.body
    );
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_preview",
            json!({"ruleId": event_rule, "ticketId": ticket_id, "exampleEvent": {"before": 1}})
        )
        .await,
        "invalid_arguments"
    );

    // Run history: two runs of a manual rule, the window of the route and of the tool give the same ids.
    let manual = active_rule(&env, &owner, &project, "Manual").await;
    for n in 0..2 {
        mcp_ok(&env, &owner, "automation_rule_run", json!({"ruleId": manual, "ticketIds": [ticket_id], "inputs": {"note": format!("run {n}")}, "requestId": uuid::Uuid::new_v4().to_string()})).await;
    }
    let ids = |body: &serde_json::Value| -> Vec<String> {
        body["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect()
    };
    for (query, tool_args, expected) in [
        ("", json!({}), 2),
        (
            "from=2000-01-01T00:00:00Z&to=2100-01-01T00:00:00Z",
            json!({"from": "2000-01-01T00:00:00Z", "to": "2100-01-01T00:00:00Z"}),
            2,
        ),
        (
            "from=2100-01-01T00:00:00Z",
            json!({"from": "2100-01-01T00:00:00Z"}),
            0,
        ),
        (
            "to=2000-01-01T00:00:00Z",
            json!({"to": "2000-01-01T00:00:00Z"}),
            0,
        ),
        (
            "from=2000-01-01T09:00:00%2B09:00",
            json!({"from": "2000-01-01T09:00:00+09:00"}),
            2,
        ),
    ] {
        let route = rest(
            &env,
            "GET",
            &format!("/v1/automation/rules/{manual}/runs?{query}"),
            &env.owner_cookie,
            None,
            None,
        )
        .await;
        let mut args = tool_args;
        args["ruleId"] = json!(manual);
        let by_tool = mcp_ok(&env, &owner, "automation_rule_runs", args).await;
        assert_eq!(ids(&by_tool), ids(&route.body), "{query}");
        assert_eq!(ids(&by_tool).len(), expected, "{query}");
    }
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_runs",
            json!({"ruleId": manual, "from": "yesterday"})
        )
        .await,
        "invalid_arguments"
    );
}

async fn rule_state(env: &Env, rule: &str) -> String {
    sqlx::query_scalar("SELECT state FROM penfii.automation_rules WHERE id = $1")
        .bind(rule.parse::<uuid::Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_a_rule_by_tool_does_what_the_route_does_and_is_a_destructive_tool(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Delete").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project, "title": "T"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let by_route = active_rule(&env, &owner, &project, "Deleted by route").await;
    let by_tool = active_rule(&env, &owner, &project, "Deleted by tool").await;
    for rule in [&by_route, &by_tool] {
        mcp_ok(&env, &owner, "automation_rule_run", json!({"ruleId": rule, "ticketIds": [ticket], "inputs": {"note": "n"}, "requestId": uuid::Uuid::new_v4().to_string()})).await;
    }

    // A person who may not manage the rule gets not_found, and the standard policy refuses before the rule is read.
    let plain = token_for(
        &env,
        &add_member(&env, "plain@penfii.test", "MEMBER").await,
        SCOPES,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &plain,
            "automation_rule_delete",
            json!({"ruleId": by_tool})
        )
        .await,
        "not_found"
    );
    set_policy(&env, true, false, false).await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_delete",
            json!({"ruleId": by_tool})
        )
        .await,
        "policy_denied"
    );
    assert_eq!(
        rule_state(&env, &by_tool).await,
        "ACTIVE",
        "refused calls delete nothing"
    );
    set_policy(&env, true, true, true).await;

    let http = rest(
        &env,
        "DELETE",
        &format!("/v1/automation/rules/{by_route}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(http.status.as_u16(), 204, "{:?}", http.body);
    let done = mcp_ok(
        &env,
        &owner,
        "automation_rule_delete",
        json!({"ruleId": by_tool}),
    )
    .await;
    assert_eq!(done["deleted"], true);

    // The same effects: state, no trigger left, queued runs canceled for the same reason, the same audit row.
    let effects = |rule: String| {
        let pool = env.pool.clone();
        async move {
            let id: uuid::Uuid = rule.parse().unwrap();
            let row: (String, bool, bool) = sqlx::query_as("SELECT state, trigger_kind IS NULL, deleted_at IS NOT NULL FROM penfii.automation_rules WHERE id = $1").bind(id).fetch_one(&pool).await.unwrap();
            let runs: Vec<String> = sqlx::query_scalar("SELECT state || ':' || coalesce(state_reason, '-') FROM penfii.automation_runs WHERE rule_id = $1 ORDER BY id").bind(id).fetch_all(&pool).await.unwrap();
            let audit: Vec<String> = sqlx::query_scalar("SELECT action_code || ':' || outcome_code || ':' || actor_user_id::text FROM penfii.audit_entries WHERE target_id = $1 AND action_code NOT LIKE 'mcp.%' AND action_code <> 'automation.rule_created' ORDER BY occurred_at, id").bind(id).fetch_all(&pool).await.unwrap();
            (row, runs, audit)
        }
    };
    let (route_effects, tool_effects) = (
        effects(by_route.clone()).await,
        effects(by_tool.clone()).await,
    );
    assert_eq!(route_effects, tool_effects);
    assert_eq!(tool_effects.0, ("DELETED".to_string(), true, true));
    assert_eq!(tool_effects.1, vec!["CANCELED:rule_deleted".to_string()]);
    assert!(
        tool_effects
            .2
            .contains(&format!("automation.rule_deleted:OK:{}", env.owner_id)),
        "{:?}",
        tool_effects.2
    );
    assert_eq!(mcp_audit_rows(&env, "automation_rule_delete").await, 1);

    // Gone from the lists and not found again, on both.
    let listed = mcp_ok(
        &env,
        &owner,
        "automation_rule_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    assert!(listed["rules"].as_array().unwrap().is_empty(), "{listed}");
    let again = rest(
        &env,
        "DELETE",
        &format!("/v1/automation/rules/{by_route}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_delete",
            json!({"ruleId": by_tool})
        )
        .await,
        route_code(&again)
    );

    // project:manage is needed.
    let other = active_rule(&env, &owner, &project, "Other").await;
    let writer = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read project:read project:write",
    )
    .await;
    let denied = modern_call(
        &env.app,
        &writer,
        "automation_rule_delete",
        json!({"ruleId": other}),
    )
    .await;
    assert_eq!(error_code(&denied), "insufficient_scope");
    assert_eq!(rule_state(&env, &other).await, "ACTIVE");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn versions_restore_and_duplicate_are_the_routes(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Versions").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    // Two published versions: activate, change the button label in the draft, activate again.
    let make_two_versions = |name: &'static str| {
        let (env, owner, project) = (&env, owner.clone(), project.clone());
        async move {
            let rule = active_rule(env, &owner, &project, name).await;
            let read = mcp_ok(env, &owner, "automation_rule_get", json!({"ruleId": rule})).await;
            let mut draft = read["draft"].clone();
            draft["trigger"]["buttonLabel"] = json!("Second label");
            let updated = mcp_ok(env, &owner, "automation_rule_update", json!({"ruleId": rule, "definition": draft, "expectedDraftRevision": read["draftRevision"]})).await;
            assert_eq!(updated["draft"]["trigger"]["buttonLabel"], "Second label");
            let validation = mcp_ok(
                env,
                &owner,
                "automation_rule_validate",
                json!({"ruleId": rule}),
            )
            .await;
            let active = mcp_ok(
                env,
                &owner,
                "automation_rule_activate",
                json!({"ruleId": rule, "confirmScopeHash": validation["scopeHash"]}),
            )
            .await;
            assert_eq!(active["activeVersionNo"], 2, "{active}");
            rule
        }
    };
    let by_route = make_two_versions("Restored by route").await;
    let by_tool = make_two_versions("Restored by tool").await;

    // The list: the same versions, newest first, on the same rule.
    let http = rest(
        &env,
        "GET",
        &format!("/v1/automation/rules/{by_tool}/versions"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let tool = mcp_ok(
        &env,
        &owner,
        "automation_rule_versions",
        json!({"ruleId": by_tool}),
    )
    .await;
    assert_eq!(tool, http.body);
    let numbers: Vec<_> = tool["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["versionNo"].clone())
        .collect();
    assert_eq!(numbers, vec![json!(2), json!(1)]);

    // Restoring version 1: the draft is the old definition, the active version is untouched.
    let first = tool["versions"][1]["definition"].clone();
    let by_http = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_route}/versions/1/restore"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(by_http.status.is_success(), "{:?}", by_http.body);
    let by_mcp = mcp_ok(
        &env,
        &owner,
        "automation_rule_version_restore",
        json!({"ruleId": by_tool, "versionNo": 1}),
    )
    .await;
    for answer in [&by_http.body, &by_mcp] {
        assert_eq!(
            answer["draft"]["trigger"]["buttonLabel"],
            first["trigger"]["buttonLabel"]
        );
        assert_eq!(
            answer["activeVersionNo"], 2,
            "restoring changes only the draft"
        );
        assert_eq!(answer["state"], "ACTIVE");
        assert_eq!(answer["hasUnpublishedChanges"], true);
    }
    for field in [
        "draft",
        "draftRevision",
        "activeVersionNo",
        "state",
        "hasUnpublishedChanges",
    ] {
        assert_eq!(by_http.body[field], by_mcp[field], "{field}");
    }
    // Unknown version: not_found on both, and the draft stays.
    let missing = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_route}/versions/9/restore"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_version_restore",
            json!({"ruleId": by_tool, "versionNo": 9})
        )
        .await,
        route_code(&missing)
    );
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_version_restore",
            json!({"ruleId": by_tool, "versionNo": 0})
        )
        .await,
        "not_found"
    );

    // Duplicate: the route and the tool make the same kind of copy; calling twice makes two.
    let copy_http = rest(
        &env,
        "POST",
        &format!("/v1/automation/rules/{by_tool}/duplicate"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(copy_http.status.as_u16(), 201, "{:?}", copy_http.body);
    let copy = mcp_ok(
        &env,
        &owner,
        "automation_rule_duplicate",
        json!({"ruleId": by_tool}),
    )
    .await;
    for field in [
        "name",
        "state",
        "description",
        "ownerUserId",
        "scopeKind",
        "projectId",
        "draft",
        "approval",
        "activeVersion",
    ] {
        assert_eq!(copy[field], copy_http.body[field], "{field}");
    }
    assert_eq!(copy["name"], "Restored by tool (copy)");
    assert_eq!(copy["state"], "DRAFT");
    assert_ne!(copy["id"], copy_http.body["id"], "two copies");
    assert_eq!(
        copy["draft"], by_mcp["draft"],
        "the copy is of the draft, not of the active version"
    );
    let copies: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_rules WHERE name = 'Restored by tool (copy)'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(copies, 2);
    let created: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'automation.rule_created' AND target_id = ANY($1)")
        .bind(vec![copy["id"].as_str().unwrap().parse::<uuid::Uuid>().unwrap(), copy_http.body["id"].as_str().unwrap().parse().unwrap()])
        .fetch_one(&env.pool).await.unwrap();
    assert_eq!(created, 2);

    // A retry with the same key returns the copy that was made, a new key makes another, and a key used for
    // another rule is refused. (The route has no key, so it is not part of this comparison.)
    let first = mcp_ok(
        &env,
        &owner,
        "automation_rule_duplicate",
        json!({"ruleId": by_tool, "idempotencyKey": "dup-1"}),
    )
    .await;
    let again = mcp_ok(
        &env,
        &owner,
        "automation_rule_duplicate",
        json!({"ruleId": by_tool, "idempotencyKey": "dup-1"}),
    )
    .await;
    assert_eq!(first, again, "the same answer");
    let copies: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_rules WHERE name = 'Restored by tool (copy)'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(copies, 3, "one more copy, not two");
    let other = mcp_ok(
        &env,
        &owner,
        "automation_rule_duplicate",
        json!({"ruleId": by_tool, "idempotencyKey": "dup-2"}),
    )
    .await;
    assert_ne!(other["id"], first["id"]);
    let copies: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_rules WHERE name = 'Restored by tool (copy)'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(copies, 4);
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_rule_duplicate",
            json!({"ruleId": by_route, "idempotencyKey": "dup-1"})
        )
        .await,
        "idempotency_conflict"
    );
    let created: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'automation.rule_created' AND target_id = $1")
        .bind(first["id"].as_str().unwrap().parse::<uuid::Uuid>().unwrap()).fetch_one(&env.pool).await.unwrap();
    assert_eq!(created, 1, "a replay writes no second audit row");

    // A person who may not manage the rule sees none of it; reading needs only project:read, writing project:write.
    let plain = token_for(
        &env,
        &add_member(&env, "plain@penfii.test", "MEMBER").await,
        SCOPES,
    )
    .await;
    for (tool, args) in [
        ("automation_rule_versions", json!({"ruleId": by_tool})),
        (
            "automation_rule_version_restore",
            json!({"ruleId": by_tool, "versionNo": 1}),
        ),
        ("automation_rule_duplicate", json!({"ruleId": by_tool})),
    ] {
        assert_eq!(
            mcp_err(&env, &plain, tool, args).await,
            "not_found",
            "{tool}"
        );
    }
    let reader = token_for(&env, &env.owner_cookie, "workspace:read project:read").await;
    mcp_ok(
        &env,
        &reader,
        "automation_rule_versions",
        json!({"ruleId": by_tool}),
    )
    .await;
    for (tool, args) in [
        (
            "automation_rule_version_restore",
            json!({"ruleId": by_tool, "versionNo": 1}),
        ),
        ("automation_rule_duplicate", json!({"ruleId": by_tool})),
    ] {
        let denied = modern_call(&env.app, &reader, tool, args).await;
        assert_eq!(error_code(&denied), "insufficient_scope", "{tool}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn manual_rules_are_listed_for_anyone_who_may_run_them_and_owner_candidates_are_the_routes(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = new_project(&env, "Manual").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let manual = active_rule(&env, &owner, &project, "Escalate button").await;
    let editor_cookie = add_member(&env, "editor@penfii.test", "MEMBER").await;
    let editor_id = user_id(&env, "editor@penfii.test").await;
    let _ = add_member(&env, "plain@penfii.test", "MEMBER").await;
    let plain_id = user_id(&env, "plain@penfii.test").await;
    let granted = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{editor_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "EDITOR"})),
    )
    .await;
    assert!(granted.status.is_success(), "{:?}", granted.body);
    let editor = token_for(&env, &editor_cookie, SCOPES).await;

    // The editor cannot see the rule in the list of rules they manage, but the manual-rule list shows it, as the route does.
    let listed = mcp_ok(
        &env,
        &editor,
        "automation_rule_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    assert!(listed["rules"].as_array().unwrap().is_empty());
    for (cookie, token, who) in [
        (&env.owner_cookie, &owner, "manager"),
        (&editor_cookie, &editor, "editor"),
    ] {
        let route = rest(
            &env,
            "GET",
            &format!("/v1/projects/{project}/automation/manual-rules"),
            cookie,
            None,
            None,
        )
        .await;
        let tool = mcp_ok(
            &env,
            token,
            "automation_manual_rules",
            json!({"projectId": project}),
        )
        .await;
        assert_eq!(tool, route.body, "{who}");
        let rules = tool["rules"].as_array().unwrap();
        assert_eq!(rules.len(), 1, "{who}: {tool}");
        assert_eq!(rules[0]["ruleId"], manual);
        assert_eq!(rules[0]["buttonLabel"], "Escalate");
    }
    // And the editor can run it with what the list says it asks for.
    let ticket = mcp_ok(
        &env,
        &editor,
        "ticket_create",
        json!({"projectId": project, "title": "T"}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let accepted = mcp_ok(
        &env,
        &editor,
        "automation_rule_run",
        json!({"ruleId": manual, "ticketIds": [ticket], "inputs": {"note": "from the editor"}}),
    )
    .await;
    assert_eq!(accepted["runIds"].as_array().unwrap().len(), 1);
    // A Workspace member with no access to the Project and a person of another Workspace: whatever the route
    // answers (an empty list, a refusal), the tool answers the same.
    let nobody_cookie = add_member(&env, "outside@penfii.test", "MEMBER").await;
    let nobody = token_for(&env, &nobody_cookie, SCOPES).await;
    let stranger = token_for(&env, &env.outsider_cookie, SCOPES).await;
    for (cookie, token, who) in [
        (&nobody_cookie, &nobody, "member without access"),
        (&env.outsider_cookie, &stranger, "another Workspace"),
    ] {
        let route = rest(
            &env,
            "GET",
            &format!("/v1/projects/{project}/automation/manual-rules"),
            cookie,
            None,
            None,
        )
        .await;
        if route.status.is_success() {
            assert_eq!(
                mcp_ok(
                    &env,
                    token,
                    "automation_manual_rules",
                    json!({"projectId": project})
                )
                .await,
                route.body,
                "{who}"
            );
        } else {
            assert_eq!(
                mcp_err(
                    &env,
                    token,
                    "automation_manual_rules",
                    json!({"projectId": project})
                )
                .await,
                route_code(&route),
                "{who}"
            );
        }
    }
    let route = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project}/automation/manual-rules"),
        &env.outsider_cookie,
        None,
        None,
    )
    .await;
    assert!(
        !route.status.is_success(),
        "a person of another Workspace is refused: {:?}",
        route.body
    );

    // Owner candidates: the same people for a Project and for the Workspace, with and without a filter.
    for (query, args) in [
        (
            format!("projectId={project}"),
            json!({"projectId": project}),
        ),
        (String::new(), json!({})),
        (
            format!("projectId={project}&q=editor"),
            json!({"projectId": project, "q": "editor"}),
        ),
        ("q=%25".to_string(), json!({"q": "%"})),
    ] {
        let route = rest(
            &env,
            "GET",
            &format!(
                "/v1/workspaces/{}/automation/owner-candidates?{query}",
                env.workspace_id
            ),
            &env.owner_cookie,
            None,
            None,
        )
        .await;
        let mut tool_args = args;
        tool_args["workspaceId"] = json!(env.workspace_id);
        let tool = mcp_ok(&env, &owner, "automation_owner_candidates", tool_args).await;
        assert_eq!(tool, route.body, "{query}");
    }
    let ids = |v: &serde_json::Value| -> Vec<String> {
        v["people"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap().to_string())
            .collect()
    };
    let for_project = mcp_ok(
        &env,
        &owner,
        "automation_owner_candidates",
        json!({"workspaceId": env.workspace_id, "projectId": project}),
    )
    .await;
    assert!(ids(&for_project).contains(&env.owner_id.to_string()));
    assert!(
        !ids(&for_project).contains(&editor_id.to_string()),
        "an editor cannot manage rules: {for_project}"
    );
    assert!(!ids(&for_project).contains(&plain_id.to_string()));
    // Whoever may not manage rules here is refused like the route refuses them.
    let route = rest(
        &env,
        "GET",
        &format!(
            "/v1/workspaces/{}/automation/owner-candidates?projectId={project}",
            env.workspace_id
        ),
        &editor_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &editor,
            "automation_owner_candidates",
            json!({"workspaceId": env.workspace_id, "projectId": project})
        )
        .await,
        route_code(&route)
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rule_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Keys").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let count = |name: &'static str| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.automation_rules WHERE name = $1 AND state <> 'DELETED'")
                .bind(name)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let created_audit = |id: &serde_json::Value| {
        let (pool, id) = (
            env.pool.clone(),
            id.as_str().unwrap().parse::<uuid::Uuid>().unwrap(),
        );
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.audit_entries WHERE target_id = $1 AND action_code = 'automation.rule_created'")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    // From a definition, and from a template: the same key twice gives the same answer and one rule.
    for (name, extra) in [
        ("Keyed blank", json!({})),
        (
            "Keyed template",
            json!({"templateId": "comment_when_done", "templateInputs": {}}),
        ),
    ] {
        let mut args = json!({"workspaceId": env.workspace_id, "projectId": project, "name": name, "idempotencyKey": format!("key-{name}")});
        for (k, v) in extra.as_object().unwrap() {
            args[k] = v.clone();
        }
        let first = mcp_ok(&env, &owner, "automation_rule_create", args.clone()).await;
        let again = mcp_ok(&env, &owner, "automation_rule_create", args.clone()).await;
        assert_eq!(first, again, "{name}: the same answer");
        assert_eq!(count(name).await, 1, "{name}: one rule");
        assert_eq!(
            created_audit(&first["id"]).await,
            1,
            "{name}: one audit row"
        );
        // The same key with another request is refused and makes nothing.
        let mut other = args.clone();
        other["description"] = json!("another request");
        assert_eq!(
            mcp_err(&env, &owner, "automation_rule_create", other).await,
            "idempotency_conflict",
            "{name}"
        );
        assert_eq!(count(name).await, 1);
        // Another key makes another rule; no key twice makes two.
        let mut fresh = args.clone();
        fresh["idempotencyKey"] = json!(format!("second-{name}"));
        let second = mcp_ok(&env, &owner, "automation_rule_create", fresh).await;
        assert_ne!(second["id"], first["id"]);
        assert_eq!(count(name).await, 2);
        args.as_object_mut().unwrap().remove("idempotencyKey");
        mcp_ok(&env, &owner, "automation_rule_create", args.clone()).await;
        mcp_ok(&env, &owner, "automation_rule_create", args).await;
        assert_eq!(
            count(name).await,
            4,
            "{name}: without a key every call makes a rule"
        );
    }
    // A person who may not manage the rules is refused with a key as without one, and keeps no receipt.
    let plain = token_for(
        &env,
        &add_member(&env, "plain@penfii.test", "MEMBER").await,
        SCOPES,
    )
    .await;
    let args = json!({"workspaceId": env.workspace_id, "projectId": project, "name": "Keyed refused", "idempotencyKey": "refused-key"});
    assert_eq!(
        mcp_err(&env, &plain, "automation_rule_create", args).await,
        "not_found"
    );
    assert_eq!(count("Keyed refused").await, 0);
    // The route is unchanged: no key, a repeat makes another rule.
    for _ in 0..2 {
        let made = rest(&env, "POST", "/v1/automation/rules", &env.owner_cookie, None, Some(json!({"workspaceId": env.workspace_id, "scopeKind": "PROJECT", "projectId": project, "name": "Route rule"}))).await;
        assert!(made.status.is_success(), "{:?}", made.body);
    }
    assert_eq!(count("Route rule").await, 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn workspace_runs_and_a_retry_are_the_routes(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Runs").await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ticket = mcp_ok(
        &env,
        &owner,
        "ticket_create",
        json!({"projectId": project, "title": "Run on me"}),
    )
    .await;
    let manual = active_rule(&env, &owner, &project, "Manual runs").await;
    let mut runs = Vec::new();
    for n in 0..2 {
        let run = mcp_ok(&env, &owner, "automation_rule_run", json!({"ruleId": manual, "ticketIds": [ticket["id"]], "inputs": {"note": format!("run {n}")}, "requestId": uuid::Uuid::new_v4().to_string()})).await;
        runs.push(run);
    }
    let run_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM penfii.automation_runs WHERE rule_id = $1 ORDER BY created_at, id",
    )
    .bind(manual.parse::<uuid::Uuid>().unwrap())
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert!(!run_ids.is_empty());

    // The Workspace's run history: the route's answer, with and without a filter.
    for (query, args) in [
        (String::new(), json!({})),
        (format!("ruleId={manual}"), json!({"ruleId": manual})),
        ("state=FAILED".to_string(), json!({"state": "FAILED"})),
        ("limit=1".to_string(), json!({"limit": 1})),
    ] {
        let route = rest(
            &env,
            "GET",
            &format!(
                "/v1/workspaces/{}/automation/runs?{query}",
                env.workspace_id
            ),
            &env.owner_cookie,
            None,
            None,
        )
        .await;
        assert!(route.status.is_success(), "{query}: {:?}", route.body);
        let mut tool_args = args;
        tool_args["workspaceId"] = json!(env.workspace_id);
        assert_eq!(
            mcp_ok(&env, &owner, "automation_workspace_runs", tool_args).await,
            route.body,
            "{query}"
        );
    }
    // Someone who may not manage rules sees what the route shows them.
    let plain_cookie = add_member(&env, "runs-plain@penfii.test", "MEMBER").await;
    let plain = token_for(&env, &plain_cookie, SCOPES).await;
    let route = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{}/automation/runs", env.workspace_id),
        &plain_cookie,
        None,
        None,
    )
    .await;
    let tool = crate::mcp_oauth::modern_call(
        &env.app,
        &plain,
        "automation_workspace_runs",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    if route.status.is_success() {
        assert_eq!(crate::mcp_oauth::structured(&tool), &route.body);
    } else {
        assert_eq!(crate::mcp_oauth::error_code(&tool), route_code(&route));
    }

    // Retry: a run that did not fail is refused alike; a failed one is queued again alike (two twin runs).
    let (by_route, by_tool) = (&run_ids[0], run_ids.last().unwrap());
    let refused = rest(
        &env,
        "POST",
        &format!("/v1/automation/runs/{by_route}/retry"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    if !refused.status.is_success() {
        assert_eq!(
            mcp_err(
                &env,
                &owner,
                "automation_run_retry",
                json!({"runId": by_tool})
            )
            .await,
            route_code(&refused)
        );
    }
    let unknown = uuid::Uuid::new_v4();
    let gone = rest(
        &env,
        "POST",
        &format!("/v1/automation/runs/{unknown}/retry"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "automation_run_retry",
            json!({"runId": unknown})
        )
        .await,
        route_code(&gone)
    );
    // A test database: make two runs failed the way a failing action leaves them, then retry one by each interface.
    sqlx::query("UPDATE penfii.automation_runs SET state = 'FAILED', state_reason = 'test', finished_at = now() WHERE rule_id = $1 AND id::text = ANY($2)")
        .bind(manual.parse::<uuid::Uuid>().unwrap())
        .bind(vec![by_route.clone(), by_tool.clone()])
        .execute(&env.pool)
        .await
        .unwrap();
    let route = rest(
        &env,
        "POST",
        &format!("/v1/automation/runs/{by_route}/retry"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(
        route.status.is_success(),
        "a failed run is retryable: {:?}",
        route.body
    );
    if route.status.is_success() {
        let tool = mcp_ok(
            &env,
            &owner,
            "automation_run_retry",
            json!({"runId": by_tool}),
        )
        .await;
        assert_eq!(tool["state"], route.body["state"]);
        let states: Vec<String> = sqlx::query_scalar(
            "SELECT state FROM penfii.automation_runs WHERE id::text = ANY($1) ORDER BY id::text",
        )
        .bind(vec![by_route.clone(), by_tool.clone()])
        .fetch_all(&env.pool)
        .await
        .unwrap();
        assert_eq!(states[0], states[1], "both runs were queued again");
    } else {
        assert_eq!(
            mcp_err(
                &env,
                &owner,
                "automation_run_retry",
                json!({"runId": by_tool})
            )
            .await,
            route_code(&route)
        );
    }
    // Someone who may not manage the rule: refused alike.
    let route = rest(
        &env,
        "POST",
        &format!("/v1/automation/runs/{by_route}/retry"),
        &plain_cookie,
        None,
        None,
    )
    .await;
    assert!(!route.status.is_success());
    assert_eq!(
        mcp_err(
            &env,
            &plain,
            "automation_run_retry",
            json!({"runId": by_route})
        )
        .await,
        route_code(&route)
    );
}
