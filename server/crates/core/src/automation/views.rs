//! Loading what conditions and variables read, always as the rule's approver and only inside the approved scope.
//!
//! A ticket the approver cannot read, or one in a Project outside the approved scope, is *hidden*: it is left out and
//! only counted (see `eval.rs`). Nothing here reveals that a hidden ticket exists.

use std::collections::{HashMap, HashSet};

use penfii_contracts::Ticket;
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::definition::{Condition, Context, Scope, Search};
use super::eval::{ContextSet, Env, View};
use crate::error::CoreError;

/// Most tickets a multi-ticket context loads; more counts as truncated.
pub const SET_LIMIT: usize = 50;

fn pick(map: &mut Map<String, Value>, name: &str, value: Option<Value>) {
    map.insert(name.to_string(), value.unwrap_or(Value::Null));
}

/// A ticket as the evaluator sees it, by the field names conditions use.
pub fn ticket_view(ticket: &Ticket, status_category: Option<&str>) -> View {
    let mut m = Map::new();
    pick(&mut m, "title", Some(json!(ticket.title)));
    // A condition reads what a person sees: the description's text without Markdown syntax (code text kept, as
    // search keeps it), never its source.
    pick(
        &mut m,
        "description",
        Some(json!(description_text(&ticket.description_md))),
    );
    pick(&mut m, "hierarchyKind", Some(json!(ticket.hierarchy_kind)));
    pick(&mut m, "status", Some(json!(ticket.status_id)));
    pick(&mut m, "statusCategory", status_category.map(|c| json!(c)));
    pick(
        &mut m,
        "priority",
        ticket.priority.as_ref().map(|p| json!(p)),
    );
    pick(&mut m, "assignee", ticket.assignee_id.map(|a| json!(a)));
    pick(
        &mut m,
        "type",
        ticket.ticket_type.as_ref().map(|t| json!(t.id)),
    );
    pick(
        &mut m,
        "labels",
        Some(json!(
            ticket.labels.iter().map(|l| l.id).collect::<Vec<_>>()
        )),
    );
    pick(&mut m, "dueOn", ticket.due_on.map(|d| json!(d.to_string())));
    pick(&mut m, "parent", ticket.parent_id.map(|p| json!(p)));
    pick(&mut m, "project", Some(json!(ticket.project_id)));
    pick(&mut m, "channel", ticket.channel_id.map(|c| json!(c)));
    pick(
        &mut m,
        "sprint",
        ticket.sprint.as_ref().map(|s| json!(s.id)),
    );
    pick(
        &mut m,
        "milestones",
        Some(json!(
            ticket.milestones.iter().map(|x| x.id).collect::<Vec<_>>()
        )),
    );
    pick(
        &mut m,
        "estimate",
        ticket.estimate.as_ref().map(|e| json!(e.value)),
    );
    pick(
        &mut m,
        "plannedStart",
        ticket.schedule.as_ref().map(|s| json!(s.planned_start_at)),
    );
    pick(&mut m, "createdAt", Some(json!(ticket.created_at)));
    pick(&mut m, "updatedAt", Some(json!(ticket.updated_at)));
    pick(
        &mut m,
        "childCount",
        Some(json!(ticket.child_summary.total)),
    );
    let open =
        ticket.child_summary.total - ticket.child_summary.done - ticket.child_summary.canceled;
    pick(&mut m, "openSubtasks", Some(json!(open)));
    // Stakeholders arrive with PFI-084; read them by name from the serialized ticket when they exist.
    let raw = serde_json::to_value(ticket).unwrap_or(Value::Null);
    for (field, key) in [("requester", "requesterId"), ("author", "authorId")] {
        pick(
            &mut m,
            field,
            raw.get(key).filter(|v| !v.is_null()).cloned(),
        );
    }
    pick(
        &mut m,
        "watchers",
        Some(raw.get("watcherIds").cloned().unwrap_or_else(|| json!([]))),
    );
    m
}

