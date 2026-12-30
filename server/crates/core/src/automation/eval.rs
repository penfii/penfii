//! Condition evaluation: a pure function over data the engine has already loaded with the approver's
//! permissions. Nothing here reads the database, so a preview and a real run decide identically.
//!
//! Semantics decided in PFI-070 (shown in the editor's help):
//! - A ticket the approver cannot read, or one outside the approved scope, is *hidden*: it is not in the set, only
//!   counted. `ANY` holds only on a visible match. `ALL` and `NONE` do not hold when anything is hidden or the set
//!   was cut short. A truly empty set holds for `NONE` (nothing blocks) and not for `ALL` (an empty "all done" is
//!   not "done").
//! - A single context (parent) that is hidden or absent makes every comparison on it false, including negations.
//! - A missing value (no assignee) is "not equal" to anything and fails every positive comparison.

use std::collections::HashMap;

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Map, Value};

use super::definition::{
    Condition, Context, FieldType, Group, GroupOp, Leaf, Quantifier, Source, field_type,
};

/// One ticket as the evaluator sees it: field name to value (string, number, array of strings, or null).
pub type View = Map<String, Value>;

/// The tickets of a multi-ticket context, as far as the approver may see them.
#[derive(Debug, Clone, Default)]
pub struct ContextSet {
    pub items: Vec<View>,
    /// How many were left out because they are unreadable or out of scope. Never shown to anyone.
    pub hidden: usize,
    /// The set was cut at the engine's limit.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvalError {
    /// A variable the condition uses has no value; the run fails and says which.
    MissingVariable(String),
    /// A context the engine cannot load yet (or at all for this trigger).
    Unsupported(String),
}

pub struct Env<'a> {
    /// The ticket of the run now; `None` when it cannot be read (every comparison on it is false).
    pub current: Option<&'a View>,
    /// The event's before/after values of the ticket (event triggers only).
    pub before: Option<&'a View>,
    pub after: Option<&'a View>,
    pub sets: &'a HashMap<Context, ContextSet>,
    pub variables: &'a HashMap<String, Value>,
    /// Today in the rule's time zone, for date operators.
    pub today: NaiveDate,
    /// The day, in that zone, of each timestamp the condition compares (`days_of`).
    pub days: &'a Days,
}

/// An instant and the day it falls on in the rule's time zone.
pub type Days = HashMap<DateTime<Utc>, NaiveDate>;

/// The fields that hold an instant; `dueOn` is already a day.
const TIMESTAMP_FIELDS: [&str; 3] = ["createdAt", "updatedAt", "plannedStart"];

/// The fields and variables whose values `condition` compares as days.
fn compared_as_days<'a>(
    condition: &'a Condition,
    fields: &mut Vec<&'a str>,
    names: &mut Vec<&'a str>,
) {
    match condition {
        Condition::Group(group) => group
            .children
            .iter()
            .for_each(|child| compared_as_days(child, fields, names)),
        Condition::Not(n) => compared_as_days(&n.not, fields, names),
        Condition::Leaf(leaf) => {
            if !matches!(
                leaf.operator.as_str(),
                "before" | "after" | "on" | "withinDays" | "lastDays" | "overdue"
            ) {
                return;
            }
            fields.extend(
                std::iter::once(leaf.field.as_str())
                    .chain(leaf.other_field.as_deref())
                    .filter(|field| TIMESTAMP_FIELDS.contains(field)),
            );
            names.extend(leaf.variable.as_deref());
        }
    }
}

/// Whether `condition` asks about a field of the ticket that an event's `before`/`after` do not record.
pub fn reads_beyond_event(condition: &Condition) -> bool {
    match condition {
        Condition::Group(group) => group.children.iter().any(reads_beyond_event),
        Condition::Not(n) => reads_beyond_event(&n.not),
        Condition::Leaf(leaf) => std::iter::once(leaf.field.as_str())
            .chain(leaf.other_field.as_deref())
            .any(|field| !super::views::in_event_facts(field)),
    }
}

/// Whether `condition` compares a timestamp field of a ticket as a day.
pub fn compares_timestamps(condition: &Condition) -> bool {
    let (mut fields, mut names) = (Vec::new(), Vec::new());
    compared_as_days(condition, &mut fields, &mut names);
    !fields.is_empty()
}

fn instant(value: &Value) -> Option<DateTime<Utc>> {
    let at = DateTime::parse_from_rfc3339(value.as_str()?).ok()?;
    Some(at.with_timezone(&Utc))
}

