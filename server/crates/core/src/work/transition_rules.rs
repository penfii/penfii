//! Workflow transitions: the stored definition, which path a status change takes, and the admin
//! rules of that path (design `docs/design/workflow.md` §2 to §5).
//!
//! The system rules (open Subtasks, archived parent, open blockers) are not here: they stay in
//! `tickets.rs` and run for every status change before anything in this module can say yes.

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::transition::{
    MissingInput, RuleFailure, TransitionError, TransitionRef, TransitionRequest,
};
use crate::error::CoreError;
use crate::planning;
use crate::project_role::{normalize, project_role};
use penfii_contracts::Ticket;

pub const MAX_RULES: usize = 20;
pub const MAX_TRANSITIONS: usize = 200;

/// Ticket fields a transition may ask for as input.
pub const INPUT_FIELDS: &[&str] = &[
    "assignee",
    "priority",
    "dueOn",
    "labels",
    "description",
    "type",
];
/// Ticket fields a Validate rule may compare.
pub const VALIDATE_FIELDS: &[&str] = &[
    "assignee",
    "priority",
    "dueOn",
    "labels",
    "description",
    "type",
    "estimate",
];

/// One admin rule of a transition. Perform-action is not here: it is an Automation rule bound to the
/// transition by id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Rule {
    // Kinds without a field are written `Kind {}`: serde drops unknown keys beside a unit variant.
    /// Restrict: the executing person holds at least this Project role (`EDITOR` or `ADMIN`).
    Role { at_least: String },
    /// Restrict: the executing person is one of these people.
    Users { user_ids: Vec<Uuid> },
    /// Restrict: the executing person is the Ticket's assignee.
    Assignee {},
    /// Restrict: the executing person created the Ticket.
    Creator {},
    /// Restrict: the executing person is the Ticket's requester.
    Requester {},
    /// Request input: fields that must have a value after the transition, plus an optional reason and
    /// comment.
    Input {
        #[serde(default)]
        fields: Vec<String>,
        #[serde(default)]
        reason: bool,
        #[serde(default)]
        comment: bool,
    },
    /// Validate: a field of the Ticket (after the inputs) compares true.
    Field {
        field: String,
        op: String,
        #[serde(default)]
        value: Option<Value>,
    },
    /// Validate: the Ticket has (or, with `negate`, has not) been in this State.
    WasInState {
        status_id: Uuid,
        #[serde(default)]
        negate: bool,
    },
    /// Validate: every child Ticket is finished.
    ChildrenFinished {},
    /// Validate: no unfinished predecessor (a waived one does not count).
    NoOpenBlockers {},
}

impl Rule {
    fn is_restrict(&self) -> bool {
        matches!(
            self,
            Rule::Role { .. }
                | Rule::Users { .. }
                | Rule::Assignee {}
                | Rule::Creator {}
                | Rule::Requester {}
        )
    }
}

/// A stored transition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionDef {
    pub id: Uuid,
    pub name: String,
    /// `None`: from every State.
    pub from_status_id: Option<Uuid>,
    pub to_status_id: Uuid,
    /// `None`: every Ticket type.
    pub type_ids: Option<Vec<Uuid>>,
    /// `None`: every hierarchy kind.
    pub hierarchy_kinds: Option<Vec<String>>,
    pub rules: Vec<Rule>,
    pub position: i32,
}

impl TransitionDef {
    /// The filters of the transition let this Ticket use it.
    fn applies_to(&self, ticket: &Ticket) -> bool {
        self.type_ids.as_ref().is_none_or(|ids| {
            ticket
                .ticket_type
                .as_ref()
                .is_some_and(|ty| ids.contains(&ty.id))
        }) && self
            .hierarchy_kinds
            .as_ref()
            .is_none_or(|kinds| kinds.iter().any(|k| k == &ticket.hierarchy_kind))
    }

    fn as_ref(&self) -> TransitionRef {
        TransitionRef {
            id: self.id,
            name: self.name.clone(),
        }
    }
}

