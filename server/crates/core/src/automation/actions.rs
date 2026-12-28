//! What a rule's actions do. Every action calls the same core command a person's request would, as the rule's
//! approver (see `origin.rs`): permissions, workflow rules and required inputs apply as they do for that person.
//! The step's idempotency key (`auto:<run>:<step>`) is the command's key, so a step that applied before a crash is
//! replayed, not repeated.

use std::collections::HashMap;

use serde_json::{Map, Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::definition::variables_in;
use super::text;
use tokio::sync::broadcast;

use crate::error::CoreError;
use crate::platform::ChangeNotice;
use crate::work::{self, TicketUpdate, TransitionRequest};

/// How a step ended when it did not succeed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepFailure {
    /// The run's resulting state: FAILED, BLOCKED_PERMISSION, BLOCKED_WORKFLOW or CANCELED (the place closed).
    pub run_state: &'static str,
    pub code: String,
    /// A transient database condition: the run is queued again instead of failing.
    pub retry: bool,
}

impl StepFailure {
    fn failed(code: impl Into<String>) -> Self {
        Self {
            run_state: "FAILED",
            code: code.into(),
            retry: false,
        }
    }
}

const WORKFLOW_CODES: &[&str] = &[
    "unfinished_subtasks",
    "parent_archived",
    "dependency_blocked",
    "required_input_missing",
];

/// PR-19: a refused assignment fails with the reason's stable code (`assignee_not_in_project`, ...), not the bare
/// "validation", so the run history can say who could not be given the ticket and why. `ticket` is the ticket being
/// changed, or `project` the one a ticket is being created in.
async fn assignee_failure(
    ctx: &StepContext<'_>,
    ticket: Uuid,
    project: Option<Uuid>,
    who: Uuid,
    error: &CoreError,
) -> StepFailure {
    if !matches!(error, CoreError::Validation(_)) {
        return classify(error);
    }
    let reason = async {
        let mut conn = ctx.pool.acquire().await?;
        let row: Option<(Uuid, Uuid, Option<Uuid>)> =
            match project {
                Some(project) => {
                    sqlx::query_as(
                        "SELECT workspace_id, id, NULL::uuid FROM penfii.projects WHERE id=$1",
                    )
                    .bind(project)
                    .fetch_optional(&mut *conn)
                    .await?
                }
                None => sqlx::query_as(
                    "SELECT workspace_id, project_id, channel_id FROM penfii.tickets WHERE id=$1",
                )
                .bind(ticket)
                .fetch_optional(&mut *conn)
                .await?,
            };
        let Some((workspace, project, channel)) = row else {
            return Ok::<_, CoreError>(None);
        };
        work::assignee_problem(&mut conn, workspace, project, channel, who, true).await
    };
    match reason.await {
        Ok(Some(problem)) => StepFailure::failed(problem.code()),
        _ => classify(error),
    }
}

pub fn classify(error: &CoreError) -> StepFailure {
    let (code, state): (String, &'static str) = match error {
        CoreError::NotFound => ("not_found".into(), "BLOCKED_PERMISSION"),
        CoreError::Forbidden(_) => ("forbidden".into(), "BLOCKED_PERMISSION"),
        CoreError::Denied { code, .. }
        | CoreError::Rule { code, .. }
        | CoreError::Conflict { code, .. }
            if code.starts_with("transition_") || WORKFLOW_CODES.contains(code) =>
        {
            ((*code).into(), "BLOCKED_WORKFLOW")
        }
        // The Project was archived or moved to the trash while the run was going: what is done stays, the rest does not
        // run (not a failure of the rule, and not retried; it does not run later when the Project is back either).
        CoreError::Conflict { code, .. }
            if matches!(
                *code,
                "project_archived" | "project_trashed" | "channel_read_only"
            ) =>
        {
            ((*code).into(), "CANCELED")
        }
        CoreError::Denied { code, .. } => ((*code).into(), "BLOCKED_PERMISSION"),
        CoreError::Rule { code, .. } | CoreError::Conflict { code, .. } => {
            ((*code).into(), "FAILED")
        }
        CoreError::Validation(_) => ("validation".into(), "FAILED"),
        CoreError::DbUnavailable(_) => {
            return StepFailure {
                run_state: "FAILED",
                code: "db_unavailable".into(),
                retry: true,
            };
        }
        _ => ("internal".into(), "FAILED"),
    };
    StepFailure {
        run_state: state,
        code,
        retry: false,
    }
}

// ---------------------------------------------------------------------------------------------
// Templates: `{{ticket.key}}`, `{{event.before.assignee}}`, `{{actor.name|default:"someone"}}`
// ---------------------------------------------------------------------------------------------

