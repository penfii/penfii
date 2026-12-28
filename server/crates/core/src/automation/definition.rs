//! The rule definition: the JSON a draft and a published version hold, and its static validation.
//!
//! The shape is fixed (`schema: 1`) and checked by serde (`deny_unknown_fields`) and by [`validate`]. There is
//! no code, no query language and no loop. References to Projects, States, channels and people are checked by
//! the service against the database (see `rules.rs`); this file holds what can be decided from the JSON alone.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub const SCHEMA: u8 = 1;
pub const MAX_BRANCHES: usize = 10;
pub const MAX_ACTIONS: usize = 20;
pub const MAX_CONDITION_DEPTH: usize = 5;
pub const MAX_LEAVES: usize = 50;
pub const MAX_TEXT: usize = 4000;
pub const DEFAULT_MAX_DEPTH: u8 = 3;
pub const HARD_MAX_DEPTH: u8 = 5;
pub const MAX_MANUAL_TARGETS: u32 = 25;

/// A problem found in a definition. `pointer` is a JSON pointer into it; `code` is stable for clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Problem {
    pub pointer: String,
    pub code: String,
    pub message: String,
    /// Which sentence `message` is (`texts::PROBLEMS`), and the values in it.
    pub text_code: String,
    pub values: Vec<(String, String)>,
}