pub(super) fn def_from_row(row: &sqlx::postgres::PgRow) -> Result<TransitionDef, CoreError> {
    let rules: Value = row.try_get("rules")?;
    let rules: Vec<Rule> = serde_json::from_value(rules)
        .map_err(|e| CoreError::Internal(format!("stored transition rules are invalid: {e}")))?;
    Ok(TransitionDef {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        from_status_id: row.try_get("from_status_id")?,
        to_status_id: row.try_get("to_status_id")?,
        type_ids: row.try_get("type_ids")?,
        hierarchy_kinds: row.try_get("hierarchy_kinds")?,
        rules,
        position: row.try_get("position")?,
    })
}

pub(super) const TRANSITION_COLUMNS: &str =
    "id,name,from_status_id,to_status_id,type_ids,hierarchy_kinds,rules,position";

/// Every transition of a Project, in editor order.
pub async fn load_transitions(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<Vec<TransitionDef>, CoreError> {
    sqlx::query(&format!(
        "SELECT {TRANSITION_COLUMNS} FROM penfii.workflow_transitions WHERE project_id=$1 ORDER BY position,name,id"
    ))
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?
    .iter()
    .map(def_from_row)
    .collect()
}

/// How a status change reaches its target.
#[derive(Debug, Clone)]
pub struct Resolution {
    /// `None`: a free move, no admin rules.
    pub transition: Option<TransitionDef>,
    pub mode: String,
    pub workflow_version: i64,
}

/// The path from the Ticket's State `from` to `to` under the Project's mode and transitions
/// (design §2). `from != to`.
pub fn resolve_path(
    ticket: &Ticket,
    to: Uuid,
    mode: &str,
    version: i64,
    transitions: &[TransitionDef],
    requested: Option<Uuid>,
) -> Result<Resolution, TransitionError> {
    let from = ticket.status_id;
    let scoped: Vec<&TransitionDef> = transitions
        .iter()
        .filter(|t| t.applies_to(ticket))
        .collect();
    let restricted = mode == "CONTROLLED" || scoped.iter().any(|t| t.from_status_id == Some(from));
    let candidates: Vec<&TransitionDef> = scoped
        .iter()
        .copied()
        .filter(|t| t.to_status_id == to && t.from_status_id.is_none_or(|f| f == from))
        .collect();
    let refs = |list: &[&TransitionDef]| list.iter().map(|t| t.as_ref()).collect::<Vec<_>>();
    let made = |transition: Option<TransitionDef>| Resolution {
        transition,
        mode: mode.to_owned(),
        workflow_version: version,
    };
    if candidates.is_empty() {
        if let Some(transition_id) = requested {
            return Err(TransitionError::SelectionInvalid {
                transition_id,
                candidates: Vec::new(),
            });
        }
        if restricted {
            return Err(TransitionError::NotAllowed {
                from_status_id: from,
                to_status_id: to,
                mode: mode.to_owned(),
            });
        }
        return Ok(made(None));
    }
    match requested {
        Some(id) => match candidates.iter().find(|t| t.id == id) {
            Some(t) => Ok(made(Some((*t).clone()))),
            None => Err(TransitionError::SelectionInvalid {
                transition_id: id,
                candidates: refs(&candidates),
            }),
        },
        None if candidates.len() == 1 => Ok(made(Some(candidates[0].clone()))),
        None => Err(TransitionError::SelectionRequired {
            candidates: refs(&candidates),
        }),
    }
}

/// Reads the Project's mode and version under a share lock (a concurrent apply of a new definition
/// waits for this transition, or this one waits for it) and resolves the path.
pub(super) async fn resolve(
    tx: &mut PgConnection,
    ticket: &Ticket,
    to: Uuid,
    requested: Option<Uuid>,
) -> Result<Resolution, CoreError> {
    let row =
        sqlx::query("SELECT mode,version FROM penfii.workflows WHERE project_id=$1 FOR SHARE")
            .bind(ticket.project_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    let mode: String = row.try_get("mode")?;
    let version: i64 = row.try_get("version")?;
    let transitions = load_transitions(tx, ticket.project_id).await?;
    Ok(resolve_path(
        ticket,
        to,
        &mode,
        version,
        &transitions,
        requested,
    )?)
}

/// Values for the fields a transition asked for, checked and ready to write.
#[derive(Debug, Clone, Default)]
pub struct FieldWrites {
    pub assignee: Option<Uuid>,
    pub priority: Option<String>,
    pub due_on: Option<NaiveDate>,
    pub labels: Option<Vec<Uuid>>,
    pub description: Option<String>,
    pub type_id: Option<Uuid>,
}

impl FieldWrites {
    pub fn fields(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.assignee.is_some() {
            out.push("assignee");
        }
        if self.priority.is_some() {
            out.push("priority");
        }
        if self.due_on.is_some() {
            out.push("dueOn");
        }
        if self.labels.is_some() {
            out.push("labels");
        }
        if self.description.is_some() {
            out.push("description");
        }
        if self.type_id.is_some() {
            out.push("type");
        }
        out
    }
}

/// What the rules of a transition decided.
#[derive(Debug, Clone, Default)]
pub struct Approved {
    pub writes: FieldWrites,
    pub reason: Option<String>,
    pub comment: Option<String>,
}

fn has_content(description: &str) -> bool {
    !crate::mdderive::index_text(description, 64)
        .trim()
        .is_empty()
}

/// Which of the requested fields have a value on the Ticket now.
pub(super) fn has_value(ticket: &Ticket, field: &str) -> bool {
    match field {
        "assignee" => ticket.assignee_id.is_some(),
        "priority" => ticket.priority.is_some(),
        "dueOn" => ticket.due_on.is_some(),
        "labels" => !ticket.labels.is_empty(),
        "description" => has_content(&ticket.description_md),
        "type" => ticket.ticket_type.is_some(),
        "estimate" => ticket.estimate.is_some(),
        _ => false,
    }
}

/// The fields every Input rule of a transition asks for, with the reason/comment flags.
pub fn requested_inputs(rules: &[Rule]) -> (Vec<String>, bool, bool) {
    let mut fields: Vec<String> = Vec::new();
    let (mut reason, mut comment) = (false, false);
    for rule in rules {
        if let Rule::Input {
            fields: list,
            reason: r,
            comment: c,
        } = rule
        {
            for field in list {
                if !fields.contains(field) {
                    fields.push(field.clone());
                }
            }
            reason |= r;
            comment |= c;
        }
    }
    (fields, reason, comment)
}

fn parse_uuid(value: &Value) -> Option<Uuid> {
    value.as_str().and_then(|s| Uuid::parse_str(s).ok())
}

/// One supplied input, parsed. `Ok(None)` means "no value" (null or empty): it does not satisfy the
/// requirement.
fn parse_input(field: &str, value: &Value, writes: &mut FieldWrites) -> Result<bool, CoreError> {
    let bad = |what: &str| CoreError::validation(format!("inputs.{field} {what}"));
    if value.is_null() {
        return Ok(false);
    }
    match field {
        "assignee" => {
            writes.assignee = Some(parse_uuid(value).ok_or_else(|| bad("must be a user id"))?);
        }
        "priority" => {
            let text = value.as_str().ok_or_else(|| bad("must be a string"))?;
            if !matches!(text, "LOW" | "MEDIUM" | "HIGH" | "URGENT") {
                return Err(bad("must be LOW, MEDIUM, HIGH or URGENT"));
            }
            writes.priority = Some(text.to_owned());
        }
        "dueOn" => {
            let text = value.as_str().ok_or_else(|| bad("must be YYYY-MM-DD"))?;
            writes.due_on = Some(
                NaiveDate::parse_from_str(text, "%Y-%m-%d")
                    .map_err(|_| bad("must be YYYY-MM-DD"))?,
            );
        }
        "labels" => {
            let items = value
                .as_array()
                .ok_or_else(|| bad("must be a list of label ids"))?;
            let ids: Option<Vec<Uuid>> = items.iter().map(parse_uuid).collect();
            let ids = ids.ok_or_else(|| bad("must be a list of label ids"))?;
            if ids.is_empty() {
                return Ok(false);
            }
            writes.labels = Some(ids);
        }
        "description" => {
            let Some(text) = value.as_str() else {
                return Err(bad("must be Markdown text"));
            };
            if !has_content(text) {
                return Ok(false);
            }
            writes.description = Some(text.to_string());
        }
        "type" => {
            writes.type_id = Some(parse_uuid(value).ok_or_else(|| bad("must be a type id"))?);
        }
        _ => return Err(bad("is not a field a transition can ask for")),
    }
    Ok(true)
}

/// The Ticket as it will be once the supplied inputs are written (for Validate rules).
struct After<'a> {
    ticket: &'a Ticket,
    writes: &'a FieldWrites,
}

impl After<'_> {
    fn assignee(&self) -> Option<Uuid> {
        self.writes.assignee.or(self.ticket.assignee_id)
    }
    fn priority(&self) -> Option<&str> {
        self.writes
            .priority
            .as_deref()
            .or(self.ticket.priority.as_deref())
    }
    fn due_on(&self) -> Option<NaiveDate> {
        self.writes.due_on.or(self.ticket.due_on)
    }
    fn labels(&self) -> Vec<Uuid> {
        self.writes
            .labels
            .clone()
            .unwrap_or_else(|| self.ticket.labels.iter().map(|l| l.id).collect())
    }
    fn description_has_content(&self) -> bool {
        self.writes.description.as_ref().map_or_else(
            || has_content(&self.ticket.description_md),
            |text| has_content(text),
        )
    }
    fn type_id(&self) -> Option<Uuid> {
        self.writes
            .type_id
            .or(self.ticket.ticket_type.as_ref().map(|t| t.id))
    }
}

