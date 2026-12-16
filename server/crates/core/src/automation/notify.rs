//! Telling the people who care that a rule stopped. The notice is a domain event; the Inbox consumer turns it into
//! one item per recipient, asking the shared visibility service again for each (so a person who can no longer see the
//! project gets nothing).

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::definition::{self, FailureNotify};
use crate::error::CoreError;
use crate::events::{EventRow, NewEvent, emit};

pub const KIND: &str = "automation.rule_suspended";
/// A message to one person from a rule's notify_user action.
pub const NOTICE_KIND: &str = "automation.notice";

pub(crate) async fn rule_stopped(
    conn: &mut PgConnection,
    rule_id: Uuid,
    reason: &str,
) -> Result<(), CoreError> {
    let row = sqlx::query(
        "SELECT r.workspace_id, r.name, r.owner_user_id, r.project_id, v.definition, a.approver_user_id, a.approved_scope
         FROM penfii.automation_rules r
         LEFT JOIN penfii.automation_rule_versions v ON v.id=r.active_version_id
         LEFT JOIN penfii.automation_approvals a ON a.id=r.approval_id
         WHERE r.id=$1",
    )
    .bind(rule_id)
    .fetch_one(&mut *conn)
    .await?;
    let notify = row
        .try_get::<Option<Value>, _>("definition")?
        .and_then(|d| definition::parse(&d).ok())
        .map(|d| d.settings.failure_notify)
        .unwrap_or_default();
    let owner: Uuid = row.try_get("owner_user_id")?;
    let approver: Option<Uuid> = row.try_get("approver_user_id")?;
    let recipients: Vec<Uuid> = match notify {
        FailureNotify::None => return Ok(()),
        FailureNotify::Owner => vec![owner],
        FailureNotify::OwnerAndApprover => std::iter::once(owner)
            .chain(approver.filter(|a| *a != owner))
            .collect(),
    };
    // The item is about a project: the rule's own, or the first one of a workspace rule's approved scope.
    let scope: definition::Scope = row
        .try_get::<Option<Value>, _>("approved_scope")?
        .and_then(|s| serde_json::from_value(s).ok())
        .unwrap_or_default();
    let project: Option<Uuid> = row.try_get("project_id")?;
    let Some(project) = project.or_else(|| scope.project_ids.first().copied()) else {
        return Ok(());
    };
    let workspace: Uuid = row.try_get("workspace_id")?;
    emit(
        conn,
        NewEvent {
            workspace_id: workspace,
            target_kind: "AUTOMATION_RULE",
            target_id: rule_id,
            target_version: None,
            kind: KIND,
            actor_user_id: None,
            command_id: Uuid::new_v4(),
            facts: json!({"ruleId": rule_id, "ruleName": row.try_get::<String, _>("name")?, "reason": reason,
                "projectId": project, "recipientIds": recipients}),
            security_context: json!({"projectId": project.to_string()}),
        },
    )
    .await?;
    Ok(())
}

/// The Inbox side: who gets an item for this event.
pub(crate) fn candidates(
    event: &EventRow,
) -> (
    Option<crate::notify::Subject>,
    Vec<crate::notify::Candidate>,
) {
    let project = event
        .facts
        .get("projectId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    let Some(project) = project else {
        return (None, Vec::new());
    };
    let ids: Vec<Uuid> = event
        .facts
        .get("recipientIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().and_then(|s| Uuid::parse_str(s).ok()))
                .collect()
        })
        .unwrap_or_default();
    let params = json!({"ruleId": event.target_id, "ruleName": event.facts["ruleName"], "reason": event.facts["reason"], "projectId": project});
    let list = ids
        .into_iter()
        .map(|recipient| crate::notify::Candidate {
            subject: None,
            recipient,
            kind: KIND,
            logical_key: format!("automation:{}:{}", event.target_id, event.event_id),
            params: params.clone(),
        })
        .collect();
    (Some(crate::notify::Subject::Project(project)), list)
}

/// The notify_user action: one event, delivered by the Inbox consumer, which asks the shared visibility service
/// whether the recipient may see the ticket. A person who cannot gets nothing, so the notice never discloses it.
pub(crate) async fn notice(
    conn: &mut PgConnection,
    approver: Uuid,
    ticket_id: Uuid,
    recipient: Uuid,
    text: &str,
    idem: &str,
) -> Result<(), CoreError> {
    // PFI-119: the gate before the first permission read; the notice is written for the approver, who must still read the
    // Ticket it is about (the text was built from it at the start of the run).
    crate::platform::step_gate(&mut *conn).await?;
    if crate::platform::in_automation_step()
        && !crate::visibility::tickets(&mut *conn, approver, &[ticket_id])
            .await?
            .contains(&ticket_id)
    {
        return Err(CoreError::NotFound);
    }
    let (workspace_id, project_id): (Uuid, Uuid) = sqlx::query_as(
        "SELECT workspace_id, project_id FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL",
    )
    .bind(ticket_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    crate::platform::step_guard(&mut *conn).await?;
    emit(
        conn,
        NewEvent {
            workspace_id,
            target_kind: "TICKET",
            target_id: ticket_id,
            target_version: None,
            kind: NOTICE_KIND,
            actor_user_id: None,
            command_id: Uuid::new_v4(),
            facts: json!({"recipientId": recipient, "projectId": project_id, "text": text, "key": idem}),
            security_context: json!({"projectId": project_id.to_string()}),
        },
    )
    .await?;
    Ok(())
}

pub(crate) fn notice_candidates(
    event: &EventRow,
) -> (
    Option<crate::notify::Subject>,
    Vec<crate::notify::Candidate>,
) {
    let recipient = event
        .facts
        .get("recipientId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    let Some(recipient) = recipient else {
        return (None, Vec::new());
    };
    let key = event.facts.get("key").and_then(Value::as_str).unwrap_or("");
    (
        Some(crate::notify::Subject::Ticket(event.target_id)),
        vec![crate::notify::Candidate {
            subject: None,
            recipient,
            kind: NOTICE_KIND,
            logical_key: format!("automation-notice:{key}"),
            params: json!({"text": event.facts["text"]}),
        }],
    )
}
