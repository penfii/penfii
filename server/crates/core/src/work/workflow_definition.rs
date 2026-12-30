//! A Project's workflow definition: mode and transitions, an admin's private draft of it, its
//! validation with an impact report, and applying it (design `docs/design/workflow.md` §9).
//!
//! States stay instant commands in `states.rs`. The draft holds the mode and the transitions only;
//! it is never applied as it is, apply validates it again under the Workflow's row lock.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use penfii_contracts::WorkflowState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::automation_hooks::hooks;
use super::transition_rules::{
    MAX_TRANSITIONS, Rule, TransitionDef, check_rules_shape, load_transitions,
};
use crate::error::CoreError;
use crate::project_role::{project_role, require_project_admin, require_project_role};

/// What an admin edits: the mode and every transition, in order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftBody {
    pub mode: String,
    pub transitions: Vec<DraftTransition>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftTransition {
    /// The id of the transition this edits; absent for a new one. Kept ids keep Automation bindings.
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub from_status_id: Option<Uuid>,
    pub to_status_id: Uuid,
    #[serde(default)]
    pub type_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    pub hierarchy_kinds: Option<Vec<String>>,
    #[serde(default)]
    pub rules: Vec<Rule>,
    /// What a read returns. The order of the list is the order that is stored, so it is accepted and not used:
    /// a definition read with GET can be sent back as it is.
    #[serde(default, skip_serializing)]
    pub position: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub base_version: i64,
    pub body: DraftBody,
    pub updated_at: DateTime<Utc>,
}

/// The definition as the editor and MCP read it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub project_id: Uuid,
    pub version: i64,
    pub mode: String,
    pub states: Vec<WorkflowState>,
    pub transitions: Vec<TransitionDef>,
    pub can_manage: bool,
    /// The caller's own draft (admins only).
    pub draft: Option<Draft>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub code: &'static str,
    pub message: String,
    pub transition_index: Option<usize>,
    pub rule_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StateImpact {
    pub id: Uuid,
    pub name: String,
    pub tickets: i64,
    pub paths_out_before: usize,
    pub paths_out_after: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Impact {
    pub added: usize,
    pub removed: usize,
    pub changed: usize,
    pub states: Vec<StateImpact>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationReport {
    pub version: i64,
    pub valid: bool,
    pub errors: Vec<Issue>,
    pub warnings: Vec<Warning>,
    pub impact: Impact,
}

async fn workflow_row(
    conn: &mut PgConnection,
    project_id: Uuid,
    lock: bool,
) -> Result<(i64, String), CoreError> {
    let lock = if lock { " FOR UPDATE" } else { "" };
    let row = sqlx::query(&format!(
        "SELECT version,mode FROM penfii.workflows WHERE project_id=$1{lock}"
    ))
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok((row.try_get("version")?, row.try_get("mode")?))
}

async fn active_states(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<Vec<WorkflowState>, CoreError> {
    let rows = sqlx::query_as::<_, super::states::StateRow>("SELECT id,project_id,name,category,position,is_initial,wip_limit FROM penfii.workflow_statuses WHERE project_id=$1 AND retired_at IS NULL ORDER BY position,id")
        .bind(project_id)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.into_iter().map(super::states::state).collect())
}

async fn load_draft(
    conn: &mut PgConnection,
    project_id: Uuid,
    author: Uuid,
) -> Result<Option<Draft>, CoreError> {
    let Some(row) = sqlx::query("SELECT base_version,body,updated_at FROM penfii.workflow_drafts WHERE project_id=$1 AND author_id=$2")
        .bind(project_id)
        .bind(author)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(None);
    };
    let body: Value = row.try_get("body")?;
    // A draft that no longer parses (a rule kind that was removed) is dropped rather than shown.
    let Ok(body) = serde_json::from_value::<DraftBody>(body) else {
        return Ok(None);
    };
    Ok(Some(Draft {
        base_version: row.try_get("base_version")?,
        body,
        updated_at: row.try_get("updated_at")?,
    }))
}

/// The definition for a person who can read the Project. Only an admin sees the rules' details and
/// their own draft; everyone else sees names and paths.
pub async fn definition(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
) -> Result<Definition, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (_, role) = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let admin = crate::project_role::can_manage(&role);
    // An archived Project takes no change of its workflow: the admin still reads the rules and the draft, but `can_manage`
    // is false, as the Board's `canManageWorkflow` is.
    let writable = crate::project_role::project_takes_writes(&mut tx, project_id).await?;
    let (version, mode) = workflow_row(&mut tx, project_id, false).await?;
    let states = active_states(&mut tx, project_id).await?;
    let mut transitions = load_transitions(&mut tx, project_id).await?;
    if !admin {
        for t in &mut transitions {
            t.rules.clear();
        }
    }
    let draft = if admin {
        load_draft(&mut tx, project_id, actor_id).await?
    } else {
        None
    };
    tx.commit().await?;
    Ok(Definition {
        project_id,
        version,
        mode,
        states,
        transitions,
        can_manage: admin && writable,
        draft,
    })
}