fn compare<T: PartialOrd + PartialEq>(op: &str, left: &T, right: &T) -> bool {
    match op {
        "EQ" => left == right,
        "NE" => left != right,
        "GT" => left > right,
        "GTE" => left >= right,
        "LT" => left < right,
        "LTE" => left <= right,
        _ => false,
    }
}

fn expected_list(value: &Option<Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items.clone(),
        Some(other) => vec![other.clone()],
        None => Vec::new(),
    }
}

/// Whether a field rule holds for the Ticket after the inputs.
fn field_holds(after: &After<'_>, field: &str, op: &str, value: &Option<Value>) -> bool {
    let present = match field {
        "assignee" => after.assignee().is_some(),
        "priority" => after.priority().is_some(),
        "dueOn" => after.due_on().is_some(),
        "labels" => !after.labels().is_empty(),
        "description" => after.description_has_content(),
        "type" => after.type_id().is_some(),
        "estimate" => after.ticket.estimate.is_some(),
        _ => false,
    };
    match op {
        "NOT_EMPTY" => return present,
        "EMPTY" => return !present,
        _ => {}
    }
    match field {
        "assignee" | "type" => {
            let current = if field == "assignee" {
                after.assignee()
            } else {
                after.type_id()
            };
            let expected: Vec<Uuid> = expected_list(value).iter().filter_map(parse_uuid).collect();
            match op {
                "EQ" => current.is_some_and(|c| expected.first() == Some(&c)),
                "NE" => current.is_none_or(|c| expected.first() != Some(&c)),
                "IN" => current.is_some_and(|c| expected.contains(&c)),
                _ => false,
            }
        }
        "priority" => {
            let current = after.priority();
            let expected: Vec<String> = expected_list(value)
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect();
            match op {
                "EQ" => current.is_some_and(|c| expected.first().map(String::as_str) == Some(c)),
                "NE" => current.is_none_or(|c| expected.first().map(String::as_str) != Some(c)),
                "IN" => current.is_some_and(|c| expected.iter().any(|e| e == c)),
                _ => false,
            }
        }
        "dueOn" => {
            let expected = value
                .as_ref()
                .and_then(Value::as_str)
                .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok());
            match (after.due_on(), expected) {
                (Some(current), Some(expected)) => compare(op, &current, &expected),
                _ => false,
            }
        }
        "labels" => {
            let expected: Vec<Uuid> = expected_list(value).iter().filter_map(parse_uuid).collect();
            let labels = after.labels();
            op == "CONTAINS" && expected.iter().any(|e| labels.contains(e))
        }
        _ => false,
    }
}

