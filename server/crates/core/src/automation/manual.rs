//! Manual triggers: a person runs a rule from a ticket or a project. The rule still runs as its approver with its
//! approved scope; the caller only needs to be allowed to *start* it and to read each target themselves, so a manual
//! run never shows or touches what the caller could not.

use penfii_contracts::{
    AutomationManualRule, AutomationManualRuns, AutomationRunsAccepted, RunAutomationRuleRequest,
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::definition::{self, ManualTarget, RunnableBy, Trigger, ValueType};
use crate::error::CoreError;
use crate::project_role;

async fn may_run(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    workspace: Uuid,
    project: Uuid,
    by: RunnableBy,
) -> Result<bool, CoreError> {
    Ok(match by {
        RunnableBy::Editor => project_role::require_project_role(conn, project, actor, true)
            .await
            .is_ok(),
        RunnableBy::Admin => {
            super::rules::can_manage_project_rules(conn, actor, workspace, project).await?
        }
    })
}

fn value_type_ok(t: ValueType, v: &Value) -> bool {
    match t {
        ValueType::Text | ValueType::User | ValueType::Date | ValueType::TicketRef => v.is_string(),
        ValueType::Number => v.is_number(),
        ValueType::List => v.is_array(),
    }
}

/// Active manual rules whose scope includes `project_id`, that `actor` may run there.
pub async fn list_manual(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
) -> Result<AutomationManualRuns, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    // A Project the person cannot read is answered as one that does not exist.
    let (workspace, _) =
        project_role::require_project_role(&mut conn, project_id, actor, false).await?;
    let rows = sqlx::query(
        "SELECT r.id, r.name, v.definition FROM penfii.automation_rules r
         JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         WHERE r.workspace_id=$1 AND r.state='ACTIVE' AND r.trigger_kind='MANUAL'
           AND (r.project_id=$2 OR (r.scope_kind='WORKSPACE' AND v.definition #> '{scope,projectIds}' @> to_jsonb($2::text)))
         ORDER BY r.name",
    )
    .bind(workspace)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut rules = Vec::new();
    for row in rows {
        let Ok(def) = definition::parse(&row.try_get::<Value, _>("definition")?) else {
            continue;
        };
        let Trigger::Manual {
            button_label,
            target_kind,
            runnable_by,
            variables,
            max_targets,
        } = &def.trigger
        else {
            continue;
        };
        if !may_run(&mut conn, actor, workspace, project_id, *runnable_by).await? {
            continue;
        }
        let name: String = row.try_get("name")?;
        rules.push(AutomationManualRule {
            rule_id: row.try_get("id")?,
            button_label: button_label.clone().unwrap_or_else(|| name.clone()),
            name,
            target_kind: match target_kind {
                ManualTarget::Ticket => "TICKET",
                ManualTarget::Project => "PROJECT",
            }
            .into(),
            variables: variables
                .iter()
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
                .collect(),
            max_targets: i64::from(*max_targets),
        });
    }
    Ok(AutomationManualRuns { rules })
}

pub async fn run_manual(
    pool: &PgPool,
    actor: Uuid,
    rule_id: Uuid,
    request: RunAutomationRuleRequest,
) -> Result<AutomationRunsAccepted, CoreError> {
    let row = sqlx::query(
        "SELECT r.workspace_id, r.state, r.trigger_kind, r.active_version_id, r.approval_id, v.definition, a.approved_scope
         FROM penfii.automation_rules r
         LEFT JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         LEFT JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.id=$1",
    )
    .bind(rule_id)
    .fetch_optional(pool)
    .await?
    .ok_or(CoreError::NotFound)?;
    let workspace: Uuid = row.try_get("workspace_id")?;
    let state: String = row.try_get("state")?;
    let trigger: Option<String> = row.try_get("trigger_kind")?;
    if state != "ACTIVE" || trigger.as_deref() != Some("MANUAL") {
        return Err(CoreError::conflict(
            "not_runnable",
            "the rule is not an active manual rule",
        ));
    }
    let def = definition::parse(&row.try_get::<Value, _>("definition")?)
        .map_err(|_| CoreError::conflict("not_runnable", "the rule's version is not readable"))?;
    let Trigger::Manual {
        target_kind,
        runnable_by,
        variables,
        max_targets,
        ..
    } = &def.trigger
    else {
        return Err(CoreError::conflict(
            "not_runnable",
            "the rule is not a manual rule",
        ));
    };
    let scope: definition::Scope =
        serde_json::from_value(row.try_get("approved_scope")?).unwrap_or_default();
    let version: Uuid = row.try_get("active_version_id")?;
    let approval: Uuid = row.try_get("approval_id")?;

    // The inputs the rule asks for, checked before anything is queued.
    for v in variables {
        match request.inputs.get(&v.name).filter(|x| !x.is_null()) {
            None if v.required => {
                return Err(CoreError::rule_extra(
                    "input_required",
                    format!("{} is required", v.name),
                    json!({"field": v.name})
                        .as_object()
                        .cloned()
                        .unwrap_or_default(),
                ));
            }
            Some(x) if !value_type_ok(v.value_type, x) => {
                return Err(CoreError::validation(format!(
                    "{} has the wrong type",
                    v.name
                )));
            }
            _ => {}
        }
    }
    if request
        .inputs
        .keys()
        .any(|k| !variables.iter().any(|v| &v.name == k))
    {
        return Err(CoreError::validation(
            "an input is not one this rule asks for",
        ));
    }

    // (project, ticket) targets, each one readable by the caller and inside the approved scope.
    let mut conn = pool.acquire().await?;
    let mut targets: Vec<(Uuid, Option<Uuid>)> = Vec::new();
    match target_kind {
        ManualTarget::Ticket => {
            let mut ids = request.ticket_ids.clone();
            ids.sort();
            ids.dedup();
            if ids.is_empty() {
                return Err(CoreError::validation("choose at least one ticket"));
            }
            if ids.len() as u32 > *max_targets {
                return Err(CoreError::rule_extra(
                    "too_many_targets",
                    format!("this rule runs on at most {max_targets} tickets at once"),
                    json!({"max": max_targets})
                        .as_object()
                        .cloned()
                        .unwrap_or_default(),
                ));
            }
            for id in ids {
                let ticket = crate::work::get_ticket(pool, actor, id).await?;
                if !scope.project_ids.contains(&ticket.project_id) {
                    return Err(CoreError::NotFound);
                }
                targets.push((ticket.project_id, Some(id)));
            }
        }
        ManualTarget::Project => {
            let project = request
                .project_id
                .ok_or_else(|| CoreError::validation("projectId is required"))?;
            project_role::require_project_role(&mut conn, project, actor, false).await?;
            if !scope.project_ids.contains(&project) {
                return Err(CoreError::NotFound);
            }
            targets.push((project, None));
        }
    }
    for (project, _) in &targets {
        if !may_run(&mut conn, actor, workspace, *project, *runnable_by).await? {
            return Err(CoreError::forbidden("you may not run this rule here"));
        }
    }
    drop(conn);

    // All of them or none: after a failure halfway the same click must not leave some targets to be run twice.
    let mut tx = pool.begin().await?;
    let mut run_ids = Vec::new();
    for (project, ticket) in targets {
        let key = format!(
            "manual:{}:{}",
            request.request_id,
            ticket.map(|t| t.to_string()).unwrap_or_default()
        );
        let id = Uuid::new_v4();
        let inserted = sqlx::query(
            "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,approval_id,trigger_kind,dedupe_key,trigger_actor_user_id,
                 target_ticket_id,target_project_id,ordering_key,context)
             VALUES($1,$2,$3,$4,$5,'MANUAL',$6,$7,$8,$9,$10,$11)
             ON CONFLICT (rule_id, dedupe_key) DO NOTHING",
        )
        .bind(id)
        .bind(workspace)
        .bind(rule_id)
        .bind(version)
        .bind(approval)
        .bind(&key)
        .bind(actor)
        .bind(ticket)
        .bind(project)
        .bind(ticket.map(|t| format!("{rule_id}:{t}")))
        .bind(json!({"inputs": request.inputs}))
        .execute(&mut *tx)
        .await?;
        let run: Uuid = if inserted.rows_affected() > 0 {
            id
        } else {
            sqlx::query_scalar(
                "SELECT id FROM penfii.automation_runs WHERE rule_id=$1 AND dedupe_key=$2",
            )
            .bind(rule_id)
            .bind(&key)
            .fetch_one(&mut *tx)
            .await?
        };
        run_ids.push(run);
    }
    tx.commit().await?;
    super::schedule::run_soon();
    Ok(AutomationRunsAccepted { run_ids })
}