/// The fields an event's `before`/`after` facts record, with their key there (plus `labels` and `plannedStart`).
const FACT_FIELDS: [(&str, &str); 12] = [
    ("status", "statusId"),
    ("statusCategory", "statusCategory"),
    ("type", "typeId"),
    ("priority", "priority"),
    ("assignee", "assigneeId"),
    ("requester", "requesterId"),
    ("dueOn", "dueOn"),
    ("parent", "parentId"),
    ("title", "title"),
    ("project", "projectId"),
    ("channel", "channelId"),
    ("estimate", "estimateValue"),
];

/// Whether an event's facts record `field`; a field they do not (the description) is read from the ticket as it is.
pub fn in_event_facts(field: &str) -> bool {
    matches!(field, "labels" | "plannedStart") || FACT_FIELDS.iter().any(|(name, _)| *name == field)
}

/// A view from an event's `before`/`after` facts (the filterable fields `changes.rs` records).
pub fn facts_view(facts: &Value) -> View {
    let mut m = Map::new();
    let take = |key: &str| facts.get(key).filter(|v| !v.is_null()).cloned();
    for (field, key) in FACT_FIELDS {
        pick(&mut m, field, take(key));
    }
    pick(
        &mut m,
        "labels",
        Some(facts.get("labelIds").cloned().unwrap_or_else(|| json!([]))),
    );
    pick(
        &mut m,
        "plannedStart",
        facts
            .pointer("/schedule/plannedStartAt")
            .cloned()
            .filter(|v| !v.is_null()),
    );
    // A value the event did not record (an older revision) is left out, so that it is not seen as changed.
    if let Some(recorded) = facts.as_object() {
        let others = [("labels", "labelIds"), ("plannedStart", "schedule")];
        for (field, key) in FACT_FIELDS.into_iter().chain(others) {
            if !recorded.contains_key(key) {
                m.remove(field);
            }
        }
    }
    m
}

/// The contexts a definition's conditions read (other than the current ticket).
pub fn contexts_used(conditions: &[&Condition]) -> HashSet<Context> {
    fn walk(c: &Condition, out: &mut HashSet<Context>) {
        match c {
            Condition::Group(g) => g.children.iter().for_each(|c| walk(c, out)),
            Condition::Not(n) => walk(&n.not, out),
            Condition::Leaf(l) => {
                if l.context != Context::Current {
                    out.insert(l.context);
                }
            }
        }
    }
    let mut out = HashSet::new();
    conditions.iter().for_each(|c| walk(c, &mut out));
    out
}