fn display(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Array(items) => items.iter().map(display).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    }
}

/// `name|default:"text"` split into the variable and its default.
fn split_reference(reference: &str) -> (&str, Option<String>) {
    match reference.split_once('|') {
        Some((name, rest)) => {
            let default = rest
                .trim()
                .strip_prefix("default:")
                .map(|d| d.trim().trim_matches('"').to_string());
            (name.trim(), default)
        }
        None => (reference.trim(), None),
    }
}

fn lookup(reference: &str, vars: &HashMap<String, Value>) -> Result<Value, String> {
    let (name, default) = split_reference(reference);
    match vars.get(name).filter(|v| !v.is_null()) {
        Some(v) => Ok(v.clone()),
        None => default.map(Value::String).ok_or_else(|| name.to_string()),
    }
}

/// Fills the variables of a text; a text that is exactly one reference keeps the value's own type (an id, a list).
/// A missing variable without `|default` is an error naming it.
pub fn render_text(text: &str, vars: &HashMap<String, Value>) -> Result<Value, String> {
    let refs = variables_in(text);
    if refs.is_empty() {
        return Ok(Value::String(text.to_string()));
    }
    if refs.len() == 1 && text.trim() == format!("{{{{{}}}}}", refs[0]) {
        return lookup(&refs[0], vars);
    }
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return Ok(Value::String(out));
        };
        out.push_str(&display(&lookup(after[..end].trim(), vars)?));
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(Value::String(out))
}

/// As [`render_text`] for Markdown text: every value, whatever its type, is shown as text and passed through
/// `escape(variable, text)` as it is filled in; the author's own text is left alone.
pub fn render_text_escaped(
    text: &str,
    vars: &HashMap<String, Value>,
    escape: &dyn Fn(&str, &str) -> String,
) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return Ok(out);
        };
        let reference = after[..end].trim();
        let value = lookup(reference, vars)?;
        out.push_str(&escape(split_reference(reference).0, &display(&value)));
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

pub fn render(value: &Value, vars: &HashMap<String, Value>) -> Result<Value, String> {
    Ok(match value {
        Value::String(s) => render_text(s, vars)?,
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| render(v, vars))
                .collect::<Result<_, _>>()?,
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| Ok((k.clone(), render(v, vars)?)))
                .collect::<Result<Map<_, _>, String>>()?,
        ),
        other => other.clone(),
    })
}

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

pub struct StepContext<'a> {
    pub pool: &'a PgPool,
    /// The Workspace of the rule: its permission gate is the one every write of the step takes (PFI-119).
    pub workspace_id: Uuid,
    pub approver: Uuid,
    /// The ticket the run works on, when it has one.
    pub ticket_id: Option<Uuid>,
    pub idem: &'a str,
    /// The Tickets whose text the step's parameters were built from.
    pub sources: &'a [Uuid],
    /// What the approver approved: projects, channels and channels that may receive ticket text.
    pub scope: &'a super::definition::Scope,
    /// Where open pages hear of a change. A step's write tells them exactly what the same write through the API or
    /// MCP tells them, right after its commit; without a broadcast (a test, a CLI) nobody is listening.
    pub changes: Option<&'a broadcast::Sender<ChangeNotice>>,
}

impl StepContext<'_> {
    fn publish(&self, changes: impl IntoIterator<Item = ChangeNotice>) {
        if let Some(sender) = self.changes {
            for change in changes {
                let _ = sender.send(change);
            }
        }
    }
}

fn uuid_param(params: &Value, key: &str) -> Result<Option<Uuid>, StepFailure> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Uuid::parse_str(s)
            .map(Some)
            .map_err(|_| StepFailure::failed(format!("invalid_{key}"))),
        Some(_) => Err(StepFailure::failed(format!("invalid_{key}"))),
    }
}

async fn current_revision(ctx: &StepContext<'_>, ticket: Uuid) -> Result<i64, CoreError> {
    Ok(work::get_ticket(ctx.pool, ctx.approver, ticket)
        .await?
        .revision_no)
}