/// The days of every timestamp that `conditions` compare in `views` and `variables`, on the wall clock of `zone`,
/// asked of PostgreSQL in one query; no query when they compare none. Every path that judges a condition (event,
/// run, schedule scan, search, preview) gets its days here, so they cannot differ.
pub async fn days_of<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    zone: &str,
    conditions: &[&Condition],
    views: &[&View],
    variables: &HashMap<String, Value>,
) -> Result<Days, sqlx::Error> {
    let mut days = Days::new();
    add_days(executor, zone, conditions, views, variables, &mut days).await?;
    Ok(days)
}

/// `days_of`, asking only for the instants `days` does not have yet.
pub async fn add_days<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    zone: &str,
    conditions: &[&Condition],
    views: &[&View],
    variables: &HashMap<String, Value>,
    days: &mut Days,
) -> Result<(), sqlx::Error> {
    let (mut fields, mut names) = (Vec::new(), Vec::new());
    for condition in conditions {
        compared_as_days(condition, &mut fields, &mut names);
    }
    let mut instants: Vec<DateTime<Utc>> = views
        .iter()
        .flat_map(|view| fields.iter().filter_map(|field| view.get(*field)))
        .chain(names.iter().filter_map(|name| variables.get(*name)))
        .filter_map(instant)
        .filter(|at| !days.contains_key(at))
        .collect();
    instants.sort_unstable();
    instants.dedup();
    if instants.is_empty() {
        return Ok(());
    }
    let rows: Vec<(DateTime<Utc>, NaiveDate)> = sqlx::query_as(
        "SELECT u.at, (u.at AT TIME ZONE $2)::date FROM unnest($1::timestamptz[]) AS u(at)",
    )
    .bind(&instants)
    .bind(zone)
    .fetch_all(executor)
    .await?;
    days.extend(rows);
    Ok(())
}

/// Whether judging this condition asks what day it is: the date operators of `matches_one` that use `today`.
pub fn reads_today(condition: &Condition) -> bool {
    match condition {
        Condition::Group(group) => group.children.iter().any(reads_today),
        Condition::Not(n) => reads_today(&n.not),
        Condition::Leaf(leaf) => {
            matches!(
                leaf.operator.as_str(),
                "overdue" | "withinDays" | "lastDays"
            )
        }
    }
}

pub fn evaluate(condition: &Condition, env: &Env) -> Result<bool, EvalError> {
    match condition {
        Condition::Group(Group { op, children }) => {
            let mut results = Vec::with_capacity(children.len());
            for child in children {
                results.push(evaluate(child, env)?);
            }
            Ok(match op {
                GroupOp::All => results.iter().all(|r| *r),
                GroupOp::Any => results.iter().any(|r| *r),
                GroupOp::None => !results.iter().any(|r| *r),
            })
        }
        Condition::Not(n) => Ok(!evaluate(&n.not, env)?),
        Condition::Leaf(leaf) => eval_leaf(leaf, env),
    }
}

fn eval_leaf(leaf: &Leaf, env: &Env) -> Result<bool, EvalError> {
    let Some(t) = field_type(&leaf.field) else {
        return Ok(false);
    };
    let rhs = match (&leaf.value, &leaf.variable) {
        (Some(v), _) => Some(v.clone()),
        (None, Some(name)) => Some(
            env.variables
                .get(name)
                .cloned()
                .ok_or_else(|| EvalError::MissingVariable(name.clone()))?,
        ),
        _ => None,
    };
    match leaf.context {
        Context::Current => {
            // Event-time values for before/after; the ticket as it is now otherwise.
            let (base, before, after) = (env.current, env.before, env.after);
            // A field the event does not record (the description) is read from the ticket as it is now.
            let (before, after) = if super::views::in_event_facts(&leaf.field) {
                (before, after)
            } else {
                (None, None)
            };
            let view = match leaf.source {
                Source::Before => before,
                Source::After => after.or(base),
            };
            // Without an event, `current` is both sides of a (never used) change.
            let Some(view) = view.or(base) else {
                return Ok(false);
            };
            Ok(matches_one(
                view,
                before.or(base),
                after.or(base),
                leaf,
                t,
                rhs.as_ref(),
                env,
            ))
        }
        Context::Parent => {
            let Some(set) = env.sets.get(&Context::Parent) else {
                return Err(EvalError::Unsupported("parent".into()));
            };
            if set.hidden > 0 || set.items.is_empty() {
                return Ok(false);
            }
            Ok(matches_one(
                &set.items[0],
                None,
                None,
                leaf,
                t,
                rhs.as_ref(),
                env,
            ))
        }
        context => {
            let Some(set) = env.sets.get(&context) else {
                return Err(EvalError::Unsupported(format!("{context:?}")));
            };
            let matched = set
                .items
                .iter()
                .filter(|item| {
                    let rhs = rhs.as_ref();
                    matches_one(item, None, None, leaf, t, rhs, env)
                })
                .count();
            let complete = set.hidden == 0 && !set.truncated;
            Ok(match leaf.quantifier {
                Quantifier::Any => matched > 0,
                Quantifier::All => complete && !set.items.is_empty() && matched == set.items.len(),
                Quantifier::None => complete && matched == 0,
            })
        }
    }
}