pub(super) async fn restrict_allows(
    tx: &mut PgConnection,
    actor_id: Uuid,
    ticket: &Ticket,
    rules: &[Rule],
) -> Result<bool, CoreError> {
    let restricts: Vec<&Rule> = rules.iter().filter(|r| r.is_restrict()).collect();
    if restricts.is_empty() {
        return Ok(true);
    }
    for rule in restricts {
        let ok = match rule {
            Rule::Role { at_least } => {
                let (_, role) = project_role(tx, ticket.project_id, actor_id).await?;
                let role = role.as_deref().map(normalize);
                match at_least.as_str() {
                    "ADMIN" => role == Some("ADMIN"),
                    _ => matches!(role, Some("ADMIN" | "EDITOR")),
                }
            }
            Rule::Users { user_ids } => user_ids.contains(&actor_id),
            Rule::Assignee {} => ticket.assignee_id == Some(actor_id),
            Rule::Creator {} => {
                let creator: Option<Uuid> =
                    sqlx::query_scalar("SELECT created_by FROM penfii.tickets WHERE id=$1")
                        .bind(ticket.id)
                        .fetch_one(&mut *tx)
                        .await?;
                creator == Some(actor_id)
            }
            Rule::Requester {} => {
                let requester: Option<Uuid> =
                    sqlx::query_scalar("SELECT requester_id FROM penfii.tickets WHERE id=$1")
                        .bind(ticket.id)
                        .fetch_one(&mut *tx)
                        .await?;
                requester == Some(actor_id)
            }
            _ => false,
        };
        if ok {
            return Ok(true);
        }
    }
    Ok(false)
}

