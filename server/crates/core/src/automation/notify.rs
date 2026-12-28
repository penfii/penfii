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
    target_channel: Option<Uuid>,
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
    // A rule stopped by a closed channel names it, but only to a recipient who may read it: the name is decided here, once
    // per recipient, and travels with the event as the list of those who may be told.
    let mut facts = json!({"ruleId": rule_id, "ruleName": row.try_get::<String, _>("name")?, "reason": reason,
        "projectId": project, "recipientIds": recipients});
    if let Some(channel) = target_channel {
        let mut named = Vec::new();
        for recipient in &recipients {
            if crate::visibility::channels(&mut *conn, *recipient, &[channel])
                .await?
                .contains(&channel)
            {
                named.push(*recipient);
            }
        }
        let name: Option<String> =
            sqlx::query_scalar("SELECT name FROM penfii.channels WHERE id=$1")
                .bind(channel)
                .fetch_optional(&mut *conn)
                .await?;
        facts["targetChannelId"] = json!(channel);
        facts["targetChannelName"] = json!(name);
        facts["targetNamedFor"] = json!(named);
    }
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
            facts,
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
    let named: Vec<&str> = event
        .facts
        .get("targetNamedFor")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let list = ids
        .into_iter()
        .map(|recipient| {
            let mut params = json!({"ruleId": event.target_id, "ruleName": event.facts["ruleName"], "reason": event.facts["reason"], "projectId": project});
            if event.facts.get("targetChannelId").is_some() {
                params["targetKind"] = json!("CHANNEL");
                params["targetId"] = event.facts["targetChannelId"].clone();
                // The name only for a recipient who may read the channel; the reason still says what stopped the rule.
                if named.contains(&recipient.to_string().as_str()) {
                    params["targetName"] = event.facts["targetChannelName"].clone();
                }
            }
            crate::notify::Candidate {
                subject: None,
                recipient,
                kind: KIND,
                logical_key: format!("automation:{}:{}", event.target_id, event.event_id),
                params,
            }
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
    sources: &[Uuid],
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
    // Held until the notice is in: an erasure of one of the Tickets the text was built from waits and then removes it,
    // and one that is already done leaves nothing to send.
    let sources: std::collections::BTreeSet<Uuid> = sources.iter().copied().collect();
    let sources: Vec<Uuid> = sources.into_iter().collect();
    let held: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.tickets WHERE id = ANY($1) AND purged_at IS NULL ORDER BY id FOR SHARE",
    )
    .bind(&sources)
    .fetch_all(&mut *conn)
    .await?;
    if held.len() != sources.len() {
        return Err(CoreError::NotFound);
    }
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
            facts: json!({"recipientId": recipient, "projectId": project_id, "text": text, "key": idem,
                "sources": sources}),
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
