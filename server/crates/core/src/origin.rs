//! Where a change came from, when it did not come from the web app.
//!
//! An MCP tool call runs Core commands as the connected person, so the rows those commands write
//! (Ticket revisions, Activity, domain events, audit entries) carry that person as the actor, as
//! they would for the web. What tells them apart is the command id: inside an MCP call every row
//! records the call's id (`mcp_call_log.id`) as its `command_id`, and an audit entry also says
//! `via: "mcp"` with the grant and client in its data. Outside one, a command keeps the fresh id
//! it made for itself.
//!
//! The link is exact: a row has the id of the one call whose transaction wrote it. Each Ticket of
//! a bulk change, each of several concurrent calls, and a retry that writes again each get the call
//! that wrote them; a failed command commits nothing, and an idempotent replay writes nothing, so
//! neither can be credited to a call. Only ids are stored, never a token or a payload.

use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

/// The MCP call a command runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpCall {
    /// `mcp_call_log.id` of the call, written before the call ends.
    pub call_id: Uuid,
    pub grant_id: Uuid,
    pub client_pk: Uuid,
    /// The app's name as authentication read it, which history rows keep (PFI-356).
    pub client_name: Arc<str>,
}

tokio::task_local! {
    static MCP_CALL: McpCall;
}

/// Runs `work` as part of `call`: every command it runs records the call as its origin.
pub async fn within_mcp_call<F: Future>(call: McpCall, work: F) -> F::Output {
    MCP_CALL.scope(call, work).await
}

/// The MCP call the current task runs in, if any.
pub fn mcp_call() -> Option<McpCall> {
    MCP_CALL.try_with(Clone::clone).ok()
}

/// The `via` a history row records: the name of the AI app whose MCP call writes it, as it is now. Stored with the row
/// because the call log expires and an app can rename itself.
pub fn via() -> Option<String> {
    MCP_CALL.try_with(|call| call.client_name.to_string()).ok()
}

/// The automation run a command runs in (PFI-070). Core commands run as the rule's approver, so every
/// permission and workflow check applies to the approver's current rights; what the rows record is the
/// workspace's logical "Penfii Automation" actor, with the approver as initiator and the rule and run named.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationCall {
    pub rule_id: Uuid,
    pub run_id: Uuid,
    pub version_no: i32,
    /// The person whose current permissions the command is checked against.
    pub approver_id: Uuid,
    /// The workspace's `AUTOMATION` actor: the author and recorded actor of the rows.
    pub actor_user_id: Uuid,
    /// Who caused the event the rule reacted to (none for a schedule).
    pub triggered_by: Option<Uuid>,
    /// How many automation hops led here: 0 for a run caused by a person.
    pub depth: i32,
    /// The rules that led to this run, outermost first, this rule last.
    pub lineage: Vec<Uuid>,
}

tokio::task_local! {
    static AUTOMATION: AutomationCall;
}

/// Runs `work` as part of an automation run: rows written by commands record the logical actor.
pub async fn within_automation<F: Future>(call: AutomationCall, work: F) -> F::Output {
    AUTOMATION.scope(call, work).await
}

/// The automation run the current task runs in, if any.
pub fn automation_call() -> Option<AutomationCall> {
    AUTOMATION.try_with(Clone::clone).ok()
}

/// Who a row records for a command that checked `actor`: `(actor_kind, actor_user_id, initiated_by_user_id)`.
/// Inside an automation run, the command's actor is the approver and the row names the logical actor instead.
pub fn recorded_actor(actor: Uuid) -> (&'static str, Uuid, Uuid) {
    match automation_call() {
        Some(call) if call.approver_id == actor => {
            ("AUTOMATION", call.actor_user_id, call.approver_id)
        }
        _ => ("USER", actor, actor),
    }
}