/// What the step answers when its write has already committed, or `None` when it has not. A worker can stop between the
/// command's commit and the step's record. These actions read the Ticket anew before their command, so the second call
/// is not the first one's request (a later revision, the Ticket already moved) and the command would refuse it; the
/// step's key is its alone, so a command of the action's kind completed under it is this step's. A client can send a key
/// of that form too, so the result also has to be about the step's Ticket.
pub(crate) async fn applied(
    pool: &PgPool,
    workspace: Uuid,
    approver: Uuid,
    ticket: Option<Uuid>,
    kind: &str,
    idem: &str,
) -> Result<Option<Value>, CoreError> {
    let command = match kind {
        "change_status" => "ticket.change_status",
        "assign" | "unassign" | "update_fields" | "set_parent" => "ticket.update",
        "move_ticket" => "ticket.move_project",
        _ => return Ok(None),
    };
    let done = crate::platform::completed_result(pool, workspace, approver, idem, command).await?;
    let Some(ticket) = ticket else {
        return Ok(None);
    };
    let id = json!(ticket);
    let done = done.filter(|done| match kind {
        "move_ticket" => done["tickets"]
            .as_array()
            .is_some_and(|moved| moved.iter().any(|one| one["id"] == id)),
        _ => done["id"] == id,
    });
    Ok(done.map(|done| match kind {
        "set_parent" => json!({"ticketId": done["id"], "parentId": done["parentId"]}),
        "move_ticket" => {
            let count = |field: &str| done[field].as_array().map_or(0, Vec::len);
            json!({"ticketId": ticket, "tickets": count("tickets"), "losses": count("loss")})
        }
        _ => json!({"ticketId": done["id"], "revisionNo": done["revisionNo"]}),
    }))
}

static LIMITS: std::sync::OnceLock<crate::limits::Limits> = std::sync::OnceLock::new();

/// The process's configured limits, so a message the rule sends is held to the same size limit as any other.
/// Without a call the limits are read from the environment.
pub fn configure_limits(limits: crate::limits::Limits) {
    let _ = LIMITS.set(limits);
}

/// Runs one already-rendered action. Returns what it made (ids for later steps and the history).
pub async fn execute(
    ctx: &StepContext<'_>,
    kind: &str,
    params: &Value,
) -> Result<Value, StepFailure> {
    let ticket = ctx
        .ticket_id
        .ok_or_else(|| StepFailure::failed("no_target_ticket"));
    match kind {
        "change_status" => change_status(ctx, ticket?, params).await,
        "assign" | "unassign" | "update_fields" => update_ticket(ctx, kind, ticket?, params).await,
        "comment" => comment(ctx, ticket?, params).await,
        "create_ticket" | "create_subtask" => create(ctx, kind, ticket, params).await,
        "archive" => archive(ctx, ticket?).await,
        "add_dependency" | "add_relation" => add_link(ctx, kind, ticket?, params).await,
        "remove_dependency" | "remove_relation" => remove_link(ctx, kind, ticket?, params).await,
        "assign_sprint" | "unassign_sprint" => set_sprint(ctx, kind, ticket?, params).await,
        "copy_ticket" => copy(ctx, ticket?, params).await,
        "send_channel_message" => send_message(ctx, params).await,
        "set_parent" => set_parent(ctx, ticket?, params).await,
        "notify_user" => notify(ctx, ticket?, params).await,
        "mirror_ticket" | "change_mirror_placement" | "remove_mirror" => {
            mirror(ctx, kind, ticket?, params).await
        }
        "move_ticket" => {
            let ticket = ticket?;
            let target = uuid_param(params, "projectId")?
                .ok_or_else(|| StepFailure::failed("invalid_projectId"))?;
            in_scope_project(ctx, target)?;
            move_ticket(ctx, ticket, target).await
        }
        other => Err(StepFailure::failed(format!("action_not_available:{other}"))),
    }
}

async fn change_status(
    ctx: &StepContext<'_>,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let status =
        uuid_param(params, "statusId")?.ok_or_else(|| StepFailure::failed("invalid_statusId"))?;
    let request = TransitionRequest {
        transition_id: uuid_param(params, "transitionId")?,
        inputs: params
            .get("inputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default(),
        reason: params
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_owned),
        // The action's comment is plain text (it has no format); it is stored as a Ticket comment.
        comment: params.get("comment").and_then(Value::as_str).map(|text| {
            crate::legacy_markdown::plain_to_markdown(
                text,
                crate::legacy_markdown::MarkdownContext::Conversation,
            )
        }),
    };
    let revision = current_revision(ctx, ticket)
        .await
        .map_err(|e| classify(&e))?;
    let (done, change) = work::transition_ticket(
        ctx.pool,
        ctx.approver,
        ticket,
        revision,
        status,
        &request,
        ctx.idem,
    )
    .await
    .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": done.id, "revisionNo": done.revision_no}))
}

