//! The public contract of a workflow transition: what a caller may ask for and what it gets back
//! when the answer is no (design `docs/design/workflow.md` §4 and §7).
//!
//! Every status change of a Ticket goes through [`super::apply_status_change`]. A caller that is not
//! a person at a screen (REST, MCP, bulk, Automation) names the path and gives the inputs in a
//! [`TransitionRequest`] and reads the failures as [`TransitionError`] values, which become
//! structured errors (`code` plus typed details) instead of text.

use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::error::CoreError;

/// What a status change may carry besides the target State. `Default` is a plain move: no named
/// path, no inputs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TransitionRequest {
    /// The path to take when several transitions lead from the current State to the target. Optional
    /// when exactly one (or none, in a Flexible Workflow) applies.
    pub transition_id: Option<Uuid>,
    /// Values for fields the chosen transition asks for, keyed by field name. A value given for a
    /// field that already has one replaces it; a field that already has a valid value need not be
    /// given. The server never takes ids, authors, times, versions or the executing principal here.
    pub inputs: Map<String, Value>,
    /// Required only when the chosen transition asks for a reason.
    pub reason: Option<String>,
    /// Required only when the chosen transition asks for a comment.
    pub comment: Option<String>,
}

impl TransitionRequest {
    /// No path, inputs, reason or comment.
    pub fn is_plain(&self) -> bool {
        self.transition_id.is_none()
            && self.inputs.is_empty()
            && self.reason.is_none()
            && self.comment.is_none()
    }
}

/// Error codes of a refused transition. They are stable: REST bodies, MCP messages and Automation run
/// failures carry them.
pub mod code {
    /// 403. No path from the current State to the target (Controlled, or a restricted source State).
    pub const NOT_ALLOWED: &str = "transition_not_allowed";
    /// 403. A Restrict rule of the chosen transition does not let this person execute it.
    pub const FORBIDDEN: &str = "transition_forbidden";
    /// 409. Several transitions lead to the target and none was chosen.
    pub const SELECTION_REQUIRED: &str = "transition_selection_required";
    /// 422. The named transition is not one of the candidates.
    pub const SELECTION_INVALID: &str = "transition_selection_invalid";
    /// 422. Required inputs, reason or comment are missing.
    pub const INPUT_REQUIRED: &str = "transition_input_required";
    /// 422. A Validate rule of the transition failed.
    pub const VALIDATION_FAILED: &str = "transition_validation_failed";
    /// 409. The Workflow changed since the caller read it.
    pub const VERSION_CONFLICT: &str = "workflow_version_conflict";
    /// 422. The request names something the server does not support (yet).
    pub const NOT_SUPPORTED: &str = "transition_not_supported";
}

/// A transition as an error lists it: its id and name only, never its rules.
#[derive(Debug, Clone, PartialEq)]
pub struct TransitionRef {
    pub id: Uuid,
    pub name: String,
}

/// An input that is required and has no value yet.
#[derive(Debug, Clone, PartialEq)]
pub struct MissingInput {
    pub field: String,
}

/// One Validate rule that failed. `expected` is included only when the caller may read it.
#[derive(Debug, Clone, PartialEq)]
pub struct RuleFailure {
    /// Position of the rule in the transition's rules.
    pub rule_index: usize,
    pub kind: String,
    pub field: Option<String>,
    pub op: Option<String>,
    pub expected: Option<Value>,
}

/// Why a transition was refused before anything was written.
#[derive(Debug, Clone, PartialEq)]
pub enum TransitionError {
    NotAllowed {
        from_status_id: Uuid,
        to_status_id: Uuid,
        /// `FLEXIBLE` or `CONTROLLED`.
        mode: String,
    },
    Forbidden(TransitionRef),
    SelectionRequired {
        candidates: Vec<TransitionRef>,
    },
    SelectionInvalid {
        transition_id: Uuid,
        candidates: Vec<TransitionRef>,
    },
    InputRequired {
        missing: Vec<MissingInput>,
        reason_required: bool,
        comment_required: bool,
    },
    ValidationFailed {
        failures: Vec<RuleFailure>,
    },
}