fn rule_kind(rule: &Rule) -> &'static str {
    match rule {
        Rule::Role { .. } => "ROLE",
        Rule::Users { .. } => "USERS",
        Rule::Assignee {} => "ASSIGNEE",
        Rule::Creator {} => "CREATOR",
        Rule::Requester {} => "REQUESTER",
        Rule::Input { .. } => "INPUT",
        Rule::Field { .. } => "FIELD",
        Rule::WasInState { .. } => "WAS_IN_STATE",
        Rule::ChildrenFinished {} => "CHILDREN_FINISHED",
        Rule::NoOpenBlockers {} => "NO_OPEN_BLOCKERS",
    }
}

/// The reason and comment of a status change, for a registered transition and a free (Flexible) path
/// alike: the reason is Markdown of at most 500 characters (the markup counts) through the write
/// contract of `mdbody`; the comment is at most 10,000 characters. Blank means none.
pub(super) fn reason_and_comment(
    request: &TransitionRequest,
) -> Result<(Option<String>, Option<String>), CoreError> {
    let reason = crate::mdbody::short_field(
        request.reason.as_deref(),
        500,
        "reason must be at most 500 characters",
    )?;
    let comment = request
        .comment
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if comment.as_ref().is_some_and(|c| c.chars().count() > 10_000) {
        return Err(CoreError::validation(
            "comment must be at most 10000 characters",
        ));
    }
    Ok((reason, comment))
}