async fn update_ticket(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let mut update = TicketUpdate::default();
    match kind {
        "assign" => {
            let who = uuid_param(params, "assigneeId")?
                .ok_or_else(|| StepFailure::failed("invalid_assigneeId"))?;
            update.assignee_id = Some(Some(who));
        }
        "unassign" => update.assignee_id = Some(None),
        _ => fill_update(&mut update, params)?,
    }
    let assigning = update.assignee_id.flatten();
    let revision = current_revision(ctx, ticket)
        .await
        .map_err(|e| classify(&e))?;
    let updated =
        work::update_ticket(ctx.pool, ctx.approver, ticket, revision, update, ctx.idem).await;
    let (done, change) = match (updated, assigning) {
        (Ok(done), _) => done,
        (Err(error), Some(who)) => {
            return Err(assignee_failure(ctx, ticket, None, who, &error).await);
        }
        (Err(error), None) => return Err(classify(&error)),
    };
    ctx.publish(change);
    Ok(json!({"ticketId": done.id, "revisionNo": done.revision_no}))
}

async fn comment(
    ctx: &StepContext<'_>,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| StepFailure::failed("invalid_text"))?;
    let format = text::format_of(params).map_err(|_| StepFailure::failed("invalid_format"))?;
    let (made, change) = work::create_comment(
        ctx.pool,
        ctx.approver,
        ticket,
        text::message_body(format, text)?,
        &[],
        Some(ctx.idem),
    )
    .await
    .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"commentId": made.id}))
}

async fn create(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Result<Uuid, StepFailure>,
    params: &Value,
) -> Result<Value, StepFailure> {
    let parent = if kind == "create_subtask" {
        Some(ticket.clone()?)
    } else {
        uuid_param(params, "parentId")?
    };
    let project = match uuid_param(params, "projectId")? {
        Some(p) => p,
        None => project_of(ctx, ticket?).await.map_err(|e| classify(&e))?,
    };
    in_scope_project(ctx, project)?;
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| StepFailure::failed("invalid_title"))?;
    let mut input = work::TicketInput {
        title: title.to_string(),
        description: text::description_body(
            text::format_of(params).map_err(|_| StepFailure::failed("invalid_format"))?,
            params
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or(""),
        )?,
        hierarchy_kind: if kind == "create_subtask" {
            "SUBTASK"
        } else {
            params
                .get("hierarchyKind")
                .and_then(Value::as_str)
                .unwrap_or("TASK")
        }
        .to_string(),
        parent_id: parent,
        channel_id: None,
        // A new ticket always starts in the project's initial state; another one is reached by a transition below.
        status_id: None,
        assignee_id: uuid_param(params, "assigneeId")?,
        requester_id: uuid_param(params, "requesterId")?,
        priority: params
            .get("priority")
            .and_then(Value::as_str)
            .map(str::to_owned),
        due_on: None,
        label_ids: Vec::new(),
        type_id: uuid_param(params, "typeId")?,
        estimate: match params.get("estimate") {
            Some(v) => estimate_param(v)?,
            None => None,
        },
        schedule: None,
        file_ids: Vec::new(),
        origin_message_id: None,
        derived_from: None,
    };
    if let Some(items) = params.get("labelIds").and_then(Value::as_array) {
        input.label_ids = items
            .iter()
            .map(|i| {
                i.as_str()
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .ok_or_else(|| StepFailure::failed("invalid_labelIds"))
            })
            .collect::<Result<_, _>>()?;
    }
    if let Some(due) = params.get("dueOn").and_then(Value::as_str) {
        input.due_on = Some(
            chrono::NaiveDate::parse_from_str(due, "%Y-%m-%d")
                .map_err(|_| StepFailure::failed("invalid_dueOn"))?,
        );
    }
    let assigning = input.assignee_id;
    let created = work::create_ticket(ctx.pool, ctx.approver, project, input, ctx.idem).await;
    let (made, change) = match (created, assigning) {
        (Ok(made), _) => made,
        (Err(error), Some(who)) => {
            return Err(assignee_failure(ctx, Uuid::nil(), Some(project), who, &error).await);
        }
        (Err(error), None) => return Err(classify(&error)),
    };
    ctx.publish(change);
    // The wanted initial state: a plain transition, so the workflow's rules and required inputs apply. A refused
    // move leaves the ticket in its first state and ends the step; the created ticket is never created twice.
    if let Some(wanted) = uuid_param(params, "statusId")?
        && made.status_id != wanted
    {
        let (_, change) = work::transition_ticket(
            ctx.pool,
            ctx.approver,
            made.id,
            made.revision_no,
            wanted,
            &TransitionRequest::default(),
            &format!("{}:initial", ctx.idem),
        )
        .await
        .map_err(|e| classify(&e))?;
        ctx.publish(change);
    }
    Ok(json!({"ticketId": made.id, "key": made.key}))
}

async fn archive(ctx: &StepContext<'_>, ticket: Uuid) -> Result<Value, StepFailure> {
    let (_, change) = crate::work::ticket_lifecycle::archive_ticket(ctx.pool, ctx.approver, ticket)
        .await
        .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": ticket}))
}