const INVALID_MODE: &str = "mode must be FLEXIBLE or CONTROLLED";

fn known_mode(mode: &str) -> bool {
    matches!(mode, "FLEXIBLE" | "CONTROLLED")
}

fn check_body_size(body: &DraftBody) -> Result<(), CoreError> {
    if body.transitions.len() > MAX_TRANSITIONS {
        return Err(CoreError::validation(format!(
            "at most {MAX_TRANSITIONS} transitions"
        )));
    }
    Ok(())
}

/// Saves the caller's draft on top of `base_version`. It is stored as it is (it may be unfinished);
/// only its size and shape are limited.
pub async fn save_draft(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    base_version: i64,
    body: DraftBody,
) -> Result<Draft, CoreError> {
    check_body_size(&body)?;
    let mut tx = pool.begin().await?;
    require_project_admin(&mut tx, project_id, actor_id).await?;
    let _ = workflow_row(&mut tx, project_id, false).await?;
    // A draft may be unfinished, but not of a shape the contract cannot answer back (PFI-312).
    if !known_mode(&body.mode) {
        return Err(CoreError::rule("invalid_mode", INVALID_MODE));
    }
    let value = serde_json::to_value(&body).map_err(|e| CoreError::Internal(e.to_string()))?;
    let row = sqlx::query("INSERT INTO penfii.workflow_drafts(project_id,author_id,base_version,body) VALUES($1,$2,$3,$4) ON CONFLICT (project_id,author_id) DO UPDATE SET base_version=EXCLUDED.base_version, body=EXCLUDED.body, updated_at=now() RETURNING updated_at")
        .bind(project_id).bind(actor_id).bind(base_version).bind(value)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| match &e {
            sqlx::Error::Database(db) if db.code().as_deref() == Some("23514") => CoreError::validation("the draft is too large"),
            _ => e.into(),
        })?;
    let updated_at = row.try_get("updated_at")?;
    tx.commit().await?;
    Ok(Draft {
        base_version,
        body,
        updated_at,
    })
}