/// Checks the rules of the chosen transition for `ticket` and the request: Restrict first (a refusal
/// reveals nothing but the transition's name), then required inputs, then Validate on the Ticket as it
/// will be. Nothing is written.
pub(super) async fn approve(
    tx: &mut PgConnection,
    actor_id: Uuid,
    ticket: &Ticket,
    transition: &TransitionDef,
    request: &TransitionRequest,
) -> Result<Approved, CoreError> {
    if !restrict_allows(tx, actor_id, ticket, &transition.rules).await? {
        return Err(TransitionError::Forbidden(transition.as_ref()).into());
    }
    let (requested, reason_required, comment_required) = requested_inputs(&transition.rules);
    for key in request.inputs.keys() {
        if !requested.iter().any(|f| f == key) {
            return Err(CoreError::validation(format!(
                "inputs.{key} is not requested by this transition"
            )));
        }
    }
    let mut writes = FieldWrites::default();
    let mut missing = Vec::new();
    for field in &requested {
        let supplied = match request.inputs.get(field) {
            Some(value) => parse_input(field, value, &mut writes)?,
            None => false,
        };
        if !supplied && !has_value(ticket, field) {
            missing.push(MissingInput {
                field: field.clone(),
            });
        }
    }
    let (reason, comment) = reason_and_comment(request)?;
    let reason_missing = reason_required && reason.is_none();
    let comment_missing = comment_required && comment.is_none();
    if !missing.is_empty() || reason_missing || comment_missing {
        return Err(TransitionError::InputRequired {
            missing,
            reason_required: reason_missing,
            comment_required: comment_missing,
        }
        .into());
    }
    let after = After {
        ticket,
        writes: &writes,
    };
    let mut failures = Vec::new();
    for (index, rule) in transition.rules.iter().enumerate() {
        let failed = match rule {
            Rule::Field { field, op, value } => {
                if field_holds(&after, field, op, value) {
                    None
                } else {
                    Some(RuleFailure {
                        rule_index: index,
                        kind: rule_kind(rule).into(),
                        field: Some(field.clone()),
                        op: Some(op.clone()),
                        expected: value.clone(),
                    })
                }
            }
            Rule::WasInState { status_id, negate } => {
                let been: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM penfii.ticket_revisions WHERE ticket_id=$1 AND snapshot->>'statusId'=$2::text)",
                )
                .bind(ticket.id)
                .bind(status_id)
                .fetch_one(&mut *tx)
                .await?;
                (been == *negate).then(|| RuleFailure {
                    rule_index: index,
                    kind: rule_kind(rule).into(),
                    field: None,
                    op: Some(if *negate { "NEVER" } else { "EVER" }.into()),
                    expected: Some(json!(status_id)),
                })
            }
            Rule::ChildrenFinished {} => {
                let open: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM penfii.tickets c JOIN penfii.workflow_statuses s ON s.id=c.status_id WHERE c.parent_id=$1 AND s.category NOT IN ('DONE','CANCELED') AND c.archived_at IS NULL AND c.trashed_at IS NULL AND c.purged_at IS NULL)",
                )
                .bind(ticket.id)
                .fetch_one(&mut *tx)
                .await?;
                open.then(|| RuleFailure {
                    rule_index: index,
                    kind: rule_kind(rule).into(),
                    field: None,
                    op: None,
                    expected: None,
                })
            }
            Rule::NoOpenBlockers {} => {
                let (open, _) = planning::open_blockers(&mut *tx, ticket.id).await?;
                (open > 0).then(|| RuleFailure {
                    rule_index: index,
                    kind: rule_kind(rule).into(),
                    field: None,
                    op: None,
                    expected: None,
                })
            }
            _ => None,
        };
        failures.extend(failed);
    }
    if !failures.is_empty() {
        return Err(TransitionError::ValidationFailed { failures }.into());
    }
    Ok(Approved {
        writes,
        reason,
        comment,
    })
}

/// A problem found in a transition definition (an editor draft or an MCP apply).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleIssue {
    /// Position of the rule, or `None` for the transition itself.
    pub rule_index: Option<usize>,
    pub code: &'static str,
    pub message: String,
}

fn issue(index: Option<usize>, code: &'static str, message: impl Into<String>) -> RuleIssue {
    RuleIssue {
        rule_index: index,
        code,
        message: message.into(),
    }
}