pub async fn status_categories(
    pool: &PgPool,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, String>, CoreError> {
    let rows = sqlx::query("SELECT id, category FROM penfii.workflow_statuses WHERE id = ANY($1)")
        .bind(ids)
        .fetch_all(pool)
        .await?;
    rows.iter()
        .map(|r| Ok((r.try_get("id")?, r.try_get("category")?)))
        .collect::<Result<_, sqlx::Error>>()
        .map_err(Into::into)
}

/// The names behind the status ids of the ticket and of its event views, for `ticket.statusName` and the like.
/// Only statuses of a Project in the approved scope are named: a moved ticket's earlier Project may be outside it.
pub async fn status_names(
    pool: &PgPool,
    scope: &Scope,
    views: &[Option<&View>],
) -> Result<HashMap<Uuid, String>, CoreError> {
    let ids: Vec<Uuid> = views
        .iter()
        .flatten()
        .filter_map(|view| view.get("status").and_then(Value::as_str))
        .filter_map(|id| Uuid::parse_str(id).ok())
        .collect();
    let rows = sqlx::query(
        "SELECT id, name FROM penfii.workflow_statuses WHERE id = ANY($1) AND project_id = ANY($2)",
    )
    .bind(&ids)
    .bind(&scope.project_ids)
    .fetch_all(pool)
    .await?;
    rows.iter()
        .map(|r| Ok((r.try_get("id")?, r.try_get("name")?)))
        .collect::<Result<_, sqlx::Error>>()
        .map_err(Into::into)
}

/// The ticket as the approver may read it inside the scope, with its view; `None` when hidden.
pub async fn load_ticket(
    pool: &PgPool,
    approver: Uuid,
    scope: &Scope,
    ticket_id: Uuid,
) -> Result<Option<(Ticket, View)>, CoreError> {
    match crate::work::get_ticket(pool, approver, ticket_id).await {
        Ok(ticket) if scope.project_ids.contains(&ticket.project_id) => {
            let cats = status_categories(pool, &[ticket.status_id]).await?;
            let view = ticket_view(&ticket, cats.get(&ticket.status_id).map(String::as_str));
            Ok(Some((ticket, view)))
        }
        Ok(_) | Err(CoreError::NotFound) => Ok(None),
        Err(other) => Err(other),
    }
}

async fn related_ids(
    pool: &PgPool,
    ticket: Uuid,
    context: Context,
) -> Result<Vec<Uuid>, CoreError> {
    let sql = match context {
        Context::Children => {
            "SELECT id FROM penfii.tickets WHERE parent_id=$1 AND trashed_at IS NULL AND purged_at IS NULL ORDER BY created_at, id LIMIT 51"
        }
        // Tickets that block this one and are not waived.
        Context::Blocking => {
            "SELECT predecessor_id FROM penfii.ticket_dependencies WHERE successor_id=$1 AND kind='BLOCKS' AND waived_at IS NULL ORDER BY created_at LIMIT 51"
        }
        Context::Related => {
            "SELECT CASE WHEN predecessor_id=$1 THEN successor_id ELSE predecessor_id END FROM penfii.ticket_dependencies WHERE (predecessor_id=$1 OR successor_id=$1) AND kind='RELATED' ORDER BY created_at LIMIT 51"
        }
        _ => return Ok(Vec::new()),
    };
    Ok(sqlx::query_scalar(sql).bind(ticket).fetch_all(pool).await?)
}

/// What a search found, for `{{search.*}}`: the count, and the first tickets by key and title.
#[derive(Debug, Clone, Default)]
pub struct SearchSummary {
    pub count: usize,
    pub shown: Vec<(String, String)>,
    /// Every ticket that matched (the count is made of them, the list shows the first ones): a step whose text uses
    /// `{{search.*}}` keeps them, so its history is shown only to a viewer who may read them all.
    pub ids: Vec<Uuid>,
    /// More tickets matched than are listed, or the engine's own bound cut the candidates.
    pub truncated: bool,
}

/// Most candidates one search looks at.
const SEARCH_CANDIDATES: i64 = 500;

/// Runs the rule's search as the approver: only tickets in the approved scope that the approver may read, and
/// only tickets that match are counted, so an unreadable ticket changes nothing a rule can see.
pub async fn run_search(
    pool: &PgPool,
    approver: Uuid,
    scope: &Scope,
    search: &Search,
    zone: &str,
    today: chrono::NaiveDate,
) -> Result<(ContextSet, SearchSummary), CoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.tickets WHERE project_id = ANY($1) AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL
         ORDER BY updated_at DESC, id LIMIT $2",
    )
    .bind(&scope.project_ids)
    .bind(SEARCH_CANDIDATES)
    .fetch_all(pool)
    .await?;
    let cut = ids.len() as i64 == SEARCH_CANDIDATES;
    let limit = usize::from(search.limit).min(SET_LIMIT);
    let (no_sets, no_vars) = (HashMap::new(), HashMap::new());
    let (mut items, mut summary) = (Vec::new(), SearchSummary::default());
    // Read a group at a time, so the days of a group's timestamps are asked for in one query.
    for group in ids.chunks(SET_LIMIT) {
        let mut read = Vec::with_capacity(group.len());
        for &id in group {
            if let Some((ticket, view)) = load_ticket(pool, approver, scope, id).await? {
                read.push((id, ticket, view));
            }
        }
        let views: Vec<&View> = read.iter().map(|(_, _, view)| view).collect();
        let days = super::eval::days_of(pool, zone, &[&search.filter], &views, &no_vars).await?;
        for (id, ticket, view) in read {
            let env = Env {
                current: Some(&view),
                before: None,
                after: None,
                sets: &no_sets,
                variables: &no_vars,
                today,
                days: &days,
            };
            if !super::eval::evaluate(&search.filter, &env).unwrap_or(false) {
                continue;
            }
            summary.count += 1;
            summary.ids.push(id);
            if items.len() < limit {
                let title: String = ticket
                    .title
                    .chars()
                    .map(|c| if c.is_control() { ' ' } else { c })
                    .take(80)
                    .collect();
                summary.shown.push((ticket.key.clone(), title));
                items.push(view);
            }
        }
    }
    summary.truncated = cut || summary.count > items.len();
    let set = ContextSet {
        items,
        hidden: 0,
        truncated: summary.truncated,
    };
    Ok((set, summary))
}