fn get<'a>(view: &'a View, field: &str) -> &'a Value {
    view.get(field).unwrap_or(&Value::Null)
}

fn is_empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        _ => false,
    }
}

fn as_set(v: &Value) -> Vec<&Value> {
    match v {
        Value::Array(items) => items.iter().collect(),
        Value::Null => Vec::new(),
        other => vec![other],
    }
}

fn list_of(v: &Value) -> Vec<Value> {
    match v {
        Value::Array(a) => a.clone(),
        other => vec![other.clone()],
    }
}

fn parse_date(v: &Value, days: &Days) -> Option<NaiveDate> {
    if let Some(day) = instant(v).and_then(|at| days.get(&at)) {
        return Some(*day);
    }
    let s = v.as_str()?;
    NaiveDate::parse_from_str(s.get(..10)?, "%Y-%m-%d").ok()
}

fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

/// One comparison of one ticket's field.
fn matches_one(
    view: &View,
    before: Option<&View>,
    after: Option<&View>,
    leaf: &Leaf,
    t: FieldType,
    rhs: Option<&Value>,
    env: &Env,
) -> bool {
    let (today, days) = (env.today, env.days);
    let value = get(view, &leaf.field);
    let operator = leaf.operator.as_str();
    // A field-to-field comparison reads the other field of the same ticket.
    let other;
    let rhs = match (&leaf.other_field, rhs) {
        (Some(f), _) => {
            // The ticket's own other field may be one an event does not record: it is read from the ticket.
            let from = match env.current {
                Some(now)
                    if leaf.context == Context::Current && !super::views::in_event_facts(f) =>
                {
                    now
                }
                _ => view,
            };
            other = get(from, f).clone();
            Some(&other)
        }
        (None, r) => r,
    };
    match operator {
        "changed" | "changedFrom" | "changedTo" => {
            let (Some(b), Some(a)) = (before, after) else {
                return false;
            };
            // What a side did not record is not known to have changed.
            if !b.contains_key(&leaf.field) || !a.contains_key(&leaf.field) {
                return false;
            }
            let (bv, av) = (get(b, &leaf.field), get(a, &leaf.field));
            let differs = bv != av;
            match operator {
                "changed" => differs,
                "changedFrom" => differs && rhs.is_some_and(|r| same(t, bv, r)),
                _ => differs && rhs.is_some_and(|r| same(t, av, r)),
            }
        }
        "isEmpty" => is_empty(value),
        "isNotEmpty" => !is_empty(value),
        "overdue" => parse_date(value, days).is_some_and(|d| d < today),
        _ => {
            let Some(rhs) = rhs else { return false };
            match (t, operator) {
                (FieldType::Text, "equals") => {
                    value.as_str().is_some_and(|s| Some(s) == rhs.as_str())
                }
                (FieldType::Text, "notEquals") => value.as_str() != rhs.as_str(),
                (FieldType::Text, "contains") => text_has(value, rhs),
                (FieldType::Text, "notContains") => !text_has(value, rhs),
                (FieldType::Text, "startsWith") => match (value.as_str(), rhs.as_str()) {
                    (Some(s), Some(p)) => s.to_lowercase().starts_with(&p.to_lowercase()),
                    _ => false,
                },
                (_, "is") => !is_empty(value) && same(t, value, rhs),
                (_, "isNot") => is_empty(value) || !same(t, value, rhs),
                (_, "in") => !is_empty(value) && list_of(rhs).iter().any(|r| same(t, value, r)),
                (_, "notIn") => is_empty(value) || !list_of(rhs).iter().any(|r| same(t, value, r)),
                (FieldType::Set | FieldType::UserSet, "hasAny") => {
                    let have = as_set(value);
                    list_of(rhs).iter().any(|r| have.contains(&r))
                }
                (FieldType::Set | FieldType::UserSet, "hasAll") => {
                    let have = as_set(value);
                    let want = list_of(rhs);
                    !want.is_empty() && want.iter().all(|r| have.contains(&r))
                }
                (FieldType::Set | FieldType::UserSet, "hasNone") => {
                    let have = as_set(value);
                    !list_of(rhs).iter().any(|r| have.contains(&r))
                }
                (FieldType::Date, "before") => cmp_date(value, rhs, days, |a, b| a < b),
                (FieldType::Date, "after") => cmp_date(value, rhs, days, |a, b| a > b),
                (FieldType::Date, "on") => cmp_date(value, rhs, days, |a, b| a == b),
                (FieldType::Date, "withinDays") => match (parse_date(value, days), rhs.as_u64()) {
                    (Some(d), Some(n)) => d >= today && d <= today + chrono::Days::new(n),
                    _ => false,
                },
                (FieldType::Date, "lastDays") => match (parse_date(value, days), rhs.as_u64()) {
                    (Some(d), Some(n)) => d <= today && d >= today - chrono::Days::new(n),
                    _ => false,
                },
                (FieldType::Number, "eq") => cmp_num(value, rhs, |a, b| a == b),
                (FieldType::Number, "ne") => !cmp_num(value, rhs, |a, b| a == b),
                (FieldType::Number, "gt") => cmp_num(value, rhs, |a, b| a > b),
                (FieldType::Number, "gte") => cmp_num(value, rhs, |a, b| a >= b),
                (FieldType::Number, "lt") => cmp_num(value, rhs, |a, b| a < b),
                (FieldType::Number, "lte") => cmp_num(value, rhs, |a, b| a <= b),
                _ => false,
            }
        }
    }
}

