//! What a person can do with a Ticket's State right now: the paths from its current State, whether
//! each is open to them, and what each asks for. A read-only dry run of the rules in
//! `transition_rules`; the command re-checks everything, so a stale answer only fails there.

use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::tickets::{check_system_rules, load_live_ticket};
use super::transition::TransitionError;
use super::transition_rules::{
    TransitionDef, has_value, load_transitions, requested_inputs, resolve_path, restrict_allows,
};
use crate::error::CoreError;
use crate::project_role::require_ticket_editor;
use penfii_contracts::Ticket;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InputState {
    pub field: String,
    pub has_value: bool,
    /// The Ticket's own value, for pre-filling. A description is not echoed (`hasValue` says enough).
    pub current: Option<Value>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransitionOption {
    /// `None`: a free move (Flexible, no registered path).
    pub transition_id: Option<Uuid>,
    pub name: Option<String>,
    pub to_status_id: Uuid,
    pub allowed: bool,
    pub blocked: Option<Blocked>,
    pub inputs: Vec<InputState>,
    pub reason_required: bool,
    pub comment_required: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransitionOptions {
    pub from_status_id: Uuid,
    pub mode: String,
    pub workflow_version: i64,
    pub ticket_revision_no: i64,
    pub options: Vec<TransitionOption>,
}

fn current_value(ticket: &Ticket, field: &str) -> Option<Value> {
    match field {
        "assignee" => ticket.assignee_id.map(|v| json!(v)),
        "priority" => ticket.priority.as_ref().map(|v| json!(v)),
        "dueOn" => ticket.due_on.map(|v| json!(v)),
        "labels" if !ticket.labels.is_empty() => Some(json!(
            ticket.labels.iter().map(|l| l.id).collect::<Vec<_>>()
        )),
        "type" => ticket.ticket_type.as_ref().map(|t| json!(t.id)),
        _ => None,
    }
}

fn blocked(error: CoreError) -> Result<Blocked, CoreError> {
    match error {
        CoreError::Conflict { code, message, .. }
        | CoreError::Rule { code, message, .. }
        | CoreError::Denied { code, message, .. } => Ok(Blocked {
            code: code.into(),
            message,
        }),
        other => Err(other),
    }
}

/// The options to `to_status_id`, or to every other active State when it is `None` (States with no
/// path are left out then; a named target with no path answers with one blocked option).
pub async fn transition_options(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    to_status_id: Option<Uuid>,
) -> Result<TransitionOptions, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let ticket = load_live_ticket(&mut tx, ticket_id, false).await?;
    require_ticket_editor(&mut tx, ticket.project_id, ticket.channel_id, actor_id).await?;
    let workflow = sqlx::query("SELECT mode,version FROM penfii.workflows WHERE project_id=$1")
        .bind(ticket.project_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(CoreError::NotFound)?;
    let mode: String = workflow.try_get("mode")?;
    let version: i64 = workflow.try_get("version")?;
    let transitions = load_transitions(&mut tx, ticket.project_id).await?;
    let states: Vec<(Uuid, String)> = sqlx::query(
        "SELECT id,category FROM penfii.workflow_statuses WHERE project_id=$1 AND retired_at IS NULL AND id<>$2 ORDER BY position,id",
    )
    .bind(ticket.project_id)
    .bind(ticket.status_id)
    .fetch_all(&mut *tx)
    .await?
    .iter()
    .map(|r| Ok((r.try_get("id")?, r.try_get("category")?)))
    .collect::<Result<_, sqlx::Error>>()?;
    if let Some(target) = to_status_id
        && !states.iter().any(|(id, _)| *id == target)
    {
        return Err(CoreError::validation(
            "status must be active in this project workflow",
        ));
    }
    let mut options = Vec::new();
    for (target, category) in states
        .iter()
        .filter(|(id, _)| to_status_id.is_none_or(|t| t == *id))
    {
        let mut paths: Vec<Option<TransitionDef>> = Vec::new();
        let mut refused = None;
        match resolve_path(&ticket, *target, &mode, version, &transitions, None) {
            Ok(resolution) => paths.push(resolution.transition),
            Err(TransitionError::SelectionRequired { candidates }) => {
                for candidate in candidates {
                    if let Some(def) = transitions.iter().find(|t| t.id == candidate.id) {
                        paths.push(Some(def.clone()));
                    }
                }
            }
            Err(error) => refused = Some(CoreError::from(error)),
        }
        if let Some(error) = refused {
            if to_status_id.is_some() {
                options.push(TransitionOption {
                    transition_id: None,
                    name: None,
                    to_status_id: *target,
                    allowed: false,
                    blocked: Some(blocked(error)?),
                    inputs: Vec::new(),
                    reason_required: false,
                    comment_required: false,
                });
            }
            continue;
        }
        for path in paths {
            let mut block = None;
            let (mut inputs, mut reason_required, mut comment_required) =
                (Vec::new(), false, false);
            if let Some(def) = &path {
                if !restrict_allows(&mut tx, actor_id, &ticket, &def.rules).await? {
                    block = Some(blocked(
                        TransitionError::Forbidden(super::transition::TransitionRef {
                            id: def.id,
                            name: def.name.clone(),
                        })
                        .into(),
                    )?);
                }
                let (fields, reason, comment) = requested_inputs(&def.rules);
                reason_required = reason;
                comment_required = comment;
                inputs = fields
                    .into_iter()
                    .map(|field| InputState {
                        has_value: has_value(&ticket, &field),
                        current: current_value(&ticket, &field),
                        field,
                    })
                    .collect();
            }
            if block.is_none()
                && let Err(error) = check_system_rules(&mut tx, &ticket, category, false).await
            {
                block = Some(blocked(error)?);
            }
            options.push(TransitionOption {
                transition_id: path.as_ref().map(|d| d.id),
                name: path.as_ref().map(|d| d.name.clone()),
                to_status_id: *target,
                allowed: block.is_none(),
                blocked: block,
                inputs,
                reason_required,
                comment_required,
            });
        }
    }
    tx.rollback().await?;
    Ok(TransitionOptions {
        from_status_id: ticket.status_id,
        mode,
        workflow_version: version,
        ticket_revision_no: ticket.revision_no,
        options,
    })
}