/// Shape check of a rule list: supported kinds (by construction), fields, operators and values.
pub fn check_rules_shape(rules: &[Rule]) -> Vec<RuleIssue> {
    let mut issues = Vec::new();
    if rules.len() > MAX_RULES {
        issues.push(issue(
            None,
            "too_many_rules",
            format!("at most {MAX_RULES} rules"),
        ));
    }
    for (index, rule) in rules.iter().enumerate() {
        let at = Some(index);
        match rule {
            Rule::Role { at_least } if !matches!(at_least.as_str(), "EDITOR" | "ADMIN") => {
                issues.push(issue(at, "invalid_role", "atLeast must be EDITOR or ADMIN"));
            }
            Rule::Users { user_ids } if user_ids.is_empty() || user_ids.len() > 100 => {
                issues.push(issue(at, "invalid_users", "1 to 100 userIds"));
            }
            Rule::Input {
                fields,
                reason,
                comment,
            } => {
                if fields.is_empty() && !reason && !comment {
                    issues.push(issue(
                        at,
                        "empty_input",
                        "ask for a field, a reason or a comment",
                    ));
                }
                for field in fields {
                    if !INPUT_FIELDS.contains(&field.as_str()) {
                        issues.push(issue(
                            at,
                            "unsupported_field",
                            format!("{field} cannot be asked for"),
                        ));
                    }
                }
            }
            Rule::Field { field, op, value } => {
                if !VALIDATE_FIELDS.contains(&field.as_str()) {
                    issues.push(issue(
                        at,
                        "unsupported_field",
                        format!("{field} cannot be compared"),
                    ));
                    continue;
                }
                let valueless = matches!(op.as_str(), "NOT_EMPTY" | "EMPTY");
                let allowed: &[&str] = match field.as_str() {
                    "assignee" | "type" => &["NOT_EMPTY", "EMPTY", "EQ", "NE", "IN"],
                    "priority" => &["NOT_EMPTY", "EMPTY", "EQ", "NE", "IN"],
                    "dueOn" => &["NOT_EMPTY", "EMPTY", "EQ", "NE", "GT", "GTE", "LT", "LTE"],
                    "labels" => &["NOT_EMPTY", "EMPTY", "CONTAINS"],
                    _ => &["NOT_EMPTY", "EMPTY"],
                };
                if !allowed.contains(&op.as_str()) {
                    issues.push(issue(
                        at,
                        "unsupported_operator",
                        format!("{op} is not an operator of {field}"),
                    ));
                } else if valueless && value.as_ref().is_some_and(|v| !v.is_null()) {
                    issues.push(issue(
                        at,
                        "unexpected_value",
                        "this operator takes no value",
                    ));
                } else if !valueless && value.as_ref().is_none_or(Value::is_null) {
                    issues.push(issue(at, "value_required", "this operator needs a value"));
                } else if !valueless {
                    let items = expected_list(value);
                    let ok = !items.is_empty()
                        && items.iter().all(|item| match field.as_str() {
                            "assignee" | "type" | "labels" => parse_uuid(item).is_some(),
                            "priority" => item
                                .as_str()
                                .is_some_and(|p| matches!(p, "LOW" | "MEDIUM" | "HIGH" | "URGENT")),
                            "dueOn" => item
                                .as_str()
                                .is_some_and(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok()),
                            _ => false,
                        })
                        && (op == "IN" || items.len() == 1);
                    if !ok {
                        issues.push(issue(
                            at,
                            "invalid_value",
                            format!("the value does not fit {field} {op}"),
                        ));
                    }
                }
            }
            _ => {}
        }
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;

    fn def(from: Option<Uuid>, to: Uuid, name: &str) -> TransitionDef {
        TransitionDef {
            id: Uuid::new_v4(),
            name: name.into(),
            from_status_id: from,
            to_status_id: to,
            type_ids: None,
            hierarchy_kinds: None,
            rules: Vec::new(),
            position: 0,
        }
    }

    fn ticket(status: Uuid) -> Ticket {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(), "workspaceId": Uuid::new_v4(), "projectId": Uuid::new_v4(),
            "channelId": null, "key": "T-1", "title": "t", "descriptionMd": "",
            "hierarchyKind": "TASK", "parentId": null, "statusId": status, "assigneeId": null,
            "assigneeName": null, "labels": [], "priority": null, "dueOn": null,
            "revisionNo": 1, "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn flexible_keeps_the_legacy_rule_and_controlled_needs_an_explicit_path() {
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let rows = vec![def(Some(a), b, "A to B")];
        let t = ticket(a);
        // A is restricted to B; C is not reachable from A.
        assert!(
            resolve_path(&t, b, "FLEXIBLE", 1, &rows, None)
                .unwrap()
                .transition
                .is_some()
        );
        assert!(matches!(
            resolve_path(&t, c, "FLEXIBLE", 1, &rows, None),
            Err(TransitionError::NotAllowed { .. })
        ));
        // B has no registered path: free in FLEXIBLE, closed in CONTROLLED.
        let from_b = ticket(b);
        assert!(
            resolve_path(&from_b, c, "FLEXIBLE", 1, &rows, None)
                .unwrap()
                .transition
                .is_none()
        );
        assert!(matches!(
            resolve_path(&from_b, c, "CONTROLLED", 1, &rows, None),
            Err(TransitionError::NotAllowed { .. })
        ));
    }

    #[test]
    fn an_all_states_transition_adds_a_path_but_never_restricts_in_flexible() {
        let (a, b, done) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let rows = vec![def(None, done, "Finish")];
        // Free elsewhere, and the all-states path is the one a move to `done` takes (its rules apply).
        assert!(
            resolve_path(&ticket(a), b, "FLEXIBLE", 1, &rows, None)
                .unwrap()
                .transition
                .is_none()
        );
        let to_done = resolve_path(&ticket(a), done, "FLEXIBLE", 1, &rows, None).unwrap();
        assert_eq!(to_done.transition.unwrap().name, "Finish");
        // CONTROLLED: only the explicit path.
        assert!(matches!(
            resolve_path(&ticket(a), b, "CONTROLLED", 1, &rows, None),
            Err(TransitionError::NotAllowed { .. })
        ));
    }

    #[test]
    fn several_paths_need_a_choice_and_a_foreign_choice_is_refused() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let one = def(Some(a), b, "Review");
        let two = def(Some(a), b, "Urgent review");
        let rows = vec![one.clone(), two.clone()];
        let t = ticket(a);
        assert!(matches!(
            resolve_path(&t, b, "FLEXIBLE", 1, &rows, None),
            Err(TransitionError::SelectionRequired { candidates }) if candidates.len() == 2
        ));
        assert_eq!(
            resolve_path(&t, b, "FLEXIBLE", 1, &rows, Some(two.id))
                .unwrap()
                .transition
                .unwrap()
                .id,
            two.id
        );
        assert!(matches!(
            resolve_path(&t, b, "FLEXIBLE", 1, &rows, Some(Uuid::new_v4())),
            Err(TransitionError::SelectionInvalid { .. })
        ));
    }

    #[test]
    fn filters_by_hierarchy_and_type_scope_the_paths() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let mut only_epics = def(Some(a), b, "Epic only");
        only_epics.hierarchy_kinds = Some(vec!["EPIC".into()]);
        let rows = vec![only_epics];
        // A TASK does not see the EPIC-only restriction: A is free for it.
        let t = ticket(a);
        assert!(
            resolve_path(&t, Uuid::new_v4(), "FLEXIBLE", 1, &rows, None)
                .unwrap()
                .transition
                .is_none()
        );
    }

    #[test]
    fn rule_shapes_are_checked() {
        let good = vec![
            Rule::Role {
                at_least: "ADMIN".into(),
            },
            Rule::Input {
                fields: vec!["assignee".into()],
                reason: true,
                comment: false,
            },
            Rule::Field {
                field: "dueOn".into(),
                op: "GTE".into(),
                value: Some(json!("2026-12-01")),
            },
            Rule::Field {
                field: "priority".into(),
                op: "NOT_EMPTY".into(),
                value: None,
            },
        ];
        assert!(check_rules_shape(&good).is_empty());
        let bad = vec![
            Rule::Field {
                field: "priority".into(),
                op: "GT".into(),
                value: Some(json!("HIGH")),
            },
            Rule::Field {
                field: "dueOn".into(),
                op: "EMPTY".into(),
                value: Some(json!("x")),
            },
            Rule::Input {
                fields: vec!["title".into()],
                reason: false,
                comment: false,
            },
            Rule::Field {
                field: "dueOn".into(),
                op: "EQ".into(),
                value: None,
            },
        ];
        let issues = check_rules_shape(&bad);
        assert_eq!(issues.len(), 4, "{issues:?}");
        let parsed: Result<Vec<Rule>, _> = serde_json::from_value(
            json!([{"kind":"ROLE","atLeast":"ADMIN"},{"kind":"CHILDREN_FINISHED"}]),
        );
        assert!(parsed.is_ok());
        let unknown: Result<Vec<Rule>, _> =
            serde_json::from_value(json!([{"kind":"SCRIPT","code":"x"}]));
        assert!(unknown.is_err());
    }

    #[test]
    fn validate_rules_compare_the_ticket_after_the_inputs() {
        let t = ticket(Uuid::new_v4());
        let mut writes = FieldWrites::default();
        let after = After {
            ticket: &t,
            writes: &writes,
        };
        assert!(!field_holds(&after, "priority", "NOT_EMPTY", &None));
        writes.priority = Some("HIGH".into());
        let after = After {
            ticket: &t,
            writes: &writes,
        };
        assert!(field_holds(&after, "priority", "NOT_EMPTY", &None));
        assert!(field_holds(
            &after,
            "priority",
            "IN",
            &Some(json!(["HIGH", "URGENT"]))
        ));
        assert!(!field_holds(&after, "priority", "EQ", &Some(json!("LOW"))));
    }
}