/// The placements of the ticket on other Boards, as views of the ticket with the placement's Project and status.
/// A placement whose Project is outside the approved scope is hidden.
async fn mirror_set(
    pool: &PgPool,
    approver: Uuid,
    scope: &Scope,
    current: &Ticket,
    base: &View,
) -> Result<ContextSet, CoreError> {
    let rows = sqlx::query(
        "SELECT m.project_id, m.status_id, s.category FROM penfii.ticket_mirrors m
         JOIN penfii.workflow_statuses s ON s.id = m.status_id
         WHERE m.ticket_id = $1 ORDER BY m.created_at, m.id LIMIT 51",
    )
    .bind(current.id)
    .fetch_all(pool)
    .await?;
    let truncated = rows.len() > SET_LIMIT;
    let (mut items, mut hidden) = (Vec::new(), 0);
    // The original must be readable too; otherwise nothing about its placements is evaluated.
    let readable = crate::work::get_ticket(pool, approver, current.id)
        .await
        .is_ok();
    for row in rows.iter().take(SET_LIMIT) {
        let project: Uuid = row.try_get("project_id")?;
        if !readable || !scope.project_ids.contains(&project) {
            hidden += 1;
            continue;
        }
        let mut view = base.clone();
        view.insert("project".into(), json!(project));
        view.insert("status".into(), json!(row.try_get::<Uuid, _>("status_id")?));
        view.insert(
            "statusCategory".into(),
            json!(row.try_get::<String, _>("category")?),
        );
        items.push(view);
    }
    Ok(ContextSet {
        items,
        hidden,
        truncated,
    })
}

/// Loads the sets the conditions need. A context that cannot be loaded is left out of the map, so the evaluator
/// reports it instead of guessing. Created tickets are made by actions, after conditions are judged, so that set
/// is always empty here.
pub async fn load_sets(
    pool: &PgPool,
    approver: Uuid,
    scope: &Scope,
    current: Option<(&Ticket, &View)>,
    used: &HashSet<Context>,
    matching: Option<ContextSet>,
) -> Result<HashMap<Context, ContextSet>, CoreError> {
    let mut out = HashMap::new();
    for context in used {
        let ids = match (context, current) {
            (Context::Matching, _) => {
                if let Some(set) = &matching {
                    out.insert(*context, set.clone());
                }
                continue;
            }
            (Context::Created, _) => {
                out.insert(*context, ContextSet::default());
                continue;
            }
            (_, None) => continue,
            (Context::MirrorPlacements, Some((t, v))) => {
                out.insert(*context, mirror_set(pool, approver, scope, t, v).await?);
                continue;
            }
            (Context::Parent, Some((t, _))) => t.parent_id.into_iter().collect(),
            (Context::Children | Context::Blocking | Context::Related, Some((t, _))) => {
                related_ids(pool, t.id, *context).await?
            }
            _ => continue,
        };
        let truncated = ids.len() > SET_LIMIT;
        let mut items = Vec::new();
        let mut hidden = 0;
        for id in ids.iter().take(SET_LIMIT) {
            match load_ticket(pool, approver, scope, *id).await? {
                Some((_, view)) => items.push(view),
                None => hidden += 1,
            }
        }
        out.insert(
            *context,
            ContextSet {
                items,
                hidden,
                truncated,
            },
        );
    }
    Ok(out)
}