async fn add_link(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let other = uuid_param(params, "otherTicketId")?
        .ok_or_else(|| StepFailure::failed("invalid_otherTicketId"))?;
    in_scope_ticket(ctx, other).await?;
    let (link_kind, predecessor, successor) = match (
        kind,
        params
            .get("direction")
            .and_then(Value::as_str)
            .unwrap_or("blocks"),
    ) {
        ("add_relation", _) => ("RELATED", other, ticket),
        (_, "blockedBy") => ("BLOCKS", other, ticket),
        _ => ("BLOCKS", ticket, other),
    };
    let (_, change) = crate::planning::add_dependency(
        ctx.pool,
        ctx.approver,
        successor,
        predecessor,
        link_kind,
        ctx.idem,
    )
    .await
    .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": ticket, "otherTicketId": other}))
}

async fn remove_link(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let other = uuid_param(params, "otherTicketId")?
        .ok_or_else(|| StepFailure::failed("invalid_otherTicketId"))?;
    let id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.ticket_dependencies WHERE ((predecessor_id=$1 AND successor_id=$2) OR (predecessor_id=$2 AND successor_id=$1)) AND (kind='RELATED') = $3 LIMIT 1",
    )
    .bind(ticket)
    .bind(other)
    .bind(kind == "remove_relation")
    .fetch_optional(ctx.pool)
    .await
    .map_err(|e| classify(&e.into()))?;
    // Already gone is the state the rule wants.
    if let Some(id) = id {
        let change = crate::planning::remove_dependency(ctx.pool, ctx.approver, id)
            .await
            .map_err(|e| classify(&e))?;
        ctx.publish(change);
    }
    Ok(json!({"ticketId": ticket, "otherTicketId": other}))
}

async fn set_sprint(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let sprint = if kind == "assign_sprint" {
        Some(
            uuid_param(params, "sprintId")?
                .ok_or_else(|| StepFailure::failed("invalid_sprintId"))?,
        )
    } else {
        None
    };
    let (done, change) =
        crate::planning::assign_sprint(ctx.pool, ctx.approver, ticket, sprint, ctx.idem)
            .await
            .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": done.id}))
}

async fn copy(ctx: &StepContext<'_>, ticket: Uuid, params: &Value) -> Result<Value, StepFailure> {
    let project = match uuid_param(params, "projectId")? {
        Some(p) => p,
        None => project_of(ctx, ticket).await.map_err(|e| classify(&e))?,
    };
    in_scope_project(ctx, project)?;
    let input = work::CopyInput {
        target_project_id: project,
        title: params
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_owned),
        include: work::CopyInclude::default(),
        status_id: None,
    };
    let (done, change) = work::copy_ticket(ctx.pool, None, ctx.approver, ticket, input, ctx.idem)
        .await
        .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": done.ticket.id, "key": done.ticket.key}))
}

async fn send_message(ctx: &StepContext<'_>, params: &Value) -> Result<Value, StepFailure> {
    let channel =
        uuid_param(params, "channelId")?.ok_or_else(|| StepFailure::failed("invalid_channelId"))?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| StepFailure::failed("invalid_text"))?;
    // Only a channel the approver approved; one outside the scope's projects must also be a disclosure
    // destination, because the text can carry ticket information its members would not otherwise see.
    if !ctx.scope.channel_ids.contains(&channel) {
        return Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "channel_not_in_scope".into(),
            retry: false,
        });
    }
    let inside: bool = sqlx::query_scalar(
        "SELECT COALESCE(project_id = ANY($2), false) FROM penfii.channels WHERE id=$1",
    )
    .bind(channel)
    .bind(&ctx.scope.project_ids)
    .fetch_optional(ctx.pool)
    .await
    .map_err(|e| classify(&e.into()))?
    .unwrap_or(false);
    if !inside && !ctx.scope.disclosure_channel_ids.contains(&channel) {
        return Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "disclosure_not_approved".into(),
            retry: false,
        });
    }
    let limits = LIMITS.get_or_init(|| crate::limits::Limits::from_env().expect("limits"));
    let format = text::format_of(params).map_err(|_| StepFailure::failed("invalid_format"))?;
    let body = text::message_body(format, text)?;
    let sent = crate::conversation::send_message(
        ctx.pool,
        limits,
        crate::conversation::SendMessage {
            actor_id: ctx.approver,
            conversation_id: channel,
            idempotency_key: ctx.idem.to_string(),
            body,
            thread_root_id: None,
            reply_to_id: None,
            file_ids: Vec::new(),
            draft_generation: None,
            raw: json!({"channelId": channel, "text": text}),
        },
    )
    .await
    .map_err(|e| classify(&e))?;
    ctx.publish(sent.changes);
    Ok(json!({"messageId": sent.value.id}))
}