/// Event facts plus, inside an automation run, where the change came from (`automationRuleId`, ...).
pub fn event_facts(mut facts: Value) -> Value {
    let Some(call) = automation_call() else {
        return facts;
    };
    if let Value::Object(map) = &mut facts {
        for (key, value) in [
            ("automationRuleId", json!(call.rule_id)),
            ("automationRunId", json!(call.run_id)),
            ("automationVersion", json!(call.version_no)),
            ("automationDepth", json!(call.depth)),
            ("automationLineage", json!(call.lineage)),
            ("triggeredByUserId", json!(call.triggered_by)),
        ] {
            map.entry(key).or_insert(value);
        }
    }
    facts
}

/// The `command_id` a row records: the MCP call's id inside one, the automation run's id inside a run,
/// else the command's own id.
pub fn command_id(own: Uuid) -> Uuid {
    mcp_call()
        .map(|call| call.call_id)
        .or_else(|| automation_call().map(|call| call.run_id))
        .unwrap_or(own)
}

/// An audit entry's data with where the action came from. Inside an MCP call an object gains
/// `via: "mcp"`, `grantId`, `clientPk` and `mcpCallId` (keys already set are kept); anything else,
/// and everything outside a call, is returned as it is (the entry's `command_id` still names the call).
pub fn audit_data(mut data: Value) -> Value {
    if let (None, Some(run)) = (mcp_call(), automation_call()) {
        if let Value::Object(map) = &mut data {
            for (key, value) in [
                ("via", json!("automation")),
                ("automationRuleId", json!(run.rule_id)),
                ("automationRunId", json!(run.run_id)),
                ("approverId", json!(run.approver_id)),
            ] {
                map.entry(key).or_insert(value);
            }
        }
        return data;
    }
    let Some(call) = mcp_call() else {
        return data;
    };
    if let Value::Object(map) = &mut data {
        for (key, value) in [
            ("via", json!("mcp")),
            ("grantId", json!(call.grant_id)),
            ("clientPk", json!(call.client_pk)),
            ("mcpCallId", json!(call.call_id)),
        ] {
            map.entry(key).or_insert(value);
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call() -> McpCall {
        McpCall {
            call_id: Uuid::new_v4(),
            grant_id: Uuid::new_v4(),
            client_pk: Uuid::new_v4(),
            client_name: "Test app".into(),
        }
    }

    #[tokio::test]
    async fn outside_a_call_nothing_changes() {
        let own = Uuid::new_v4();
        assert_eq!(command_id(own), own);
        assert_eq!(audit_data(json!({"email": "a@b"})), json!({"email": "a@b"}));
        assert_eq!(mcp_call(), None);
        assert_eq!(via(), None);
    }

    #[tokio::test]
    async fn inside_a_call_rows_carry_the_call() {
        let call = call();
        within_mcp_call(call.clone(), async move {
            assert_eq!(via().as_deref(), Some("Test app"));
            assert_eq!(command_id(Uuid::new_v4()), call.call_id);
            let data = audit_data(json!({"email": "a@b", "via": "admin-cli"}));
            assert_eq!(data["email"], "a@b");
            assert_eq!(data["via"], "admin-cli", "a key Core set itself is kept");
            assert_eq!(data["grantId"], json!(call.grant_id));
            assert_eq!(data["clientPk"], json!(call.client_pk));
            assert_eq!(data["mcpCallId"], json!(call.call_id));
            assert_eq!(audit_data(json!(["kept"])), json!(["kept"]));
        })
        .await;
    }

    #[tokio::test]
    async fn concurrent_calls_keep_their_own_origin() {
        let (a, b) = (call(), call());
        let (seen_a, seen_b) = tokio::join!(
            within_mcp_call(a.clone(), async {
                tokio::task::yield_now().await;
                command_id(Uuid::new_v4())
            }),
            within_mcp_call(b.clone(), async {
                tokio::task::yield_now().await;
                command_id(Uuid::new_v4())
            }),
        );
        assert_eq!((seen_a, seen_b), (a.call_id, b.call_id));
    }
}