pub async fn delete_draft(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    require_project_admin(&mut tx, project_id, actor_id).await?;
    sqlx::query("DELETE FROM penfii.workflow_drafts WHERE project_id=$1 AND author_id=$2")
        .bind(project_id)
        .bind(actor_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

fn issue(
    code: &'static str,
    message: impl Into<String>,
    transition: Option<usize>,
    rule: Option<usize>,
) -> Issue {
    Issue {
        code,
        message: message.into(),
        transition_index: transition,
        rule_index: rule,
    }
}

/// Transitions that leave State `from` itself (not the all-states ones): what restricts it in Flexible.
fn specific_out(transitions: &[(Option<Uuid>, Uuid)], from: Uuid) -> usize {
    transitions.iter().filter(|(f, _)| *f == Some(from)).count()
}

/// How many distinct States a Ticket in `from` can be moved to along a listed transition.
fn paths_out(transitions: &[(Option<Uuid>, Uuid)], from: Uuid) -> usize {
    let mut targets: HashSet<Uuid> = transitions
        .iter()
        .filter(|(f, t)| *f == Some(from) || (f.is_none() && *t != from))
        .map(|(_, t)| *t)
        .collect();
    targets.remove(&from);
    targets.len()
}

/// Checks a body against the live Project and reports what applying it would change.
async fn evaluate(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    workspace_id: Uuid,
    version: i64,
    current_mode: &str,
    body: &DraftBody,
) -> Result<ValidationReport, CoreError> {
    let states = active_states(conn, project_id).await?;
    let state_ids: HashSet<Uuid> = states.iter().map(|s| s.id).collect();
    let existing = load_transitions(conn, project_id).await?;
    let existing_by_id: HashMap<Uuid, &TransitionDef> =
        existing.iter().map(|t| (t.id, t)).collect();
    let mut errors: Vec<Issue> = Vec::new();
    if !known_mode(&body.mode) {
        errors.push(issue("invalid_mode", INVALID_MODE, None, None));
    }
    if body.transitions.len() > MAX_TRANSITIONS {
        errors.push(issue(
            "too_many_transitions",
            format!("at most {MAX_TRANSITIONS} transitions"),
            None,
            None,
        ));
    }
    let type_ids: HashSet<Uuid> = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM penfii.ticket_types WHERE project_id=$1 AND retired_at IS NULL",
    )
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .collect();
    let mut user_ids: Vec<Uuid> = Vec::new();
    for t in &body.transitions {
        for r in &t.rules {
            if let Rule::Users { user_ids: ids } = r {
                user_ids.extend(ids);
            }
        }
    }
    let known_users: HashSet<Uuid> = if user_ids.is_empty() {
        HashSet::new()
    } else {
        sqlx::query_scalar::<_, Uuid>("SELECT user_id FROM penfii.workspace_members WHERE workspace_id=$1 AND state='ACTIVE' AND user_id=ANY($2)")
            .bind(workspace_id).bind(&user_ids).fetch_all(&mut *conn).await?.into_iter().collect()
    };
    let mut names: HashSet<String> = HashSet::new();
    let mut ids: HashSet<Uuid> = HashSet::new();
    for (i, t) in body.transitions.iter().enumerate() {
        let at = Some(i);
        let name = t.name.trim();
        if name.is_empty() || name.chars().count() > 80 {
            errors.push(issue(
                "invalid_name",
                "a transition name has 1 to 80 characters",
                at,
                None,
            ));
        } else if !names.insert(name.to_lowercase()) {
            errors.push(issue(
                "duplicate_name",
                format!("the name {name} is used twice"),
                at,
                None,
            ));
        }
        if let Some(id) = t.id {
            if !existing_by_id.contains_key(&id) {
                errors.push(issue("unknown_transition", "this transition is not in the workflow (it was removed or belongs to another project)", at, None));
            }
            if !ids.insert(id) {
                errors.push(issue(
                    "duplicate_id",
                    "the same transition appears twice",
                    at,
                    None,
                ));
            }
        }
        if t.from_status_id.is_some_and(|f| !state_ids.contains(&f))
            || !state_ids.contains(&t.to_status_id)
        {
            errors.push(issue(
                "unknown_state",
                "a transition refers to a state that is not in this workflow",
                at,
                None,
            ));
        }
        if t.from_status_id == Some(t.to_status_id) {
            errors.push(issue(
                "same_state",
                "a transition leads from a state to another one",
                at,
                None,
            ));
        }
        if let Some(kinds) = &t.hierarchy_kinds
            && (kinds.is_empty()
                || kinds
                    .iter()
                    .any(|k| !matches!(k.as_str(), "EPIC" | "TASK" | "SUBTASK")))
        {
            errors.push(issue(
                "invalid_hierarchy",
                "hierarchyKinds are EPIC, TASK or SUBTASK, or unset for all",
                at,
                None,
            ));
        }
        if let Some(types) = &t.type_ids
            && (types.is_empty() || types.iter().any(|ty| !type_ids.contains(ty)))
        {
            errors.push(issue(
                "unknown_type",
                "typeIds must be active ticket types of this project, or unset for all",
                at,
                None,
            ));
        }
        for found in check_rules_shape(&t.rules) {
            errors.push(issue(found.code, found.message, at, found.rule_index));
        }
        for (ri, rule) in t.rules.iter().enumerate() {
            match rule {
                Rule::Users { user_ids } if user_ids.iter().any(|u| !known_users.contains(u)) => {
                    errors.push(issue(
                        "unknown_user",
                        "a listed user is not an active member of the workspace",
                        at,
                        Some(ri),
                    ));
                }
                Rule::WasInState { status_id, .. } if !state_ids.contains(status_id) => {
                    errors.push(issue(
                        "unknown_state",
                        "the rule refers to a state that is not in this workflow",
                        at,
                        Some(ri),
                    ));
                }
                _ => {}
            }
        }
    }

    // Impact, from the live data.
    let before: Vec<(Option<Uuid>, Uuid)> = existing
        .iter()
        .map(|t| (t.from_status_id, t.to_status_id))
        .collect();
    let after: Vec<(Option<Uuid>, Uuid)> = body
        .transitions
        .iter()
        .map(|t| (t.from_status_id, t.to_status_id))
        .collect();
    let counts: HashMap<Uuid, i64> = sqlx::query("SELECT status_id,count(*) AS n FROM penfii.tickets WHERE project_id=$1 AND purged_at IS NULL GROUP BY status_id")
        .bind(project_id).fetch_all(&mut *conn).await?
        .iter().map(|r| Ok((r.try_get("status_id")?, r.try_get("n")?))).collect::<Result<_, sqlx::Error>>()?;
    let state_impacts: Vec<StateImpact> = states
        .iter()
        .map(|s| StateImpact {
            id: s.id,
            name: s.name.clone(),
            tickets: counts.get(&s.id).copied().unwrap_or(0),
            paths_out_before: paths_out(&before, s.id),
            paths_out_after: paths_out(&after, s.id),
        })
        .collect();
    let kept: HashSet<Uuid> = body.transitions.iter().filter_map(|t| t.id).collect();
    let removed: Vec<&TransitionDef> = existing.iter().filter(|t| !kept.contains(&t.id)).collect();
    let added = body
        .transitions
        .iter()
        .filter(|t| t.id.is_none_or(|id| !existing_by_id.contains_key(&id)))
        .count();
    let changed = body
        .transitions
        .iter()
        .filter(|t| {
            t.id.and_then(|id| existing_by_id.get(&id))
                .is_some_and(|old| {
                    old.name != t.name.trim()
                        || old.from_status_id != t.from_status_id
                        || old.to_status_id != t.to_status_id
                        || old.type_ids != t.type_ids
                        || old.hierarchy_kinds != t.hierarchy_kinds
                        || old.rules != t.rules
                })
        })
        .count();

    let mut warnings: Vec<Warning> = Vec::new();
    let strict_after = body.mode == "CONTROLLED";
    let names_of = |pred: &dyn Fn(&StateImpact) -> bool| -> Vec<Value> {
        state_impacts
            .iter()
            .filter(|s| pred(s))
            .map(|s| json!({"id": s.id, "name": s.name, "tickets": s.tickets}))
            .collect()
    };
    if strict_after {
        let stuck = names_of(&|s| s.paths_out_after == 0 && s.tickets > 0);
        if current_mode != "CONTROLLED" {
            warnings.push(Warning {
                code: "mode_tightened",
                message: "Controlled mode allows only the transitions listed here".into(),
                details: json!({}),
            });
        }
        if !stuck.is_empty() {
            warnings.push(Warning {
                code: "states_without_exit",
                message: "tickets in these states can no longer be moved out".into(),
                details: json!({"states": stuck}),
            });
        }
    } else {
        // Flexible: a State with a transition of its own is limited to those; one without moves freely.
        let before_restricted =
            |id: Uuid| current_mode == "CONTROLLED" || specific_out(&before, id) > 0;
        let after_restricted = |id: Uuid| specific_out(&after, id) > 0;
        let by = |pred: &dyn Fn(Uuid) -> bool| -> Vec<Value> {
            state_impacts
                .iter()
                .filter(|s| pred(s.id))
                .map(|s| json!({"id": s.id, "name": s.name, "tickets": s.tickets}))
                .collect()
        };
        let freed = by(&|id| before_restricted(id) && !after_restricted(id));
        let limited = by(&|id| !before_restricted(id) && after_restricted(id));
        if current_mode == "CONTROLLED" {
            warnings.push(Warning {
                code: "mode_loosened",
                message: "states without a transition of their own move freely again".into(),
                details: json!({"states": freed}),
            });
        } else if !freed.is_empty() {
            warnings.push(Warning {
                code: "restriction_removed",
                message: "a state that was limited to its transitions now moves freely".into(),
                details: json!({"states": freed}),
            });
        }
        if !limited.is_empty() {
            warnings.push(Warning {
                code: "restriction_added",
                message: "a state that moved freely is now limited to its transitions".into(),
                details: json!({"states": limited}),
            });
        }
    }
    if !removed.is_empty() {
        warnings.push(Warning { code: "transitions_removed", message: "these transitions will be deleted".into(),
            details: json!({"transitions": removed.iter().map(|t| json!({"id": t.id, "name": t.name})).collect::<Vec<_>>()}) });
        let removed_ids: Vec<Uuid> = removed.iter().map(|t| t.id).collect();
        let bound = hooks()
            .rules_for_transitions(conn, project_id, actor_id, &removed_ids)
            .await?;
        if !bound.is_empty() {
            warnings.push(Warning { code: "automation_rules_bound", message: "automation rules are bound to transitions that will be deleted".into(),
                details: json!({"rules": bound.iter().map(|b| json!({"ruleId": b.rule_id, "name": b.name, "transitionId": b.transition_id})).collect::<Vec<_>>()}) });
        }
    }
    Ok(ValidationReport {
        version,
        valid: errors.is_empty(),
        errors,
        warnings,
        impact: Impact {
            added,
            removed: removed.len(),
            changed,
            states: state_impacts,
        },
    })
}

/// Checks `body` against the live workflow and reports what applying it would change. Writes nothing.
pub async fn validate(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    body: DraftBody,
) -> Result<ValidationReport, CoreError> {
    check_body_size(&body)?;
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    require_project_admin(&mut tx, project_id, actor_id).await?;
    let (workspace_id, _) = project_role(&mut tx, project_id, actor_id).await?;
    let (version, mode) = workflow_row(&mut tx, project_id, false).await?;
    let report = evaluate(
        &mut tx,
        actor_id,
        project_id,
        workspace_id,
        version,
        &mode,
        &body,
    )
    .await?;
    tx.rollback().await?;
    Ok(report)
}

/// Replaces the Project's mode and transitions by `body`, if `expected_version` is still the
/// Workflow's version, the body is valid and every warning it raises is acknowledged. Unchanged
/// transitions keep their ids. Returns the new definition.
pub async fn apply(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    expected_version: i64,
    body: DraftBody,
    acknowledged: &[String],
) -> Result<Definition, CoreError> {
    check_body_size(&body)?;
    let mut tx = pool.begin().await?;
    require_project_admin(&mut tx, project_id, actor_id).await?;
    let (workspace_id, _) = project_role(&mut tx, project_id, actor_id).await?;
    let (current, mode) = workflow_row(&mut tx, project_id, true).await?;
    if current != expected_version {
        drop(tx);
        // The latest definition comes with the conflict so the editor can compare without a second request.
        let latest = definition(pool, project_id, actor_id).await?;
        let mut extra = serde_json::Map::new();
        extra.insert("currentVersion".into(), json!(current));
        extra.insert(
            "current".into(),
            serde_json::to_value(&latest).map_err(|e| CoreError::Internal(e.to_string()))?,
        );
        return Err(CoreError::conflict_extra(
            "workflow_version_conflict",
            "workflow version conflict",
            extra,
        ));
    }
    let report = evaluate(
        &mut tx,
        actor_id,
        project_id,
        workspace_id,
        current,
        &mode,
        &body,
    )
    .await?;
    if !report.valid {
        let mut extra = serde_json::Map::new();
        extra.insert(
            "errors".into(),
            serde_json::to_value(&report.errors).unwrap_or_default(),
        );
        return Err(CoreError::rule_extra(
            "workflow_invalid",
            "the workflow definition is not valid",
            extra,
        ));
    }
    let open: Vec<&Warning> = report
        .warnings
        .iter()
        .filter(|w| !acknowledged.iter().any(|a| a == w.code))
        .collect();
    if !open.is_empty() {
        let mut extra = serde_json::Map::new();
        extra.insert(
            "warnings".into(),
            serde_json::to_value(&open).unwrap_or_default(),
        );
        return Err(CoreError::conflict_extra(
            "workflow_warnings_unacknowledged",
            "acknowledge the warnings to apply",
            extra,
        ));
    }
    let existing = load_transitions(&mut tx, project_id).await?;
    let kept: HashSet<Uuid> = body.transitions.iter().filter_map(|t| t.id).collect();
    let removed: Vec<Uuid> = existing
        .iter()
        .filter(|t| !kept.contains(&t.id))
        .map(|t| t.id)
        .collect();
    if !removed.is_empty() {
        hooks()
            .transitions_removed(&mut tx, project_id, &removed)
            .await?;
        sqlx::query("DELETE FROM penfii.workflow_transitions WHERE project_id=$1 AND id=ANY($2)")
            .bind(project_id)
            .bind(&removed)
            .execute(&mut *tx)
            .await?;
    }
    // Names are unique per project: park the kept ones first so a swap of two names cannot collide.
    sqlx::query("UPDATE penfii.workflow_transitions SET name=id::text WHERE project_id=$1")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    for (position, t) in body.transitions.iter().enumerate() {
        let rules =
            serde_json::to_value(&t.rules).map_err(|e| CoreError::Internal(e.to_string()))?;
        let position = i32::try_from(position).unwrap_or(i32::MAX);
        match t.id {
            Some(id) => {
                sqlx::query("UPDATE penfii.workflow_transitions SET name=$3,from_status_id=$4,to_status_id=$5,type_ids=$6,hierarchy_kinds=$7,rules=$8,position=$9,updated_at=now() WHERE project_id=$1 AND id=$2")
                    .bind(project_id).bind(id).bind(t.name.trim()).bind(t.from_status_id).bind(t.to_status_id).bind(&t.type_ids).bind(&t.hierarchy_kinds).bind(rules).bind(position)
                    .execute(&mut *tx).await?;
            }
            None => {
                sqlx::query("INSERT INTO penfii.workflow_transitions(id,project_id,name,from_status_id,to_status_id,type_ids,hierarchy_kinds,rules,position) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)")
                    .bind(Uuid::new_v4()).bind(project_id).bind(t.name.trim()).bind(t.from_status_id).bind(t.to_status_id).bind(&t.type_ids).bind(&t.hierarchy_kinds).bind(rules).bind(position)
                    .execute(&mut *tx).await?;
            }
        }
    }
    let version: i64 = sqlx::query_scalar("UPDATE penfii.workflows SET version=version+1,mode=$2,updated_at=now(),updated_by=$3 WHERE project_id=$1 RETURNING version")
        .bind(project_id).bind(&body.mode).bind(actor_id).fetch_one(&mut *tx).await?;
    sqlx::query("DELETE FROM penfii.workflow_drafts WHERE project_id=$1 AND author_id=$2")
        .bind(project_id)
        .bind(actor_id)
        .execute(&mut *tx)
        .await?;
    let facts = json!({
        "projectId": project_id, "version": version, "mode": body.mode,
        "transitionsAdded": report.impact.added, "transitionsRemoved": report.impact.removed, "transitionsChanged": report.impact.changed,
    });
    crate::events::emit_simple(
        &mut tx,
        workspace_id,
        "PROJECT",
        project_id,
        "project.workflow_changed",
        Some(actor_id),
        facts.clone(),
    )
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor_id),
        "project.workflow_changed",
        "PROJECT",
        project_id,
        facts,
    )
    .await?;
    tx.commit().await?;
    definition(pool, project_id, actor_id).await
}