async fn set_parent(
    ctx: &StepContext<'_>,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let parent = uuid_param(params, "parentId")?;
    if let Some(parent) = parent {
        in_scope_ticket(ctx, parent).await?;
    }
    let revision = current_revision(ctx, ticket)
        .await
        .map_err(|e| classify(&e))?;
    let update = TicketUpdate {
        parent_id: Some(parent),
        ..Default::default()
    };
    let (done, change) =
        work::update_ticket(ctx.pool, ctx.approver, ticket, revision, update, ctx.idem)
            .await
            .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"ticketId": done.id, "parentId": parent}))
}

async fn notify(ctx: &StepContext<'_>, ticket: Uuid, params: &Value) -> Result<Value, StepFailure> {
    let recipient = uuid_param(params, "recipientId")?
        .ok_or_else(|| StepFailure::failed("invalid_recipientId"))?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| StepFailure::failed("invalid_text"))?;
    let notice = text::notice_text(
        text::format_of(params).map_err(|_| StepFailure::failed("invalid_format"))?,
        text,
    )?;
    let mut tx = ctx.pool.begin().await.map_err(|e| classify(&e.into()))?;
    super::notify::notice(
        &mut tx,
        ctx.approver,
        ticket,
        recipient,
        &notice,
        ctx.idem,
        ctx.sources,
    )
    .await
    .map_err(|e| classify(&e))?;
    tx.commit().await.map_err(|e| classify(&e.into()))?;
    Ok(json!({"recipientId": recipient}))
}

async fn mirror(
    ctx: &StepContext<'_>,
    kind: &str,
    ticket: Uuid,
    params: &Value,
) -> Result<Value, StepFailure> {
    let project =
        uuid_param(params, "projectId")?.ok_or_else(|| StepFailure::failed("invalid_projectId"))?;
    in_scope_project(ctx, project)?;
    let status = uuid_param(params, "statusId")?;
    if kind == "mirror_ticket" {
        let status = status.ok_or_else(|| StepFailure::failed("invalid_statusId"))?;
        let (made, change) = work::mirror::add_mirror(
            ctx.pool,
            ctx.approver,
            ticket,
            work::mirror::MirrorAdd {
                project_id: project,
                status_id: status,
                placement: crate::planning::Placement::Last,
            },
            ctx.idem,
        )
        .await
        .map_err(|e| classify(&e))?;
        ctx.publish(change);
        return Ok(json!({"mirrorId": made.id}));
    }
    let mirror: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.ticket_mirrors WHERE ticket_id=$1 AND project_id=$2",
    )
    .bind(ticket)
    .bind(project)
    .fetch_optional(ctx.pool)
    .await
    .map_err(|e| classify(&e.into()))?;
    // Gone already is the state the rule wants for remove; for a placement there is nothing to place.
    let Some(mirror) = mirror else {
        return if kind == "remove_mirror" {
            Ok(json!({"removed": false}))
        } else {
            Err(StepFailure::failed("mirror_not_found"))
        };
    };
    if kind == "remove_mirror" {
        let change = work::mirror::remove_mirror(ctx.pool, ctx.approver, ticket, mirror, ctx.idem)
            .await
            .map_err(|e| classify(&e))?;
        ctx.publish(change);
        return Ok(json!({"removed": true}));
    }
    let (moved, change) = work::mirror::place_mirror(
        ctx.pool,
        ctx.approver,
        ticket,
        mirror,
        work::mirror::MirrorPlace {
            status_id: status,
            placement: crate::planning::Placement::Last,
            expected_version: None,
        },
        ctx.idem,
    )
    .await
    .map_err(|e| classify(&e))?;
    ctx.publish(change);
    Ok(json!({"mirrorId": moved.id}))
}