impl Problem {
    pub fn said(
        pointer: impl Into<String>,
        code: &str,
        text_code: &str,
        values: &[(&str, String)],
    ) -> Self {
        Self {
            pointer: pointer.into(),
            code: code.to_string(),
            message: super::texts::english(super::texts::PROBLEMS, text_code, values),
            text_code: text_code.to_string(),
            values: values
                .iter()
                .map(|(name, value)| ((*name).to_string(), value.clone()))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Definition {
    pub schema: u8,
    pub trigger: Trigger,
    #[serde(default)]
    pub branch_mode: BranchMode,
    pub branches: Vec<Branch>,
    #[serde(default)]
    pub scope: Scope,
    #[serde(default)]
    pub settings: Settings,
    /// The "Matching tickets" context: one bounded search over the scope, readable by the approver only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<Search>,
}

/// Most tickets a search lists or a Matching condition looks at.
pub const MAX_SEARCH_LIMIT: u8 = 50;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Search {
    /// The tickets that count, judged on each ticket alone (no other context).
    pub filter: Condition,
    /// How many tickets `{{search.list}}` and the Matching context read (1..=50); the count is exact up to the
    /// engine's own bound.
    #[serde(default = "default_search_limit")]
    pub limit: u8,
}

fn default_search_limit() -> u8 {
    20
}

/// What the approver approves: the Projects and channels the rule may read and write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Scope {
    #[serde(default)]
    pub project_ids: Vec<Uuid>,
    #[serde(default)]
    pub channel_ids: Vec<Uuid>,
    /// Channels outside the scope's own Projects that a workspace admin accepted as destinations for text
    /// derived from tickets (their members will see project information).
    #[serde(default)]
    pub disclosure_channel_ids: Vec<Uuid>,
}

impl Scope {
    /// Sorted, deduplicated copy: what is hashed and stored as the approved scope.
    pub fn normalized(&self) -> Scope {
        fn norm(ids: &[Uuid]) -> Vec<Uuid> {
            let mut v = ids.to_vec();
            v.sort();
            v.dedup();
            v
        }
        Scope {
            project_ids: norm(&self.project_ids),
            channel_ids: norm(&self.channel_ids),
            disclosure_channel_ids: norm(&self.disclosure_channel_ids),
        }
    }

    pub fn hash(&self) -> String {
        use sha2::{Digest, Sha256};
        let canonical = serde_json::to_vec(&self.normalized()).unwrap_or_default();
        hex::encode(Sha256::digest(canonical))
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum BranchMode {
    /// The first branch whose condition holds runs; a branch with `else` and no condition is the fallback.
    #[default]
    IfElse,
    /// Every branch whose condition holds runs, in order.
    All,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Branch {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub when: Option<Condition>,
    #[serde(default, rename = "else")]
    pub is_else: bool,
    #[serde(default)]
    pub actions: Vec<Action>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Action {
    pub kind: String,
    #[serde(default)]
    pub params: Value,
    /// `parent` makes the action work on the parent of the run's ticket instead of the ticket itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Settings {
    /// Whether events written by automation may trigger this rule (default off).
    #[serde(default)]
    pub allow_chain: bool,
    #[serde(default = "default_depth")]
    pub max_depth: u8,
    #[serde(default)]
    pub failure_notify: FailureNotify,
    /// IANA zone of the rule; required by schedule and due-date triggers, used for `today`/`now` variables.
    #[serde(default)]
    pub time_zone: Option<String>,
}

fn default_depth() -> u8 {
    DEFAULT_MAX_DEPTH
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            allow_chain: false,
            max_depth: DEFAULT_MAX_DEPTH,
            failure_notify: FailureNotify::default(),
            time_zone: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FailureNotify {
    #[default]
    Owner,
    OwnerAndApprover,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
pub enum Trigger {
    #[serde(rename_all = "camelCase")]
    Event {
        event_kind: String,
        /// Only for `ticket.status_changed`: the Workflow transition the change went through. This is how a
        /// transition's "perform action" is bound to a rule (the Workflow stores nothing about it).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<Uuid>,
        /// Filters on the event's before/after values; all must hold.
        #[serde(default)]
        filter: Option<Condition>,
    },
    #[serde(rename_all = "camelCase")]
    Schedule {
        every: Recurrence,
        /// `HH:MM` in the rule's time zone.
        time: String,
        #[serde(default)]
        missed: MissedPolicy,
        #[serde(default)]
        target_filter: Option<Condition>,
    },
    #[serde(rename_all = "camelCase")]
    DueDate {
        when: DueWhen,
        time: String,
        #[serde(default)]
        missed: MissedPolicy,
        #[serde(default)]
        target_filter: Option<Condition>,
    },
    #[serde(rename_all = "camelCase")]
    Manual {
        #[serde(default)]
        button_label: Option<String>,
        target_kind: ManualTarget,
        #[serde(default)]
        runnable_by: RunnableBy,
        #[serde(default)]
        variables: Vec<ManualVariable>,
        #[serde(default = "default_manual_targets")]
        max_targets: u32,
    },
}

fn default_manual_targets() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
pub enum Recurrence {
    Hourly {
        #[serde(default = "one")]
        n: u32,
    },
    Daily,
    /// Days of the week, 1 = Monday .. 7 = Sunday.
    Weekly {
        days: Vec<u8>,
    },
    /// Day of the month, 1..=28 (later days do not exist in every month).
    Monthly {
        day: u8,
    },
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MissedPolicy {
    /// One catch-up run for the latest missed occurrence (within 24 h and one period); older ones are recorded as skipped.
    #[default]
    RunOnce,
    Skip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
pub enum DueWhen {
    /// `days` before the due date.
    Before {
        days: u32,
    },
    Today,
    /// Every day after the due date, up to `days` days.
    Overdue {
        days: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ManualTarget {
    Ticket,
    Project,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RunnableBy {
    #[default]
    Editor,
    Admin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ManualVariable {
    pub name: String,
    pub label: Option<String>,
    pub value_type: ValueType,
    #[serde(default = "yes")]
    pub required: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ValueType {
    Text,
    Number,
    Date,
    User,
    TicketRef,
    List,
}

/// Which tickets a condition leaf looks at.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Context {
    #[default]
    Current,
    Parent,
    Children,
    Related,
    Blocking,
    MirrorPlacements,
    Created,
    Matching,
}

impl Context {
    /// A context that stands for several tickets and so needs a quantifier.
    pub fn is_multi(self) -> bool {
        !matches!(self, Context::Current | Context::Parent)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Quantifier {
    #[default]
    Any,
    All,
    None,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Source {
    #[default]
    After,
    Before,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupOp {
    All,
    Any,
    None,
}

/// A condition: a group of conditions, a negation, or a leaf comparing one field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Condition {
    Group(Group),
    Not(NotCondition),
    Leaf(Leaf),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub op: GroupOp,
    pub children: Vec<Condition>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NotCondition {
    pub not: Box<Condition>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Leaf {
    #[serde(default)]
    pub context: Context,
    /// For a multi-ticket context: how many of them must match.
    #[serde(default)]
    pub quantifier: Quantifier,
    #[serde(default)]
    pub source: Source,
    pub field: String,
    pub operator: String,
    /// A fixed value; absent for valueless operators.
    #[serde(default)]
    pub value: Option<Value>,
    /// A variable instead of a fixed value (`event.before.assignee`).
    #[serde(default)]
    pub variable: Option<String>,
    /// Another field of the same context, for field-to-field comparison.
    #[serde(default)]
    pub other_field: Option<String>,
}

/// The kinds of event a rule can bind to.
pub const EVENT_KINDS: &[&str] = &[
    "ticket.created",
    "ticket.updated",
    "ticket.field_changed",
    "ticket.status_changed",
    "ticket.assigned",
    "ticket.archived",
    "ticket.unarchived",
    "ticket.trashed",
    "ticket.restored",
    "ticket.restored_from_trash",
    "ticket.commented",
    "ticket.related_added",
    "ticket.related_removed",
    "ticket.dependency_added",
    "ticket.dependency_removed",
    "ticket.milestones_changed",
    "ticket.sprint_changed",
    "ticket.copied",
    "ticket.project_moved",
    "ticket.mirror_added",
    "ticket.mirror_removed",
    "ticket.mirror_placed",
    "ticket.stakeholders_changed",
    "sprint.started",
    "sprint.closed",
];

/// Actions that work on one ticket, so they may name the parent as their target.
pub const TICKET_ACTIONS: &[&str] = &[
    "change_status",
    "assign",
    "unassign",
    "update_fields",
    "comment",
    "archive",
    "set_parent",
    "notify_user",
    "assign_sprint",
    "unassign_sprint",
    "add_relation",
    "remove_relation",
    "add_dependency",
    "remove_dependency",
    "create_subtask",
];

pub const ACTION_KINDS: &[&str] = &[
    "change_status",
    "assign",
    "unassign",
    "update_fields",
    "create_ticket",
    "create_subtask",
    "archive",
    "set_parent",
    "add_relation",
    "remove_relation",
    "add_dependency",
    "remove_dependency",
    "assign_sprint",
    "unassign_sprint",
    "comment",
    "send_channel_message",
    "notify_user",
    "copy_ticket",
    "move_ticket",
    "mirror_ticket",
    "change_mirror_placement",
    "remove_mirror",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    Text,
    Enum,
    Ref,
    User,
    UserSet,
    Set,
    Date,
    Number,
}

/// The fields a condition can read and the type of each.
pub fn field_type(field: &str) -> Option<FieldType> {
    Some(match field {
        "title" | "description" => FieldType::Text,
        "statusCategory" | "priority" | "hierarchyKind" => FieldType::Enum,
        "status" | "type" | "project" | "channel" | "parent" | "sprint" => FieldType::Ref,
        "assignee" | "requester" | "author" => FieldType::User,
        "watchers" => FieldType::UserSet,
        "labels" | "milestones" => FieldType::Set,
        "dueOn" | "plannedStart" | "createdAt" | "updatedAt" => FieldType::Date,
        "estimate" | "openSubtasks" | "childCount" => FieldType::Number,
        _ => return None,
    })
}

/// The operators of a field type. `changed*` operators need an event trigger and read `before` and `after`.
pub fn operators(t: FieldType) -> &'static [&'static str] {
    match t {
        FieldType::Text => &[
            "equals",
            "notEquals",
            "contains",
            "notContains",
            "startsWith",
            "isEmpty",
            "isNotEmpty",
            "changed",
        ],
        FieldType::Enum | FieldType::Ref | FieldType::User => &[
            "is",
            "isNot",
            "in",
            "notIn",
            "isEmpty",
            "isNotEmpty",
            "changed",
            "changedFrom",
            "changedTo",
        ],
        FieldType::UserSet | FieldType::Set => &[
            "hasAny",
            "hasAll",
            "hasNone",
            "isEmpty",
            "isNotEmpty",
            "changed",
        ],
        FieldType::Date => &[
            "before",
            "after",
            "on",
            "withinDays",
            "lastDays",
            "overdue",
            "isEmpty",
            "isNotEmpty",
            "changed",
        ],
        FieldType::Number => &[
            "eq",
            "ne",
            "gt",
            "gte",
            "lt",
            "lte",
            "isEmpty",
            "isNotEmpty",
            "changed",
        ],
    }
}

/// Operators that take no value.
pub fn is_valueless(operator: &str) -> bool {
    matches!(operator, "isEmpty" | "isNotEmpty" | "overdue" | "changed")
}

fn is_event_operator(operator: &str) -> bool {
    matches!(operator, "changed" | "changedFrom" | "changedTo")
}

/// Namespaces a variable may start with.
const VARIABLE_ROOTS: &[&str] = &[
    "ticket", "event", "actor", "created", "parent", "now", "today", "search", "input",
];

/// Checks the shape of a `{{variable}}` reference (`ticket.assignee`, `event.before.status`, `created.1.key`).
pub fn variable_is_well_formed(name: &str) -> bool {
    let mut parts = name.split('.');
    let Some(root) = parts.next() else {
        return false;
    };
    VARIABLE_ROOTS.contains(&root)
        && name.len() <= 80
        && name
            .split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

/// Parses a trigger time `HH:MM`.
pub fn parse_time(value: &str) -> Option<(u32, u32)> {
    let (h, m) = value.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

/// The event kind a rule binds to, when its trigger is an event.
pub fn event_kind(definition: &Definition) -> Option<&str> {
    match &definition.trigger {
        Trigger::Event { event_kind, .. } => Some(event_kind),
        _ => None,
    }
}

pub fn trigger_name(trigger: &Trigger) -> &'static str {
    match trigger {
        Trigger::Event { .. } => "EVENT",
        Trigger::Schedule { .. } => "SCHEDULE",
        Trigger::DueDate { .. } => "DUE_DATE",
        Trigger::Manual { .. } => "MANUAL",
    }
}

/// Parses and statically validates a definition. `Err` is a list of problems (also for JSON that does not
/// have the shape at all, as one problem at the root).
pub fn parse(value: &Value) -> Result<Definition, Vec<Problem>> {
    let definition: Definition = serde_json::from_value(value.clone()).map_err(|e| {
        vec![Problem::said(
            "",
            "invalid_definition",
            "unreadable",
            &[("detail", e.to_string())],
        )]
    })?;
    let problems = validate(&definition);
    if problems.is_empty() {
        Ok(definition)
    } else {
        Err(problems)
    }
}

/// Static validation: limits, operators per field type, trigger inputs, variable syntax. It never touches
/// the database; references and permissions are checked by the service.
pub fn validate(d: &Definition) -> Vec<Problem> {
    let mut out = Vec::new();
    if d.schema != SCHEMA {
        out.push(Problem::said(
            "/schema",
            "invalid_definition",
            "schema_version",
            &[],
        ));
    }
    validate_trigger(&d.trigger, d.settings.time_zone.as_deref(), &mut out);
    if d.settings.max_depth == 0 || d.settings.max_depth > HARD_MAX_DEPTH {
        out.push(Problem::said(
            "/settings/maxDepth",
            "invalid_value",
            "max_depth",
            &[("max", HARD_MAX_DEPTH.to_string())],
        ));
    }
    if d.branches.is_empty() {
        out.push(Problem::said(
            "/branches",
            "missing_input",
            "no_branch",
            &[],
        ));
    }
    if d.branches.len() > MAX_BRANCHES {
        out.push(Problem::said(
            "/branches",
            "limit_exceeded",
            "too_many_branches",
            &[("max", MAX_BRANCHES.to_string())],
        ));
    }
    let event_trigger = matches!(d.trigger, Trigger::Event { .. });
    let mut total_actions = 0;
    for (i, branch) in d.branches.iter().enumerate() {
        let base = format!("/branches/{i}");
        if branch.is_else && branch.when.is_some() {
            out.push(Problem::said(
                format!("{base}/when"),
                "invalid_value",
                "else_with_condition",
                &[],
            ));
        }
        if branch.is_else && d.branch_mode == BranchMode::All {
            out.push(Problem::said(
                format!("{base}/else"),
                "invalid_value",
                "else_unused",
                &[],
            ));
        }
        if let Some(when) = &branch.when {
            let mut leaves = 0;
            validate_condition(
                when,
                &format!("{base}/when"),
                1,
                event_trigger,
                &mut leaves,
                &mut out,
            );
        }
        if branch.actions.is_empty() {
            out.push(Problem::said(
                format!("{base}/actions"),
                "missing_input",
                "no_action",
                &[],
            ));
        }
        total_actions += branch.actions.len();
        for (j, action) in branch.actions.iter().enumerate() {
            let p = format!("{base}/actions/{j}");
            if !ACTION_KINDS.contains(&action.kind.as_str()) {
                out.push(Problem::said(
                    format!("{p}/kind"),
                    "invalid_value",
                    "unknown_action",
                    &[("name", action.kind.to_string())],
                ));
            }
            match action.target.as_deref() {
                None | Some("ticket") => {}
                Some("parent") if TICKET_ACTIONS.contains(&action.kind.as_str()) => {}
                Some(_) => out.push(Problem::said(
                    format!("{p}/target"),
                    "invalid_value",
                    "bad_target",
                    &[],
                )),
            }
            if !action.params.is_object() && !action.params.is_null() {
                out.push(Problem::said(
                    format!("{p}/params"),
                    "invalid_value",
                    "params_not_object",
                    &[],
                ));
            }
            check_texts(&action.params, &format!("{p}/params"), &mut out);
            for (field, code, text, values) in super::text::problems(&action.kind, &action.params) {
                out.push(Problem::said(
                    format!("{p}/params{field}"),
                    code,
                    text,
                    &values,
                ));
            }
        }
    }
    if let Some(search) = &d.search {
        if search.limit == 0 || search.limit > MAX_SEARCH_LIMIT {
            out.push(Problem::said(
                "/search/limit",
                "invalid_value",
                "search_limit",
                &[("max", MAX_SEARCH_LIMIT.to_string())],
            ));
        }
        let mut leaves = 0;
        validate_condition(
            &search.filter,
            "/search/filter",
            1,
            false,
            &mut leaves,
            &mut out,
        );
        if !super::views::contexts_used(&[&search.filter]).is_empty() {
            out.push(Problem::said(
                "/search/filter",
                "invalid_value",
                "search_context",
                &[],
            ));
        }
    }
    let uses_matching = d
        .branches
        .iter()
        .filter_map(|b| b.when.as_ref())
        .any(|c| super::views::contexts_used(&[c]).contains(&Context::Matching));
    if uses_matching && d.search.is_none() {
        out.push(Problem::said(
            "/search",
            "missing_input",
            "search_missing",
            &[],
        ));
    }
    if total_actions > MAX_ACTIONS {
        out.push(Problem::said(
            "/branches",
            "limit_exceeded",
            "too_many_actions",
            &[("max", MAX_ACTIONS.to_string())],
        ));
    }
    out
}

fn validate_trigger(trigger: &Trigger, time_zone: Option<&str>, out: &mut Vec<Problem>) {
    match trigger {
        Trigger::Event {
            event_kind,
            transition_id,
            filter,
        } => {
            if transition_id.is_some() && event_kind != "ticket.status_changed" {
                out.push(Problem::said(
                    "/trigger/transitionId",
                    "invalid_value",
                    "transition_event",
                    &[],
                ));
            }
            if !EVENT_KINDS.contains(&event_kind.as_str()) {
                out.push(Problem::said(
                    "/trigger/eventKind",
                    "invalid_value",
                    "unknown_event",
                    &[("name", event_kind.to_string())],
                ));
            }
            if let Some(filter) = filter {
                let mut leaves = 0;
                validate_condition(filter, "/trigger/filter", 1, true, &mut leaves, out);
            }
        }
        Trigger::Schedule {
            every,
            time,
            target_filter,
            ..
        } => {
            validate_time_and_zone(time, time_zone, out);
            match every {
                Recurrence::Hourly { n } if *n == 0 || *n > 24 => {
                    out.push(Problem::said(
                        "/trigger/every/n",
                        "invalid_value",
                        "every_hours",
                        &[],
                    ));
                }
                Recurrence::Weekly { days }
                    if days.is_empty() || days.iter().any(|d| !(1..=7).contains(d)) =>
                {
                    out.push(Problem::said(
                        "/trigger/every/days",
                        "invalid_value",
                        "weekdays",
                        &[],
                    ));
                }
                Recurrence::Monthly { day } if !(1..=28).contains(day) => {
                    out.push(Problem::said(
                        "/trigger/every/day",
                        "invalid_value",
                        "month_day",
                        &[],
                    ));
                }
                _ => {}
            }
            if let Some(filter) = target_filter {
                let mut leaves = 0;
                validate_condition(filter, "/trigger/targetFilter", 1, false, &mut leaves, out);
            }
        }
        Trigger::DueDate {
            when,
            time,
            target_filter,
            ..
        } => {
            validate_time_and_zone(time, time_zone, out);
            match when {
                DueWhen::Before { days } | DueWhen::Overdue { days }
                    if *days == 0 || *days > 365 =>
                {
                    out.push(Problem::said(
                        "/trigger/when/days",
                        "invalid_value",
                        "due_days",
                        &[],
                    ));
                }
                _ => {}
            }
            if let Some(filter) = target_filter {
                let mut leaves = 0;
                validate_condition(filter, "/trigger/targetFilter", 1, false, &mut leaves, out);
            }
        }
        Trigger::Manual {
            button_label,
            max_targets,
            variables,
            target_kind,
            ..
        } => {
            if let Some(label) = button_label
                && (label.trim().is_empty() || label.chars().count() > 60)
            {
                out.push(Problem::said(
                    "/trigger/buttonLabel",
                    "invalid_value",
                    "button_label",
                    &[],
                ));
            }
            if *max_targets == 0 || *max_targets > MAX_MANUAL_TARGETS {
                out.push(Problem::said(
                    "/trigger/maxTargets",
                    "invalid_value",
                    "max_targets",
                    &[("max", MAX_MANUAL_TARGETS.to_string())],
                ));
            }
            if *target_kind == ManualTarget::Project && *max_targets != 1 {
                out.push(Problem::said(
                    "/trigger/maxTargets",
                    "invalid_value",
                    "one_target",
                    &[],
                ));
            }
            let mut seen = std::collections::HashSet::new();
            for (i, v) in variables.iter().enumerate() {
                let ok = !v.name.is_empty()
                    && v.name.len() <= 40
                    && v.name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_');
                if !ok || !seen.insert(v.name.clone()) {
                    out.push(Problem::said(
                        format!("/trigger/variables/{i}/name"),
                        "invalid_value",
                        "variable_name",
                        &[],
                    ));
                }
            }
        }
    }
}

fn validate_time_and_zone(time: &str, zone: Option<&str>, out: &mut Vec<Problem>) {
    if parse_time(time).is_none() {
        out.push(Problem::said(
            "/trigger/time",
            "invalid_value",
            "time_format",
            &[],
        ));
    }
    match zone {
        None => out.push(Problem::said(
            "/settings/timeZone",
            "missing_input",
            "time_zone_missing",
            &[],
        )),
        Some(z) if z.is_empty() || z.len() > 64 => {
            out.push(Problem::said(
                "/settings/timeZone",
                "invalid_value",
                "time_zone_invalid",
                &[],
            ));
        }
        Some(_) => {}
    }
}

fn validate_condition(
    c: &Condition,
    pointer: &str,
    depth: usize,
    event: bool,
    leaves: &mut usize,
    out: &mut Vec<Problem>,
) {
    if depth > MAX_CONDITION_DEPTH {
        out.push(Problem::said(
            pointer,
            "limit_exceeded",
            "condition_depth",
            &[("max", MAX_CONDITION_DEPTH.to_string())],
        ));
        return;
    }
    match c {
        Condition::Group(g) => {
            if g.children.is_empty() {
                out.push(Problem::said(pointer, "missing_input", "empty_group", &[]));
            }
            for (i, child) in g.children.iter().enumerate() {
                validate_condition(
                    child,
                    &format!("{pointer}/children/{i}"),
                    depth + 1,
                    event,
                    leaves,
                    out,
                );
            }
        }
        Condition::Not(n) => validate_condition(
            &n.not,
            &format!("{pointer}/not"),
            depth + 1,
            event,
            leaves,
            out,
        ),
        Condition::Leaf(leaf) => {
            *leaves += 1;
            if *leaves > MAX_LEAVES {
                if *leaves == MAX_LEAVES + 1 {
                    out.push(Problem::said(
                        pointer,
                        "limit_exceeded",
                        "too_many_comparisons",
                        &[("max", MAX_LEAVES.to_string())],
                    ));
                }
                return;
            }
            validate_leaf(leaf, pointer, event, out);
        }
    }
}

fn validate_leaf(leaf: &Leaf, pointer: &str, event: bool, out: &mut Vec<Problem>) {
    let Some(t) = field_type(&leaf.field) else {
        out.push(Problem::said(
            format!("{pointer}/field"),
            "invalid_value",
            "unknown_field",
            &[("field", leaf.field.to_string())],
        ));
        return;
    };
    if !operators(t).contains(&leaf.operator.as_str()) {
        out.push(Problem::said(
            format!("{pointer}/operator"),
            "invalid_operator",
            "operator_field",
            &[
                ("operator", leaf.operator.to_string()),
                ("field", leaf.field.to_string()),
            ],
        ));
        return;
    }
    if is_event_operator(&leaf.operator) && !event {
        out.push(Problem::said(
            format!("{pointer}/operator"),
            "invalid_operator",
            "changed_needs_event",
            &[],
        ));
    }
    if is_event_operator(&leaf.operator) && leaf.context != Context::Current {
        out.push(Problem::said(
            format!("{pointer}/context"),
            "invalid_operator",
            "changes_of_event_only",
            &[],
        ));
    }
    if leaf.source == Source::Before && !event {
        out.push(Problem::said(
            format!("{pointer}/source"),
            "invalid_value",
            "before_needs_event",
            &[],
        ));
    }
    let sources = usize::from(leaf.value.is_some())
        + usize::from(leaf.variable.is_some())
        + usize::from(leaf.other_field.is_some());
    if is_valueless(&leaf.operator) {
        if sources != 0 {
            out.push(Problem::said(
                format!("{pointer}/value"),
                "invalid_value",
                "operator_no_value",
                &[("operator", leaf.operator.to_string())],
            ));
        }
    } else if sources != 1 {
        out.push(Problem::said(
            format!("{pointer}/value"),
            "missing_input",
            "value_missing",
            &[],
        ));
    }
    if let Some(name) = &leaf.variable
        && !variable_is_well_formed(name)
    {
        out.push(Problem::said(
            format!("{pointer}/variable"),
            "invalid_variable",
            "unknown_variable",
            &[("name", name.to_string())],
        ));
    }
    if let Some(other) = &leaf.other_field {
        match field_type(other) {
            Some(ot) if ot == t => {}
            Some(_) => out.push(Problem::said(
                format!("{pointer}/otherField"),
                "incompatible_types",
                "types_differ",
                &[],
            )),
            None => out.push(Problem::said(
                format!("{pointer}/otherField"),
                "invalid_value",
                "unknown_field",
                &[("field", other.to_string())],
            )),
        }
    }
    if let Some(value) = &leaf.value {
        check_value_type(t, &leaf.operator, value, pointer, out);
    }
}

fn check_value_type(
    t: FieldType,
    operator: &str,
    value: &Value,
    pointer: &str,
    out: &mut Vec<Problem>,
) {
    let many = matches!(operator, "in" | "notIn" | "hasAny" | "hasAll" | "hasNone");
    let ok = if many {
        value.as_array().is_some_and(|a| {
            !a.is_empty() && a.len() <= 100 && a.iter().all(|v| scalar_ok(t, operator, v))
        })
    } else {
        scalar_ok(t, operator, value)
    };
    if !ok {
        out.push(Problem::said(
            format!("{pointer}/value"),
            "invalid_value",
            "value_unfit",
            &[],
        ));
    }
}

fn scalar_ok(t: FieldType, operator: &str, v: &Value) -> bool {
    match t {
        FieldType::Text | FieldType::Enum => v.as_str().is_some_and(|s| s.chars().count() <= 500),
        FieldType::Ref | FieldType::User | FieldType::UserSet | FieldType::Set => {
            v.as_str().is_some_and(|s| Uuid::parse_str(s).is_ok())
        }
        FieldType::Number => v.is_number(),
        FieldType::Date => match operator {
            "withinDays" | "lastDays" => v.as_u64().is_some_and(|n| n <= 3650),
            _ => v
                .as_str()
                .is_some_and(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()),
        },
    }
}

/// Every text in `params` is length-limited, and every `{{variable}}` in it is well formed.
fn check_texts(value: &Value, pointer: &str, out: &mut Vec<Problem>) {
    match value {
        Value::String(s) => {
            if s.chars().count() > MAX_TEXT {
                out.push(Problem::said(
                    pointer,
                    "limit_exceeded",
                    "text_too_long",
                    &[("max", MAX_TEXT.to_string())],
                ));
            }
            for name in variables_in(s) {
                let base = name.split('|').next().unwrap_or("").trim().to_string();
                if !variable_is_well_formed(&base) {
                    out.push(Problem::said(
                        pointer,
                        "invalid_variable",
                        "unknown_variable",
                        &[("name", base.to_string())],
                    ));
                }
            }
        }
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                check_texts(item, &format!("{pointer}/{i}"), out);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                check_texts(v, &format!("{pointer}/{k}"), out);
            }
        }
        _ => {}
    }
}

/// The `{{...}}` references in a text, trimmed.
pub fn variables_in(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else { break };
        found.push(after[..end].trim().to_string());
        rest = &after[end + 2..];
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event_rule() -> Value {
        json!({
            "schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed"},
            "branches": [{"name": "notify", "actions": [{"kind": "comment", "params": {"text": "moved by {{actor.name}}"}}]}],
            "scope": {"projectIds": [], "channelIds": []}
        })
    }

    #[test]
    fn a_plain_event_rule_is_valid() {
        let d = parse(&event_rule()).unwrap();
        assert_eq!(event_kind(&d), Some("ticket.status_changed"));
        assert!(!d.settings.allow_chain, "chaining is off by default");
        assert_eq!(d.settings.max_depth, DEFAULT_MAX_DEPTH);
    }

    #[test]
    fn unknown_keys_and_kinds_are_rejected() {
        let mut v = event_rule();
        v["surprise"] = json!(1);
        assert_eq!(parse(&v).unwrap_err()[0].code, "invalid_definition");
        let mut v = event_rule();
        v["trigger"]["eventKind"] = json!("ticket.exploded");
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/trigger/eventKind");
        let mut v = event_rule();
        v["branches"][0]["actions"][0]["kind"] = json!("delete_everything");
        assert_eq!(
            parse(&v).unwrap_err()[0].pointer,
            "/branches/0/actions/0/kind"
        );
    }

    #[test]
    fn a_rule_needs_a_branch_and_an_action() {
        let mut v = event_rule();
        v["branches"] = json!([]);
        assert_eq!(parse(&v).unwrap_err()[0].code, "missing_input");
        let mut v = event_rule();
        v["branches"][0]["actions"] = json!([]);
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/branches/0/actions");
    }

    #[test]
    fn operators_follow_the_field_type() {
        let mut v = event_rule();
        v["branches"][0]["when"] =
            json!({"field": "priority", "operator": "contains", "value": "HIGH"});
        assert_eq!(parse(&v).unwrap_err()[0].code, "invalid_operator");
        v["branches"][0]["when"] = json!({"field": "priority", "operator": "is", "value": "HIGH"});
        assert!(parse(&v).is_ok());
        // A valueless operator takes no value; a valued one needs exactly one source.
        v["branches"][0]["when"] =
            json!({"field": "assignee", "operator": "isEmpty", "value": "x"});
        assert!(parse(&v).is_err());
        v["branches"][0]["when"] = json!({"field": "priority", "operator": "is"});
        assert_eq!(parse(&v).unwrap_err()[0].code, "missing_input");
    }

    #[test]
    fn field_comparison_needs_compatible_types() {
        let mut v = event_rule();
        v["branches"][0]["when"] =
            json!({"field": "assignee", "operator": "is", "otherField": "requester"});
        assert!(parse(&v).is_ok());
        v["branches"][0]["when"] =
            json!({"field": "assignee", "operator": "is", "otherField": "dueOn"});
        assert_eq!(parse(&v).unwrap_err()[0].code, "incompatible_types");
    }

    #[test]
    fn change_operators_need_an_event_trigger() {
        let mut v = event_rule();
        v["branches"][0]["when"] =
            json!({"field": "status", "operator": "changedTo", "value": Uuid::new_v4()});
        assert!(parse(&v).is_ok());
        v["trigger"] = json!({"kind": "MANUAL", "targetKind": "TICKET"});
        assert_eq!(parse(&v).unwrap_err()[0].code, "invalid_operator");
    }

    #[test]
    fn schedules_need_time_zone_and_valid_time() {
        let mut v = event_rule();
        v["trigger"] = json!({"kind": "SCHEDULE", "every": {"kind": "WEEKLY", "days": [1, 3]}, "time": "09:00"});
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/settings/timeZone");
        v["settings"] = json!({"timeZone": "Asia/Seoul"});
        assert!(parse(&v).is_ok());
        v["trigger"]["time"] = json!("9:00");
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/trigger/time");
        v["trigger"]["time"] = json!("09:00");
        v["trigger"]["every"] = json!({"kind": "MONTHLY", "day": 31});
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/trigger/every/day");
    }

    #[test]
    fn limits_hold() {
        let mut v = event_rule();
        v["settings"] = json!({"maxDepth": 6});
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/settings/maxDepth");
        let mut v = event_rule();
        let actions: Vec<Value> = (0..21).map(|_| json!({"kind": "archive"})).collect();
        v["branches"][0]["actions"] = json!(actions);
        assert_eq!(parse(&v).unwrap_err()[0].code, "limit_exceeded");
        let mut v = event_rule();
        v["branches"][0]["actions"][0]["params"]["text"] = json!("x".repeat(MAX_TEXT + 1));
        assert_eq!(parse(&v).unwrap_err()[0].code, "limit_exceeded");
    }

    #[test]
    fn an_action_may_name_the_parent_only_when_it_works_on_one_ticket() {
        let mut v = event_rule();
        v["branches"][0]["actions"][0]["target"] = json!("parent");
        assert!(parse(&v).is_ok(), "a comment can go to the parent");
        v["branches"][0]["actions"][0] = json!({"kind": "send_channel_message", "target": "parent",
            "params": {"channelId": Uuid::new_v4(), "text": "x"}});
        assert_eq!(
            parse(&v).unwrap_err()[0].pointer,
            "/branches/0/actions/0/target"
        );
        v["branches"][0]["actions"][0] =
            json!({"kind": "comment", "target": "sibling", "params": {"text": "x"}});
        assert_eq!(parse(&v).unwrap_err()[0].code, "invalid_value");
    }

    #[test]
    fn a_search_is_bounded_judges_one_ticket_and_the_matching_context_needs_it() {
        let mut v = event_rule();
        v["search"] = json!({"limit": 51, "filter": {"field": "priority", "operator": "is", "value": "HIGH"}});
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/search/limit");
        v["search"] = json!({"limit": 5, "filter": {"context": "PARENT", "field": "priority", "operator": "is", "value": "HIGH"}});
        assert_eq!(parse(&v).unwrap_err()[0].pointer, "/search/filter");
        v["search"] =
            json!({"limit": 5, "filter": {"field": "priority", "operator": "is", "value": "HIGH"}});
        assert!(parse(&v).is_ok());
        let mut w = event_rule();
        w["branches"][0]["when"] = json!({"context": "MATCHING", "quantifier": "ANY", "field": "priority", "operator": "is", "value": "HIGH"});
        assert_eq!(parse(&w).unwrap_err()[0].pointer, "/search");
        w["search"] = v["search"].clone();
        assert!(parse(&w).is_ok());
    }

    #[test]
    fn variables_are_checked_for_shape() {
        let mut v = event_rule();
        v["branches"][0]["actions"][0]["params"]["text"] = json!("{{ticket.key}} {{nonsense.x}}");
        let problems = parse(&v).unwrap_err();
        assert_eq!(problems[0].code, "invalid_variable");
        assert_eq!(
            variables_in("a {{ x.y }} b {{z|default:\"q\"}}"),
            vec!["x.y", "z|default:\"q\""]
        );
    }

    #[test]
    fn scope_hash_ignores_order_and_duplicates() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let one = Scope {
            project_ids: vec![a, b, a],
            ..Scope::default()
        };
        let two = Scope {
            project_ids: vec![b, a],
            ..Scope::default()
        };
        assert_eq!(one.hash(), two.hash());
        assert_ne!(
            one.hash(),
            Scope {
                project_ids: vec![a],
                ..Scope::default()
            }
            .hash()
        );
    }

    #[test]
    fn nested_conditions_are_limited() {
        let mut cond = json!({"field": "priority", "operator": "is", "value": "HIGH"});
        for _ in 0..MAX_CONDITION_DEPTH {
            cond = json!({"op": "all", "children": [cond]});
        }
        let mut v = event_rule();
        v["branches"][0]["when"] = cond;
        assert_eq!(parse(&v).unwrap_err()[0].code, "limit_exceeded");
    }
}