/// Equality that treats a one-item set like its item and numbers by value.
fn same(t: FieldType, a: &Value, b: &Value) -> bool {
    match t {
        FieldType::Number => matches!((number(a), number(b)), (Some(x), Some(y)) if x == y),
        FieldType::Text => a.as_str().is_some_and(|x| Some(x) == b.as_str()),
        _ => a == b,
    }
}

fn text_has(value: &Value, rhs: &Value) -> bool {
    match (value.as_str(), rhs.as_str()) {
        (Some(v), Some(needle)) => v.to_lowercase().contains(&needle.to_lowercase()),
        _ => false,
    }
}

fn cmp_date(
    value: &Value,
    rhs: &Value,
    days: &Days,
    f: impl Fn(NaiveDate, NaiveDate) -> bool,
) -> bool {
    matches!((parse_date(value, days), parse_date(rhs, days)), (Some(a), Some(b)) if f(a, b))
}

fn cmp_num(value: &Value, rhs: &Value, f: impl Fn(f64, f64) -> bool) -> bool {
    matches!((number(value), number(rhs)), (Some(a), Some(b)) if f(a, b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn view(v: Value) -> View {
        v.as_object().unwrap().clone()
    }

    fn cond(v: Value) -> Condition {
        serde_json::from_value(v).unwrap()
    }

    fn run(
        c: Value,
        current: &View,
        before: Option<&View>,
        after: Option<&View>,
        sets: &HashMap<Context, ContextSet>,
    ) -> Result<bool, EvalError> {
        let vars: HashMap<String, Value> =
            [("event.before.assignee".to_string(), json!("u1"))].into();
        let env = Env {
            current: Some(current),
            before,
            after,
            sets,
            variables: &vars,
            today: NaiveDate::from_ymd_opt(2026, 12, 9).unwrap(),
            days: &Days::new(),
        };
        evaluate(&cond(c), &env)
    }

    fn plain(c: Value, current: &View) -> bool {
        run(c, current, None, None, &HashMap::new()).unwrap()
    }

    #[test]
    fn simple_operators_per_type() {
        let t = view(
            json!({"priority": "HIGH", "assignee": null, "labels": ["a", "b"], "dueOn": "2026-12-01", "estimate": 5, "title": "Fix the Login bug"}),
        );
        assert!(plain(
            json!({"field": "priority", "operator": "is", "value": "HIGH"}),
            &t
        ));
        assert!(plain(
            json!({"field": "priority", "operator": "in", "value": ["LOW", "HIGH"]}),
            &t
        ));
        assert!(plain(
            json!({"field": "assignee", "operator": "isEmpty"}),
            &t
        ));
        assert!(
            plain(
                json!({"field": "assignee", "operator": "isNot", "value": "u9"}),
                &t
            ),
            "no assignee is not u9"
        );
        assert!(!plain(
            json!({"field": "assignee", "operator": "is", "value": "u9"}),
            &t
        ));
        assert!(plain(
            json!({"field": "labels", "operator": "hasAll", "value": ["a", "b"]}),
            &t
        ));
        assert!(plain(
            json!({"field": "labels", "operator": "hasNone", "value": ["z"]}),
            &t
        ));
        assert!(plain(json!({"field": "dueOn", "operator": "overdue"}), &t));
        assert!(plain(
            json!({"field": "dueOn", "operator": "before", "value": "2026-12-05"}),
            &t
        ));
        assert!(plain(
            json!({"field": "estimate", "operator": "gte", "value": 5}),
            &t
        ));
        assert!(plain(
            json!({"field": "title", "operator": "contains", "value": "login"}),
            &t
        ));
        assert!(!plain(
            json!({"field": "title", "operator": "equals", "value": "login"}),
            &t
        ));
    }

    #[test]
    fn groups_negation_and_missing_variables() {
        let t = view(json!({"priority": "HIGH", "assignee": "u1"}));
        let p = json!({"field": "priority", "operator": "is", "value": "HIGH"});
        let a = json!({"field": "assignee", "operator": "is", "value": "u2"});
        assert!(plain(
            json!({"op": "any", "children": [p.clone(), a.clone()]}),
            &t
        ));
        assert!(!plain(
            json!({"op": "all", "children": [p.clone(), a.clone()]}),
            &t
        ));
        assert!(plain(json!({"op": "none", "children": [a.clone()]}), &t));
        assert!(plain(json!({"not": a}), &t));
        assert!(plain(
            json!({"field": "assignee", "operator": "is", "variable": "event.before.assignee"}),
            &t
        ));
        let missing = run(
            json!({"field": "assignee", "operator": "is", "variable": "event.after.assignee"}),
            &t,
            None,
            None,
            &HashMap::new(),
        );
        assert_eq!(
            missing,
            Err(EvalError::MissingVariable("event.after.assignee".into()))
        );
    }

    #[test]
    fn change_operators_read_before_and_after() {
        let (before, after) = (
            view(json!({"status": "todo"})),
            view(json!({"status": "doing"})),
        );
        let c = |v: Value| run(v, &after, Some(&before), Some(&after), &HashMap::new()).unwrap();
        assert!(c(json!({"field": "status", "operator": "changed"})));
        assert!(c(
            json!({"field": "status", "operator": "changedTo", "value": "doing"})
        ));
        assert!(c(
            json!({"field": "status", "operator": "changedFrom", "value": "todo"})
        ));
        assert!(!c(
            json!({"field": "status", "operator": "changedTo", "value": "todo"})
        ));
        // `source: BEFORE` compares the old value.
        assert!(c(
            json!({"field": "status", "operator": "is", "value": "todo", "source": "BEFORE"})
        ));
        assert!(!c(
            json!({"field": "status", "operator": "is", "value": "todo"})
        ));
        let same = view(json!({"status": "doing"}));
        assert!(
            !run(
                json!({"field": "status", "operator": "changed"}),
                &same,
                Some(&same),
                Some(&same),
                &HashMap::new()
            )
            .unwrap()
        );
    }

    #[test]
    fn hidden_and_empty_sets_are_judged_conservatively() {
        let done = view(json!({"statusCategory": "DONE"}));
        let open = view(json!({"statusCategory": "IN_PROGRESS"}));
        let t = view(json!({}));
        let all_done = json!({"context": "CHILDREN", "quantifier": "ALL", "field": "statusCategory", "operator": "is", "value": "DONE"});
        let none_open = json!({"context": "CHILDREN", "quantifier": "NONE", "field": "statusCategory", "operator": "is", "value": "IN_PROGRESS"});
        let any_done = json!({"context": "CHILDREN", "quantifier": "ANY", "field": "statusCategory", "operator": "is", "value": "DONE"});
        let sets =
            |items: Vec<View>, hidden: usize, truncated: bool| -> HashMap<Context, ContextSet> {
                [(
                    Context::Children,
                    ContextSet {
                        items,
                        hidden,
                        truncated,
                    },
                )]
                .into()
            };
        let eval = |c: &Value, s: &HashMap<Context, ContextSet>| {
            run(c.clone(), &t, None, None, s).unwrap()
        };
        // Everything visible and done.
        assert!(eval(
            &all_done,
            &sets(vec![done.clone(), done.clone()], 0, false)
        ));
        // One child is hidden: "all done" and "none open" cannot be confirmed; "any done" still holds on a visible match.
        assert!(!eval(&all_done, &sets(vec![done.clone()], 1, false)));
        assert!(!eval(&none_open, &sets(vec![done.clone()], 1, false)));
        assert!(eval(&any_done, &sets(vec![done.clone()], 1, false)));
        // A cut-short set is as unsure as a hidden one.
        assert!(!eval(&all_done, &sets(vec![done.clone()], 0, true)));
        // Truly empty: nothing blocks (NONE), but an empty "all done" is not done (ALL).
        assert!(eval(&none_open, &sets(vec![], 0, false)));
        assert!(!eval(&all_done, &sets(vec![], 0, false)));
        assert!(!eval(&any_done, &sets(vec![], 0, false)));
        // A visible open child breaks both.
        assert!(!eval(&all_done, &sets(vec![done, open.clone()], 0, false)));
        assert!(!eval(&none_open, &sets(vec![open], 0, false)));
    }

    #[test]
    fn a_hidden_parent_makes_every_comparison_false_even_negations() {
        let t = view(json!({}));
        let parent =
            json!({"context": "PARENT", "field": "priority", "operator": "isNot", "value": "LOW"});
        let hidden: HashMap<Context, ContextSet> = [(
            Context::Parent,
            ContextSet {
                items: vec![],
                hidden: 1,
                truncated: false,
            },
        )]
        .into();
        assert!(!run(parent.clone(), &t, None, None, &hidden).unwrap());
        let visible: HashMap<Context, ContextSet> = [(
            Context::Parent,
            ContextSet {
                items: vec![view(json!({"priority": "HIGH"}))],
                hidden: 0,
                truncated: false,
            },
        )]
        .into();
        assert!(run(parent, &t, None, None, &visible).unwrap());
    }

    #[test]
    fn contexts_the_engine_has_not_loaded_are_reported_not_guessed() {
        let t = view(json!({}));
        let c = json!({"context": "MIRROR_PLACEMENTS", "quantifier": "ANY", "field": "priority", "operator": "is", "value": "HIGH"});
        assert!(matches!(
            run(c, &t, None, None, &HashMap::new()),
            Err(EvalError::Unsupported(_))
        ));
    }

    #[test]
    fn only_a_date_operator_relative_to_today_reads_the_day() {
        let reads = |c: Value| reads_today(&serde_json::from_value(c).unwrap());
        for operator in ["overdue", "withinDays", "lastDays"] {
            assert!(reads(
                json!({"field": "dueOn", "operator": operator, "value": 3})
            ));
        }
        assert!(reads(json!({"op": "any", "children": [
            {"field": "priority", "operator": "is", "value": "HIGH"},
            {"not": {"field": "dueOn", "operator": "overdue"}}]})));
        assert!(!reads(json!({"op": "all", "children": [
            {"field": "priority", "operator": "changedTo", "value": "HIGH"},
            {"field": "dueOn", "operator": "before", "value": "2026-12-12"}]})));
    }

    #[test]
    fn field_to_field_and_dates_relative_to_today() {
        let t = view(json!({"assignee": "u1", "requester": "u1", "dueOn": "2026-12-12"}));
        assert!(plain(
            json!({"field": "assignee", "operator": "is", "otherField": "requester"}),
            &t
        ));
        assert!(plain(
            json!({"field": "dueOn", "operator": "withinDays", "value": 3}),
            &t
        ));
        assert!(!plain(
            json!({"field": "dueOn", "operator": "withinDays", "value": 2}),
            &t
        ));
        assert!(!plain(json!({"field": "dueOn", "operator": "overdue"}), &t));
    }

    // PFI-341: every kind a rule can be written with is evaluated here, and each must both hold and not hold. The lists
    // are walked through exhaustive matches, so a new kind does not compile, or fails, until it has its case.
    use super::super::definition::operators;

    fn next_type(t: FieldType) -> Option<FieldType> {
        match t {
            FieldType::Text => Some(FieldType::Enum),
            FieldType::Enum => Some(FieldType::Ref),
            FieldType::Ref => Some(FieldType::User),
            FieldType::User => Some(FieldType::UserSet),
            FieldType::UserSet => Some(FieldType::Set),
            FieldType::Set => Some(FieldType::Date),
            FieldType::Date => Some(FieldType::Number),
            FieldType::Number => None,
        }
    }

    /// The value compared with, the field's (before, after) for which the condition holds, and those for which not.
    type Case = (Value, (Value, Value), (Value, Value));

    /// Today is 2026-12-09 (`run`).
    fn case(t: FieldType, operator: &str) -> Case {
        let now = |yes: Value, no: Value| ((yes.clone(), yes), (no.clone(), no));
        let change = |yes: (Value, Value), no: (Value, Value)| (yes, no);
        let (rhs, (holds, fails)) = match (t, operator) {
            (_, "isEmpty") => (Value::Null, now(Value::Null, json!("x"))),
            (_, "isNotEmpty") => (Value::Null, now(json!("x"), Value::Null)),
            (_, "changed") => (
                Value::Null,
                change((json!("a"), json!("b")), (json!("a"), json!("a"))),
            ),
            (_, "changedFrom") => (
                json!("a"),
                change((json!("a"), json!("b")), (json!("b"), json!("a"))),
            ),
            (_, "changedTo") => (
                json!("b"),
                change((json!("a"), json!("b")), (json!("b"), json!("a"))),
            ),
            (FieldType::Text, "equals") => (json!("abc"), now(json!("abc"), json!("abcd"))),
            (FieldType::Text, "notEquals") => (json!("abc"), now(json!("abcd"), json!("abc"))),
            (FieldType::Text, "contains") => (json!("abc"), now(json!("The ABC"), json!("ab"))),
            (FieldType::Text, "notContains") => (json!("abc"), now(json!("ab"), json!("The ABC"))),
            (FieldType::Text, "startsWith") => (json!("abc"), now(json!("ABCdef"), json!("xabc"))),
            (_, "is") => (json!("a"), now(json!("a"), json!("b"))),
            (_, "isNot") => (json!("a"), now(json!("b"), json!("a"))),
            (_, "in") => (json!(["a", "b"]), now(json!("b"), json!("c"))),
            (_, "notIn") => (json!(["a", "b"]), now(json!("c"), json!("b"))),
            (FieldType::Set | FieldType::UserSet, "hasAny") => {
                (json!(["a", "b"]), now(json!(["b"]), json!(["c"])))
            }
            (FieldType::Set | FieldType::UserSet, "hasAll") => {
                (json!(["a", "b"]), now(json!(["a", "b", "c"]), json!(["a"])))
            }
            (FieldType::Set | FieldType::UserSet, "hasNone") => {
                (json!(["a", "b"]), now(json!(["c"]), json!(["a", "c"])))
            }
            (FieldType::Date, "before") => (
                json!("2026-12-09"),
                now(json!("2026-12-08"), json!("2026-12-09")),
            ),
            (FieldType::Date, "after") => (
                json!("2026-12-09"),
                now(json!("2026-12-10"), json!("2026-12-09")),
            ),
            (FieldType::Date, "on") => (
                json!("2026-12-09"),
                now(json!("2026-12-09"), json!("2026-12-10")),
            ),
            (FieldType::Date, "withinDays") => {
                (json!(2), now(json!("2026-12-11"), json!("2026-12-12")))
            }
            (FieldType::Date, "lastDays") => {
                (json!(2), now(json!("2026-12-07"), json!("2026-12-06")))
            }
            (FieldType::Date, "overdue") => {
                (Value::Null, now(json!("2026-12-08"), json!("2026-12-09")))
            }
            (FieldType::Number, "eq") => (json!(3), now(json!(3), json!(4))),
            (FieldType::Number, "ne") => (json!(3), now(json!(4), json!(3))),
            (FieldType::Number, "gt") => (json!(3), now(json!(4), json!(3))),
            (FieldType::Number, "gte") => (json!(3), now(json!(3), json!(2))),
            (FieldType::Number, "lt") => (json!(3), now(json!(2), json!(3))),
            (FieldType::Number, "lte") => (json!(3), now(json!(3), json!(4))),
            (_, other) => {
                panic!("no case for the operator {other}: add one that holds and one that does not")
            }
        };
        (rhs, holds, fails)
    }

    #[test]
    fn every_operator_of_every_field_type_holds_and_does_not() {
        let mut t = Some(FieldType::Text);
        while let Some(kind) = t {
            let field = match kind {
                FieldType::Text => "title",
                FieldType::Enum => "priority",
                FieldType::Ref => "status",
                FieldType::User => "assignee",
                FieldType::UserSet => "watchers",
                FieldType::Set => "labels",
                FieldType::Date => "dueOn",
                FieldType::Number => "estimate",
            };
            for operator in operators(kind) {
                let (rhs, holds, fails) = case(kind, operator);
                let mut leaf = json!({"field": field, "operator": operator});
                if !rhs.is_null() {
                    leaf["value"] = rhs;
                }
                // No event records the watchers' values, so their change never holds (reported with PFI-341).
                let recorded = kind != FieldType::UserSet || *operator != "changed";
                for ((before, after), expected) in [(holds, recorded), (fails, false)] {
                    let (before, after) =
                        (view(json!({field: before})), view(json!({field: after})));
                    let found = run(
                        leaf.clone(),
                        &after,
                        Some(&before),
                        Some(&after),
                        &HashMap::new(),
                    )
                    .unwrap();
                    assert_eq!(
                        found, expected,
                        "{field} {operator}: {before:?} -> {after:?}"
                    );
                }
            }
            t = next_type(kind);
        }
    }

    #[test]
    fn a_change_of_the_requester_is_seen() {
        let (before, after) = (
            view(json!({"requester": "u1"})),
            view(json!({"requester": "u2"})),
        );
        for (operator, value) in [
            ("changed", None),
            ("changedFrom", Some("u1")),
            ("changedTo", Some("u2")),
        ] {
            let leaf = json!({"field": "requester", "operator": operator, "value": value});
            assert!(
                run(leaf, &after, Some(&before), Some(&after), &HashMap::new()).unwrap(),
                "{operator}"
            );
        }
    }

    #[test]
    fn every_form_group_source_and_quantifier_holds_and_does_not() {
        let high = json!({"field": "priority", "operator": "is", "value": "HIGH"});
        let low = json!({"field": "priority", "operator": "is", "value": "LOW"});
        let now = view(json!({"priority": "HIGH"}));
        let before = view(json!({"priority": "LOW"}));
        let judge = |c: Value, sets: &HashMap<Context, ContextSet>| {
            run(c, &now, Some(&before), Some(&now), sets).unwrap()
        };
        let none = HashMap::new();

        let mut form = Some(cond(high.clone()));
        while let Some(kind) = form {
            let (holds, fails, next) = match kind {
                Condition::Leaf(_) => (high.clone(), low.clone(), Some(cond(json!({"not": high})))),
                Condition::Not(_) => (
                    json!({"not": low}),
                    json!({"not": high}),
                    Some(cond(json!({"op": "all", "children": []}))),
                ),
                Condition::Group(_) => (
                    json!({"op": "all", "children": [high]}),
                    json!({"op": "all", "children": [low]}),
                    None,
                ),
            };
            assert!(judge(holds.clone(), &none), "{holds}");
            assert!(!judge(fails.clone(), &none), "{fails}");
            form = next;
        }

        let mut group = Some(GroupOp::All);
        while let Some(op) = group {
            let (name, holds, fails, next) = match op {
                GroupOp::All => ("all", [&high, &high], [&high, &low], Some(GroupOp::Any)),
                GroupOp::Any => ("any", [&low, &high], [&low, &low], Some(GroupOp::None)),
                GroupOp::None => ("none", [&low, &low], [&low, &high], None),
            };
            assert!(
                judge(json!({"op": name, "children": holds}), &none),
                "{name}"
            );
            assert!(
                !judge(json!({"op": name, "children": fails}), &none),
                "{name}"
            );
            group = next;
        }

        let mut source = Some(Source::After);
        while let Some(side) = source {
            let (name, value, next) = match side {
                Source::After => ("AFTER", "HIGH", Some(Source::Before)),
                Source::Before => ("BEFORE", "LOW", None),
            };
            let other = if value == "HIGH" { "LOW" } else { "HIGH" };
            for (compared, expected) in [(value, true), (other, false)] {
                let leaf = json!({"source": name, "field": "priority", "operator": "is", "value": compared});
                assert_eq!(judge(leaf, &none), expected, "{name} {compared}");
            }
            source = next;
        }

        let mut quantifier = Some(Quantifier::Any);
        while let Some(how) = quantifier {
            let (name, holds, fails, next) = match how {
                Quantifier::Any => (
                    "ANY",
                    vec!["LOW", "HIGH"],
                    vec!["LOW"],
                    Some(Quantifier::All),
                ),
                Quantifier::All => (
                    "ALL",
                    vec!["HIGH", "HIGH"],
                    vec!["LOW", "HIGH"],
                    Some(Quantifier::None),
                ),
                Quantifier::None => ("NONE", vec!["LOW"], vec!["LOW", "HIGH"], None),
            };
            for (priorities, expected) in [(holds, true), (fails, false)] {
                let items = priorities
                    .iter()
                    .map(|p| view(json!({"priority": p})))
                    .collect();
                let sets = [(
                    Context::Children,
                    ContextSet {
                        items,
                        hidden: 0,
                        truncated: false,
                    },
                )]
                .into();
                let leaf = json!({"context": "CHILDREN", "quantifier": name, "field": "priority", "operator": "is", "value": "HIGH"});
                assert_eq!(judge(leaf, &sets), expected, "{name} {priorities:?}");
            }
            quantifier = next;
        }
    }
}