fn fill_update(update: &mut TicketUpdate, params: &Value) -> Result<(), StepFailure> {
    // The description (body), in the action's format; `null` clears it (PFI-069 #1).
    if let Some(v) = params.get("description") {
        let format = text::format_of(params).map_err(|_| StepFailure::failed("invalid_format"))?;
        update.description = Some(match v {
            Value::Null => String::new(),
            Value::String(s) => text::description_body(format, s)?,
            _ => return Err(StepFailure::failed("invalid_description")),
        });
    }
    if let Some(v) = params.get("title") {
        update.title = Some(
            v.as_str()
                .ok_or_else(|| StepFailure::failed("invalid_title"))?
                .to_string(),
        );
    }
    if let Some(v) = params.get("priority") {
        update.priority = Some(v.as_str().map(str::to_owned));
    }
    if let Some(v) = params.get("dueOn") {
        update.due_on = Some(match v {
            Value::Null => None,
            Value::String(s) => Some(
                chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                    .map_err(|_| StepFailure::failed("invalid_dueOn"))?,
            ),
            _ => return Err(StepFailure::failed("invalid_dueOn")),
        });
    }
    if let Some(v) = params.get("labelIds") {
        let items = v
            .as_array()
            .ok_or_else(|| StepFailure::failed("invalid_labelIds"))?;
        update.label_ids = Some(
            items
                .iter()
                .map(|i| {
                    i.as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(|| StepFailure::failed("invalid_labelIds"))
                })
                .collect::<Result<_, _>>()?,
        );
    }
    if params.get("typeId").is_some() {
        update.type_id = Some(uuid_param(params, "typeId")?);
    }
    if let Some(v) = params.get("estimate") {
        update.estimate = Some(estimate_param(v)?);
    }
    if let Some(v) = params.get("plannedStartAt") {
        update.schedule = Some(match v {
            Value::Null => None,
            Value::String(s) => Some(crate::work::plan_fields::ScheduleInput {
                planned_start_at: Some(
                    chrono::DateTime::parse_from_rfc3339(s)
                        .map_err(|_| StepFailure::failed("invalid_plannedStartAt"))?
                        .with_timezone(&chrono::Utc),
                ),
                duration_minutes: params.get("durationMinutes").and_then(Value::as_i64),
                is_schedule_milestone: false,
            }),
            _ => return Err(StepFailure::failed("invalid_plannedStartAt")),
        });
    }
    Ok(())
}

/// An estimate in the Project's own unit: a number or numeric text; `null` clears it.
fn estimate_param(
    v: &Value,
) -> Result<Option<crate::work::plan_fields::EstimateInput>, StepFailure> {
    match v {
        Value::Null => Ok(None),
        Value::Number(n) => Ok(Some(crate::work::plan_fields::EstimateInput {
            value: n.to_string(),
            unit: None,
        })),
        Value::String(s) if !s.trim().is_empty() => {
            Ok(Some(crate::work::plan_fields::EstimateInput {
                value: s.trim().to_string(),
                unit: None,
            }))
        }
        _ => Err(StepFailure::failed("invalid_estimate")),
    }
}

/// D14: the rule names only the target Project. Everything the target needs is resolved here (state: the plan's
/// openness-preserving suggestion; type and label: the same name, else none/dropped; estimate and assignee are
/// cleared; hierarchy: the whole subtree) and the losses are acknowledged by the rule's approval. A need that cannot be
/// resolved ends the step BLOCKED_MAPPING and nothing moves.
async fn move_ticket(
    ctx: &StepContext<'_>,
    ticket: Uuid,
    target: Uuid,
) -> Result<Value, StepFailure> {
    let revision = current_revision(ctx, ticket)
        .await
        .map_err(|e| classify(&e))?;
    let linked: bool = sqlx::query_scalar(
        "SELECT parent_id IS NOT NULL OR EXISTS(SELECT 1 FROM penfii.tickets c WHERE c.parent_id=$1 AND c.trashed_at IS NULL AND c.purged_at IS NULL) FROM penfii.tickets WHERE id=$1",
    )
    .bind(ticket)
    .fetch_one(ctx.pool)
    .await
    .map_err(|e| classify(&e.into()))?;
    let mut input = work::MoveInput {
        target_project_id: target,
        expected_revision: revision,
        hierarchy_mode: linked.then(|| "SUBTREE".to_string()),
        status_map: HashMap::new(),
        type_map: HashMap::new(),
        label_map: HashMap::new(),
        estimate: Some("CLEAR".into()),
        assignee: Some("CLEAR".into()),
        acknowledge_loss: true,
        dry_run: true,
    };
    let (plan, _) = work::move_to_project(
        ctx.pool,
        ctx.approver,
        ticket,
        input.clone(),
        &format!("{}:plan", ctx.idem),
    )
    .await
    .map_err(|e| classify(&e))?;
    let mut unresolved: Vec<String> = Vec::new();
    for need in &plan.needs {
        let source = need.source_id;
        match (need.kind.as_str(), source) {
            ("status", Some(id)) => match need.suggested {
                Some(to) => {
                    input.status_map.insert(id, to);
                }
                None => unresolved.push(format!("status:{}", need.name)),
            },
            ("type", Some(id)) => {
                let same = need
                    .options
                    .iter()
                    .find(|o| o.id.is_some() && o.name == need.name)
                    .and_then(|o| o.id);
                input.type_map.insert(id, same);
            }
            ("label", Some(id)) => {
                let same = need
                    .options
                    .iter()
                    .find(|o| o.id.is_some() && o.name == need.name)
                    .and_then(|o| o.id);
                input.label_map.insert(id, same);
            }
            (kind, _) => unresolved.push(format!("{kind}:{}", need.name)),
        }
    }
    if !unresolved.is_empty() {
        return Err(StepFailure {
            run_state: "BLOCKED_MAPPING",
            code: format!("mapping_required:{}", unresolved.join(",")),
            retry: false,
        });
    }
    input.dry_run = false;
    let (done, changes) = work::move_to_project(ctx.pool, ctx.approver, ticket, input, ctx.idem)
        .await
        .map_err(|e| classify(&e))?;
    ctx.publish(changes);
    Ok(json!({"ticketId": ticket, "tickets": done.tickets.len(), "losses": done.loss.len()}))
}