/// Variables a rule can use, from the run's ticket, the event and the person who caused it.
pub struct VariableInput<'a> {
    pub ticket: Option<&'a Ticket>,
    pub current: Option<&'a View>,
    pub before: Option<&'a View>,
    pub after: Option<&'a View>,
    pub trigger_actor: Option<(Uuid, String)>,
    pub today: chrono::NaiveDate,
    pub inputs: &'a Map<String, Value>,
    pub names: &'a HashMap<Uuid, String>,
    pub search: Option<&'a SearchSummary>,
}

fn put_view(
    out: &mut HashMap<String, Value>,
    prefix: &str,
    view: &View,
    names: &HashMap<Uuid, String>,
) {
    for (field, value) in view {
        out.insert(format!("{prefix}.{field}"), value.clone());
        if let Some(name) = value
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .and_then(|id| names.get(&id))
        {
            out.insert(format!("{prefix}.{field}Name"), json!(name));
        }
    }
}

pub fn variables(input: &VariableInput) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    if let Some(view) = input.current {
        put_view(&mut out, "ticket", view, input.names);
    }
    if let Some(ticket) = input.ticket {
        out.insert("ticket.key".into(), json!(ticket.key));
        out.insert("ticket.id".into(), json!(ticket.id));
        if let Some(name) = &ticket.assignee_name {
            out.insert("ticket.assigneeName".into(), json!(name));
        }
        // A path the client resolves for the current workspace; no absolute address is built here.
        out.insert("ticket.url".into(), json!(format!("/t/{}", ticket.key)));
    }
    if let Some(view) = input.before {
        put_view(&mut out, "event.before", view, input.names);
    }
    if let Some(view) = input.after {
        put_view(&mut out, "event.after", view, input.names);
    }
    if let Some((id, name)) = &input.trigger_actor {
        out.insert("actor.id".into(), json!(id));
        out.insert("actor.name".into(), json!(name));
    }
    out.insert("today".into(), json!(input.today.to_string()));
    if let Some(found) = input.search {
        out.insert("search.count".into(), json!(found.count));
        out.insert(
            "search.more".into(),
            json!(found.count.saturating_sub(found.shown.len())),
        );
        out.insert("search.truncated".into(), json!(found.truncated));
        let lines: Vec<String> = found
            .shown
            .iter()
            .map(|(k, t)| format!("- {k} {t}"))
            .collect();
        out.insert("search.list".into(), json!(lines.join("\n")));
    }
    for (name, value) in input.inputs {
        out.insert(format!("input.{name}"), value.clone());
    }
    out
}

/// The text a `description` condition compares.
fn description_text(markdown: &str) -> String {
    crate::mdderive::index_text(markdown, DESCRIPTION_TEXT_MAX)
}

/// More than a Ticket description may hold, so a condition sees all of it.
const DESCRIPTION_TEXT_MAX: usize = 1 << 20;

#[cfg(test)]
mod tests {
    use super::description_text;

    #[test]
    fn a_description_condition_reads_the_text_not_the_markdown() {
        assert_eq!(
            description_text("## Deploy\n**now**: `make ci` [docs](https://a.test)"),
            "Deploy now: make ci docs"
        );
        assert_eq!(description_text(""), "");
    }
}