fn refs(items: &[TransitionRef]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|t| json!({"id": t.id, "name": t.name}))
            .collect(),
    )
}

fn extra(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

impl From<TransitionError> for CoreError {
    fn from(error: TransitionError) -> Self {
        match error {
            TransitionError::NotAllowed {
                from_status_id,
                to_status_id,
                mode,
            } => CoreError::denied_extra(
                code::NOT_ALLOWED,
                "workflow transition is not allowed",
                extra(
                    json!({"fromStatusId": from_status_id, "toStatusId": to_status_id, "mode": mode}),
                ),
            ),
            TransitionError::Forbidden(t) => CoreError::denied_extra(
                code::FORBIDDEN,
                "you may not execute this transition",
                extra(json!({"transitionId": t.id, "name": t.name})),
            ),
            TransitionError::SelectionRequired { candidates } => CoreError::conflict_extra(
                code::SELECTION_REQUIRED,
                "several transitions lead to this state; choose one with transitionId",
                extra(json!({"candidates": refs(&candidates)})),
            ),
            TransitionError::SelectionInvalid {
                transition_id,
                candidates,
            } => CoreError::rule_extra(
                code::SELECTION_INVALID,
                "transitionId is not a path from the current state to the target",
                extra(json!({"transitionId": transition_id, "candidates": refs(&candidates)})),
            ),
            TransitionError::InputRequired {
                missing,
                reason_required,
                comment_required,
            } => CoreError::rule_extra(
                code::INPUT_REQUIRED,
                "this transition needs more input",
                extra(json!({
                    "missing": missing.iter().map(|m| json!({"field": m.field, "rule": "INPUT"})).collect::<Vec<_>>(),
                    "reasonRequired": reason_required,
                    "commentRequired": comment_required,
                })),
            ),
            TransitionError::ValidationFailed { failures } => CoreError::rule_extra(
                code::VALIDATION_FAILED,
                "the ticket does not meet the conditions of this transition",
                extra(json!({"failures": failures.iter().map(|f| json!({
                    "ruleIndex": f.rule_index,
                    "kind": f.kind,
                    "field": f.field,
                    "op": f.op,
                    "expected": f.expected,
                })).collect::<Vec<_>>()})),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_default_request_is_plain_and_any_content_is_not() {
        assert!(TransitionRequest::default().is_plain());
        let with_reason = TransitionRequest {
            reason: Some("x".into()),
            ..Default::default()
        };
        assert!(!with_reason.is_plain());
    }

    #[test]
    fn errors_carry_their_code_and_typed_details() {
        let id = Uuid::new_v4();
        let CoreError::Conflict { code: c, extra, .. } =
            CoreError::from(TransitionError::SelectionRequired {
                candidates: vec![TransitionRef {
                    id,
                    name: "Review".into(),
                }],
            })
        else {
            panic!("selection_required is a conflict");
        };
        assert_eq!(c, code::SELECTION_REQUIRED);
        assert_eq!(extra["candidates"][0]["name"], "Review");

        let CoreError::Rule { code: c, extra, .. } =
            CoreError::from(TransitionError::InputRequired {
                missing: vec![MissingInput {
                    field: "assignee".into(),
                }],
                reason_required: true,
                comment_required: false,
            })
        else {
            panic!("input_required is a rule error");
        };
        assert_eq!(c, code::INPUT_REQUIRED);
        assert_eq!(extra["missing"][0]["field"], "assignee");
        assert_eq!(extra["reasonRequired"], true);

        let CoreError::Denied {
            code: c, message, ..
        } = CoreError::from(TransitionError::NotAllowed {
            from_status_id: id,
            to_status_id: id,
            mode: "CONTROLLED".into(),
        })
        else {
            panic!("not_allowed is a denial");
        };
        assert_eq!(c, code::NOT_ALLOWED);
        assert_eq!(message, "workflow transition is not allowed");
    }
}