async fn project_of(ctx: &StepContext<'_>, ticket: Uuid) -> Result<Uuid, CoreError> {
    sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL")
        .bind(ticket)
        .fetch_optional(ctx.pool)
        .await?
        .ok_or(CoreError::NotFound)
}

/// A project the rule may act in. Outside the approved scope the step is blocked, whatever the approver could do.
fn in_scope_project(ctx: &StepContext<'_>, project: Uuid) -> Result<(), StepFailure> {
    if ctx.scope.project_ids.contains(&project) {
        Ok(())
    } else {
        Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "project_not_in_scope".into(),
            retry: false,
        })
    }
}

async fn in_scope_ticket(ctx: &StepContext<'_>, ticket: Uuid) -> Result<(), StepFailure> {
    let project = project_of(ctx, ticket).await.map_err(|e| classify(&e))?;
    in_scope_project(ctx, project)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars() -> HashMap<String, Value> {
        [
            ("ticket.key".to_string(), json!("PFI-001")),
            (
                "ticket.assignee".to_string(),
                json!("11111111-1111-1111-1111-111111111111"),
            ),
            ("ticket.dueOn".to_string(), Value::Null),
        ]
        .into()
    }

    #[test]
    fn an_estimate_is_a_number_or_numeric_text_and_null_clears_it() {
        assert_eq!(estimate_param(&json!(3)).unwrap().unwrap().value, "3");
        assert_eq!(
            estimate_param(&json!(" 2.5 ")).unwrap().unwrap().value,
            "2.5"
        );
        assert!(estimate_param(&Value::Null).unwrap().is_none());
        assert!(estimate_param(&json!("")).is_err());
        assert!(estimate_param(&json!([1])).is_err());
    }

    #[test]
    fn templates_fill_text_and_keep_types_for_a_lone_reference() {
        let v = vars();
        assert_eq!(
            render_text("{{ticket.key}} moved", &v).unwrap(),
            json!("PFI-001 moved")
        );
        assert_eq!(
            render_text("{{ticket.assignee}}", &v).unwrap(),
            json!("11111111-1111-1111-1111-111111111111")
        );
        assert_eq!(render_text("plain", &v).unwrap(), json!("plain"));
        assert_eq!(
            render_text("by {{actor.name|default:\"someone\"}}", &v).unwrap(),
            json!("by someone")
        );
        // A null value counts as missing.
        assert_eq!(
            render_text("{{ticket.dueOn|default:\"none\"}}", &v).unwrap(),
            json!("none")
        );
        assert_eq!(
            render_text("{{ticket.dueOn}}", &v),
            Err("ticket.dueOn".into())
        );
        assert_eq!(
            render_text("x {{event.after.status}}", &v),
            Err("event.after.status".into())
        );
    }

    #[test]
    fn rendering_walks_objects_and_arrays() {
        let out = render(
            &json!({"a": ["{{ticket.key}}", 3], "b": {"c": "{{ticket.key}}!"}}),
            &vars(),
        )
        .unwrap();
        assert_eq!(out, json!({"a": ["PFI-001", 3], "b": {"c": "PFI-001!"}}));
    }

    #[test]
    fn errors_become_run_states() {
        assert_eq!(
            classify(&CoreError::NotFound).run_state,
            "BLOCKED_PERMISSION"
        );
        assert_eq!(
            classify(&CoreError::forbidden("x")).run_state,
            "BLOCKED_PERMISSION"
        );
        let wf = classify(&CoreError::rule("transition_input_required", "x"));
        assert_eq!(
            (wf.run_state, wf.code.as_str()),
            ("BLOCKED_WORKFLOW", "transition_input_required")
        );
        assert_eq!(
            classify(&CoreError::rule("unfinished_subtasks", "x")).run_state,
            "BLOCKED_WORKFLOW"
        );
        assert_eq!(classify(&CoreError::validation("x")).run_state, "FAILED");
        assert!(classify(&CoreError::DbUnavailable("lock")).retry);
    }
}
