//! Ticket reads and the commands that create, update, move and change the status of a Ticket.

use chrono::NaiveDate;
use penfii_contracts::{Ticket, TicketOrigin};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use super::changes::{project_change, record_change, save_snapshot};
use super::transition::TransitionRequest;
use super::transition_rules;
use super::{
    TICKET_COLUMNS, TICKET_FROM, TITLE_MAX_CHARS, TicketRow, attach_derived, attach_labels,
    attach_planned_end, read_access, ticket,
};
use crate::error::CoreError;
use crate::planning;
use crate::platform::{self, ChangeNotice};
use crate::project_role::{channel_allowed, require_project_role, require_ticket_editor};
use crate::restricted::{self, Body};
use crate::work::plan_fields::{self, EstimateInput, ScheduleInput};

#[derive(Debug, Clone)]
pub struct TicketInput {
    pub title: String,
    /// Markdown.
    pub description: String,
    pub hierarchy_kind: String,
    pub parent_id: Option<Uuid>,
    pub channel_id: Option<Uuid>,
    pub status_id: Option<Uuid>,
    pub assignee_id: Option<Uuid>,
    /// Who asked for the work; the creator when absent.
    pub requester_id: Option<Uuid>,
    pub priority: Option<String>,
    pub due_on: Option<NaiveDate>,
    pub label_ids: Vec<Uuid>,
    pub type_id: Option<Uuid>,
    pub estimate: Option<EstimateInput>,
    pub schedule: Option<ScheduleInput>,
    /// Finished uploads that become the new Ticket's body attachments, in the same transaction.
    pub file_ids: Vec<Uuid>,
    /// The chat message the Ticket is made from. Its conversation and thread are read from the message,
    /// never taken from the caller.
    pub origin_message_id: Option<Uuid>,
    /// The Doc (or Doc comment) the title, quote and link were taken from. The rule that the Project's readers may all
    /// read the Doc is checked again here, at the write.
    pub derived_from: Option<crate::docs::ticket_source::DerivedFrom>,
}

#[derive(Debug, Clone, Default)]
pub struct TicketUpdate {
    pub title: Option<String>,
    pub description: Option<String>,
    pub assignee_id: Option<Option<Uuid>>,
    /// The requester cannot be cleared: a Ticket always has one.
    pub requester_id: Option<Uuid>,
    pub priority: Option<Option<String>>,
    pub due_on: Option<Option<NaiveDate>>,
    pub label_ids: Option<Vec<Uuid>>,
    pub parent_id: Option<Option<Uuid>>,
    pub type_id: Option<Option<Uuid>>,
    /// `Some(None)` clears the estimate.
    pub estimate: Option<Option<EstimateInput>>,
    /// `Some(None)` clears the schedule.
    pub schedule: Option<Option<ScheduleInput>>,
}

/// A Ticket's whole set of labels: every one an active label of the Project, none twice, and no more than one of a
/// single-choice group (PFI-169).
pub(super) async fn validate_labels(
    conn: &mut PgConnection,
    project_id: Uuid,
    label_ids: &[Uuid],
) -> Result<(), CoreError> {
    validate_labels_plain(conn, project_id, label_ids).await?;
    if let Some(violation) = super::label_groups::single_violations(conn, project_id, label_ids)
        .await?
        .into_iter()
        .next()
    {
        return Err(super::label_groups::single_error(&violation));
    }
    Ok(())
}

/// The labels exist and are in use: every one an active label of the Project, none twice.
pub(super) async fn validate_labels_plain(
    conn: &mut PgConnection,
    project_id: Uuid,
    label_ids: &[Uuid],
) -> Result<(), CoreError> {
    let mut ids = label_ids.to_vec();
    ids.sort();
    ids.dedup();
    if ids.len() != label_ids.len() {
        return Err(CoreError::validation("labelIds must be distinct"));
    }
    if ids.is_empty() {
        return Ok(());
    }
    let count:i64=sqlx::query_scalar("SELECT count(*) FROM penfii.labels WHERE project_id=$1 AND id=ANY($2) AND retired_at IS NULL").bind(project_id).bind(&ids).fetch_one(&mut *conn).await?;
    if count != ids.len() as i64 {
        return Err(CoreError::validation(
            "all labels must be active labels in this project",
        ));
    }
    Ok(())
}

pub(super) async fn replace_labels(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    label_ids: &[Uuid],
) -> Result<(), CoreError> {
    sqlx::query("DELETE FROM penfii.ticket_labels WHERE ticket_id=$1")
        .bind(ticket_id)
        .execute(&mut *conn)
        .await?;
    for label_id in label_ids {
        sqlx::query("INSERT INTO penfii.ticket_labels(ticket_id,label_id) VALUES($1,$2)")
            .bind(ticket_id)
            .bind(label_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

async fn channel_belongs_to_project(
    conn: &mut PgConnection,
    channel_id: Option<Uuid>,
    project_id: Uuid,
) -> Result<bool, CoreError> {
    let Some(channel_id) = channel_id else {
        return Ok(true);
    };
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.channels WHERE id=$1 AND project_id=$2 AND archived_at IS NULL)").bind(channel_id).bind(project_id).fetch_one(&mut *conn).await?)
}

/// The most a ticket description or comment body may take, in UTF-8 bytes of its Markdown. Far above what people
/// write and below the request body limit; it keeps one write from being megabytes of stored, indexed and
/// broadcast text. Only writes are checked: what is stored already is read as it is.
pub(super) const BODY_MAX_BYTES: usize = 512 * 1024;

/// A description (it may be empty) or a comment (it may not) under the write contract of `mdbody`.
pub(super) fn check_markdown(text: &str, allow_blank: bool) -> Result<String, CoreError> {
    crate::mdbody::check(
        text,
        crate::mdbody::Rules {
            max_bytes: BODY_MAX_BYTES,
            allow_blank,
        },
    )
    .map(|checked| checked.text)
}

fn clean_description(text: String) -> Result<String, CoreError> {
    check_markdown(&text, true)
}

pub(super) async fn check_description_attachments(
    conn: &mut PgConnection,
    id: Uuid,
    text: &str,
) -> Result<(), CoreError> {
    let links = crate::mdderive::derive(text).file_links;
    if links.is_empty() {
        return Ok(());
    }
    let attached: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id=$1 AND comment_id IS NULL",
    )
    .bind(id)
    .fetch_all(conn)
    .await?;
    crate::mdbody::require_attached(&links, &attached)
}

fn priority_is_valid(priority: Option<&str>) -> bool {
    priority.is_none_or(|value| matches!(value, "LOW" | "MEDIUM" | "HIGH" | "URGENT"))
}

pub(super) fn title_is_valid(title: &str) -> bool {
    let count = title.chars().count();
    count > 0 && count <= TITLE_MAX_CHARS
}

pub(super) async fn validate_type(
    conn: &mut PgConnection,
    project_id: Uuid,
    type_id: Option<Uuid>,
) -> Result<(), CoreError> {
    let Some(type_id) = type_id else {
        return Ok(());
    };
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.ticket_types WHERE id=$1 AND project_id=$2 AND retired_at IS NULL)",
    )
    .bind(type_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await?;
    if !found {
        return Err(CoreError::validation(
            "type must be an active ticket type in this project",
        ));
    }
    Ok(())
}

/// Hierarchy rule shared by create and parent change. `self_id` is set when an existing
/// Ticket changes parent so the new parent cannot be itself or one of its descendants.
async fn check_parent(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    kind: &str,
    channel_id: Option<Uuid>,
    self_id: Option<Uuid>,
    parent_id: Option<Uuid>,
) -> Result<(), CoreError> {
    match (kind, parent_id) {
        ("EPIC", Some(_)) => return Err(CoreError::validation("Epic cannot have a parent")),
        ("SUBTASK", None) => return Err(CoreError::validation("Subtask requires parentId")),
        (_, None) => return Ok(()),
        _ => {}
    }
    let Some(parent_id) = parent_id else {
        return Ok(());
    };
    if self_id == Some(parent_id) {
        return Err(CoreError::validation("a ticket cannot be its own parent"));
    }
    let parent = sqlx::query("SELECT project_id,hierarchy_kind,channel_id,parent_id FROM penfii.tickets WHERE id=$1 AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL FOR SHARE")
        .bind(parent_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(CoreError::NotFound)?;
    let parent_project: Uuid = parent.try_get("project_id")?;
    let parent_kind: String = parent.try_get("hierarchy_kind")?;
    let parent_channel: Option<Uuid> = parent.try_get("channel_id")?;
    if !channel_allowed(conn, parent_channel, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    if parent_project != project_id {
        return Err(CoreError::validation("parent must be in the same project"));
    }
    let expected_parent_kind = if kind == "SUBTASK" { "TASK" } else { "EPIC" };
    if parent_kind != expected_parent_kind {
        return Err(CoreError::validation(format!(
            "{kind} parent must be a {expected_parent_kind}"
        )));
    }
    if kind == "SUBTASK" && parent_channel != channel_id {
        return Err(CoreError::validation(
            "Subtask must be in the same channel as its parent Task",
        ));
    }
    if let Some(self_id) = self_id {
        // Walk up from the proposed parent; reaching this ticket would close a cycle.
        let mut cursor: Option<Uuid> = parent.try_get("parent_id")?;
        let mut hops = 0;
        while let Some(ancestor) = cursor {
            if ancestor == self_id || hops > 3 {
                return Err(CoreError::validation("parent would create a cycle"));
            }
            cursor = sqlx::query_scalar("SELECT parent_id FROM penfii.tickets WHERE id=$1")
                .bind(ancestor)
                .fetch_optional(&mut *conn)
                .await?
                .flatten();
            hops += 1;
        }
    }
    Ok(())
}

pub(super) async fn project_ticket(
    conn: &mut PgConnection,
    actor: Uuid,
    value: &mut Ticket,
) -> Result<(), CoreError> {
    value.description_md = restricted::viewer_text(
        conn,
        actor,
        Body::new("ticket", value.id, value.revision_no),
        &value.description_md,
    )
    .await?;
    Ok(())
}

pub async fn get_ticket(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Ticket, CoreError> {
    // The rights and everything shown are one state: a Move or a lost role that commits meanwhile is not half seen.
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    // An archived Ticket opens (read-only: every command goes through the live loaders); a trashed or purged one does not.
    let row=sqlx::query_as::<_,TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.trashed_at IS NULL AND t.purged_at IS NULL")).bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    let mut value = ticket(row);
    let _ = require_project_role(&mut tx, value.project_id, actor_id, false).await?;
    if !channel_allowed(&mut tx, value.channel_id, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    attach_labels(&mut tx, &mut value).await?;
    attach_derived(&mut tx, &mut value, actor_id).await?;
    attach_planned_end(&mut tx, &mut value).await?;
    value.origin = readable_origin(&mut tx, value.id, actor_id).await?;
    value.copied_from = super::readable_copy_source(&mut tx, value.id, actor_id).await?;
    project_ticket(&mut tx, actor_id, &mut value).await?;
    tx.commit().await?;
    Ok(value)
}

/// The message a Ticket was made from, for someone who can read that message now (the Ticket itself was
/// checked by the caller). Otherwise nothing: not that there is one, not where. A deleted message has none.
async fn readable_origin(
    tx: &mut PgConnection,
    ticket_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<TicketOrigin>, CoreError> {
    let row = sqlx::query_as::<_, (Uuid, Uuid, Option<Uuid>)>(
        "SELECT o.message_id, o.conversation_id, o.thread_root_id
         FROM penfii.ticket_origins o
         JOIN penfii.tickets t ON t.id = o.ticket_id
         JOIN penfii.messages m ON m.id = o.message_id AND m.deleted_at IS NULL
         JOIN penfii.conversations c ON c.id = o.conversation_id AND c.workspace_id = t.workspace_id
         WHERE o.ticket_id = $1",
    )
    .bind(ticket_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((message_id, conversation_id, thread_root_id)) = row else {
        return Ok(None);
    };
    let readable = crate::access::load_conversation(tx, actor_id, conversation_id)
        .await?
        .is_some_and(|access| access.can_read());
    Ok(readable.then_some(TicketOrigin {
        message_id,
        conversation_id,
        thread_root_id,
    }))
}

/// The origin a new Ticket may record: a live message, in a conversation of the Ticket's Workspace that the
/// creator can read. Every other case is the same refusal, saying nothing about the message.
async fn checked_origin(
    tx: &mut PgConnection,
    actor_id: Uuid,
    workspace: Uuid,
    message_id: Uuid,
) -> Result<(Uuid, Uuid, Option<Uuid>), CoreError> {
    let refused = || CoreError::validation("originMessageId is not a message you can read");
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, Uuid)>(
        "SELECT m.conversation_id, m.thread_root_id, c.workspace_id
         FROM penfii.messages m JOIN penfii.conversations c ON c.id = m.conversation_id
         WHERE m.id = $1 AND m.deleted_at IS NULL",
    )
    .bind(message_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((conversation_id, thread_root_id, message_workspace)) = row else {
        return Err(refused());
    };
    if message_workspace != workspace {
        return Err(refused());
    }
    let readable = crate::access::load_conversation(tx, actor_id, conversation_id)
        .await?
        .is_some_and(|access| access.can_read());
    if !readable {
        return Err(refused());
    }
    Ok((message_id, conversation_id, thread_root_id))
}

/// Whether `assignee` may be given a Ticket of this Project and channel: an active member of the
/// Workspace, taking part in the Project (only when `must_take_part`; work is given to people who
/// take part, and taking part comes first), and able to open the channel. Runs inside the caller's
/// transaction, after the caller has authorized the actor.
pub(super) async fn check_assignee(
    tx: &mut PgConnection,
    workspace: Uuid,
    project_id: Uuid,
    channel_id: Option<Uuid>,
    assignee: Uuid,
    must_take_part: bool,
) -> Result<(), CoreError> {
    match assignee_problem(
        tx,
        workspace,
        project_id,
        channel_id,
        assignee,
        must_take_part,
    )
    .await?
    {
        Some(problem) => Err(CoreError::validation(problem.message())),
        None => Ok(()),
    }
}

/// Why a person cannot be given a Ticket, with a stable code (automation validation and run steps say it, PR-19).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssigneeProblem {
    NotMember,
    NotInProject,
    NoChannel,
}

impl AssigneeProblem {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotMember => "assignee_not_member",
            Self::NotInProject => "assignee_not_in_project",
            Self::NoChannel => "assignee_no_channel_access",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::NotMember => "assignee must be an active workspace member",
            Self::NotInProject => "assignee must take part in the Project",
            Self::NoChannel => "assignee must be able to access the ticket channel",
        }
    }
}

/// The reason `assignee` could not be given a Ticket of this Project and channel, if any (see `check_assignee`).
pub async fn assignee_problem(
    tx: &mut PgConnection,
    workspace: Uuid,
    project_id: Uuid,
    channel_id: Option<Uuid>,
    assignee: Uuid,
    must_take_part: bool,
) -> Result<Option<AssigneeProblem>, CoreError> {
    let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.workspace_members WHERE workspace_id=$1 AND user_id=$2 AND state='ACTIVE')").bind(workspace).bind(assignee).fetch_one(&mut *tx).await?;
    if !active {
        return Ok(Some(AssigneeProblem::NotMember));
    }
    if must_take_part && !crate::access::in_share_scope(tx, project_id, None, assignee).await? {
        return Ok(Some(AssigneeProblem::NotInProject));
    }
    if !channel_allowed(tx, channel_id, assignee).await? {
        return Ok(Some(AssigneeProblem::NoChannel));
    }
    Ok(None)
}

/// A requester is information, not access: any active member of the Workspace may be named, and naming
/// someone gives them nothing (reads and notices keep checking what they may see).
async fn check_requester(
    tx: &mut PgConnection,
    workspace: Uuid,
    requester: Uuid,
) -> Result<(), CoreError> {
    let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.workspace_members WHERE workspace_id=$1 AND user_id=$2 AND state='ACTIVE')").bind(workspace).bind(requester).fetch_one(&mut *tx).await?;
    if !active {
        return Err(CoreError::validation(
            "requester must be an active workspace member",
        ));
    }
    Ok(())
}

/// Where a new Ticket comes from, recorded in the facts of its `ticket.created` event so a rule can tell a
/// fresh Ticket from a copy or one made out of a chat message.
#[derive(Debug, Clone, Copy)]
pub(crate) enum CreateOrigin {
    New,
    Copy { source_ticket_id: Uuid },
}

/// A Ticket made inside the caller's transaction.
pub(crate) struct Created {
    pub ticket: Ticket,
    pub change_seq: i64,
    pub command_id: Uuid,
}

pub async fn create_ticket(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
    input: TicketInput,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    let body = create_body(&input);
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    let (workspace, _) = require_project_role(&mut tx, project_id, actor_id, true).await?;
    // A retry of a request that already succeeded repeats its answer, before anything is checked again.
    if let Some(mut replay) =
        platform::replay::<Ticket>(&mut tx, workspace, actor_id, idem, "ticket.create", &body)
            .await?
    {
        project_ticket(&mut tx, actor_id, &mut replay).await?;
        tx.commit().await?;
        return Ok((replay, None));
    }
    let created = create_in_tx(&mut tx, actor_id, project_id, &input, CreateOrigin::New).await?;
    let mut ticket = created.ticket;
    platform::finish(&mut tx, workspace, actor_id, idem, 201, &ticket).await?;
    project_ticket(&mut tx, actor_id, &mut ticket).await?;
    tx.commit().await?;
    Ok((
        ticket.clone(),
        Some(ChangeNotice::Ticket {
            project_id,
            change_seq: created.change_seq,
            ticket_id: ticket.id,
            ticket_revision_no: 1,
            change_kind: "ticket.created".into(),
            write_id: None,
            shown_in: Default::default(),
        }),
    ))
}

/// What a retry of a create must repeat. Part of it is absent (as before) when the Ticket is not made from a
/// message or has no requester of its own.
fn create_body(input: &TicketInput) -> Value {
    let mut body = json!({"title":input.title.trim(),"description":input.description,"hierarchyKind":input.hierarchy_kind,"parentId":input.parent_id,"channelId":input.channel_id,"statusId":input.status_id,"assigneeId":input.assignee_id,"priority":input.priority,"dueOn":input.due_on,"labelIds":input.label_ids,"typeId":input.type_id,"estimate":input.estimate.as_ref().map(|e| json!([e.value, e.unit])),"schedule":input.schedule.as_ref().map(|s| json!([s.planned_start_at, s.duration_minutes, s.is_schedule_milestone])),"fileIds":input.file_ids});
    if let Some(origin) = input.origin_message_id {
        body["originMessageId"] = json!(origin);
    }
    if let Some(requester) = input.requester_id {
        body["requesterId"] = json!(requester);
    }
    body
}

/// Validates and writes one new Ticket inside the caller's transaction: the rules, the number, the order, the
/// first revision, the change record and the event of a create. The caller has begun the transaction, has
/// handled idempotency, and commits (or rolls back) afterwards. Create and Copy both go through here.
pub(crate) async fn create_in_tx(
    tx: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    input: &TicketInput,
    origin_kind: CreateOrigin,
) -> Result<Created, CoreError> {
    let title = input.title.trim();
    if !title_is_valid(title) {
        return Err(CoreError::validation("title must be 1..300 characters"));
    }
    if !matches!(input.hierarchy_kind.as_str(), "EPIC" | "TASK" | "SUBTASK") {
        return Err(CoreError::validation("invalid hierarchyKind"));
    }
    if !priority_is_valid(input.priority.as_deref()) {
        return Err(CoreError::validation(
            "priority must be LOW, MEDIUM, HIGH, URGENT, or unset",
        ));
    }
    let (workspace, _) = require_project_role(tx, project_id, actor_id, true).await?;
    if !channel_allowed(tx, input.channel_id, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    crate::platform::step_guard(&mut *tx).await?;
    // Before the parent's row lock below (the lock order of every Ticket write).
    planning::lock_project(tx, project_id).await?;
    let description = match origin_kind {
        CreateOrigin::New => restricted::restore(tx, actor_id, None, &input.description).await?,
        CreateOrigin::Copy { .. } => input.description.clone(),
    };
    let description = clean_description(description)?;
    if matches!(origin_kind, CreateOrigin::New) {
        let links = crate::mdderive::derive(&description).file_links;
        crate::files::validate_markdown_uploads(tx, actor_id, workspace, &links, &input.file_ids)
            .await?;
    }
    validate_labels(tx, project_id, &input.label_ids).await?;
    if !channel_belongs_to_project(tx, input.channel_id, project_id).await? {
        return Err(CoreError::validation("channel must belong to this project"));
    }
    if input.hierarchy_kind == "EPIC" && input.channel_id.is_some() {
        return Err(CoreError::validation("Epic cannot belong to a channel"));
    }
    validate_type(tx, project_id, input.type_id).await?;
    check_parent(
        tx,
        actor_id,
        project_id,
        &input.hierarchy_kind,
        input.channel_id,
        None,
        input.parent_id,
    )
    .await?;
    if let Some(assignee) = input.assignee_id {
        check_assignee(tx, workspace, project_id, input.channel_id, assignee, true).await?;
    }
    // Inside an automation run the logical actor is the author; the requester stays a real member (the approver).
    let author = crate::origin::recorded_actor(actor_id).1;
    let requester = input.requester_id.unwrap_or(actor_id);
    if requester != actor_id {
        check_requester(tx, workspace, requester).await?;
    }
    let estimate = plan_fields::resolve_estimate(
        tx,
        project_id,
        &input.hierarchy_kind,
        input.estimate.clone(),
    )
    .await?;
    let schedule = plan_fields::resolve_schedule(input.schedule.clone())?;
    let status_id = if let Some(id) = input.status_id {
        id
    } else {
        sqlx::query_scalar("SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND is_initial AND retired_at IS NULL").bind(project_id).fetch_optional(&mut *tx).await?.ok_or_else(|| CoreError::conflict("workflow_unconfigured","project has no initial status"))?
    };
    let status_exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.workflow_statuses WHERE project_id=$1 AND id=$2 AND retired_at IS NULL)").bind(project_id).bind(status_id).fetch_one(&mut *tx).await?;
    if !status_exists {
        return Err(CoreError::validation(
            "status must be active in this project workflow",
        ));
    }
    let initial_status:Uuid=sqlx::query_scalar("SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND is_initial AND retired_at IS NULL").bind(project_id).fetch_one(&mut *tx).await?;
    if status_id != initial_status {
        return Err(CoreError::validation(
            "new tickets must start in the workflow initial state",
        ));
    }
    if let Some(from) = input.derived_from {
        crate::docs::ticket_source::require_safe(tx, actor_id, from, project_id).await?;
    }
    let command_id = Uuid::new_v4();
    let origin = match input.origin_message_id {
        Some(message_id) => Some(checked_origin(tx, actor_id, workspace, message_id).await?),
        None => None,
    };
    let id = Uuid::new_v4();
    // One atomic increment per Project; the row lock is held until commit, so two creators can
    // never receive the same number, and a number is never handed out again.
    let counter = sqlx::query("UPDATE penfii.projects SET ticket_seq=ticket_seq+1 WHERE id=$1 RETURNING ticket_prefix,ticket_seq")
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await?;
    let prefix: String = counter.try_get("ticket_prefix")?;
    let sequence: i64 = counter.try_get("ticket_seq")?;
    let public_key = crate::work::ticket_key::format_key(&prefix, sequence);
    sqlx::query("INSERT INTO penfii.tickets(id,workspace_id,project_id,channel_id,public_key,title,hierarchy_kind,parent_id,status_id,assignee_id,created_by,requester_id,priority,due_on,description_md,ticket_type_id,project_sequence,estimate_value,estimate_unit) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::text::numeric,$19)")
        .bind(id).bind(workspace).bind(project_id).bind(input.channel_id).bind(&public_key).bind(title).bind(&input.hierarchy_kind).bind(input.parent_id).bind(status_id).bind(input.assignee_id).bind(author).bind(requester).bind(&input.priority).bind(input.due_on).bind(&description).bind(input.type_id).bind(sequence).bind(estimate.as_ref().map(|e| e.value.clone())).bind(estimate.as_ref().map(|e| e.unit.clone())).execute(&mut *tx).await?;
    plan_fields::write_schedule(tx, id, schedule.as_ref()).await?;
    crate::docs::backrefs::refresh_source(&mut *tx, "TICKET", id).await?;
    let from_message = origin.is_some();
    if let Some((message_id, conversation_id, thread_root_id)) = origin {
        sqlx::query("INSERT INTO penfii.ticket_origins (ticket_id, message_id, conversation_id, thread_root_id) VALUES ($1, $2, $3, $4)")
            .bind(id)
            .bind(message_id)
            .bind(conversation_id)
            .bind(thread_root_id)
            .execute(&mut *tx)
            .await?;
    }
    replace_labels(tx, id, &input.label_ids).await?;
    crate::work::ticket_files::attach_to_new_ticket(tx, actor_id, workspace, id, &input.file_ids)
        .await?;
    // The Project row is already locked by the key counter above, so the new Ticket joins the
    // end of the shared order without a second writer slipping in.
    planning::append_order(tx, project_id, id).await?;
    let row = sqlx::query_as::<_, TicketRow>(&format!(
        "SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1"
    ))
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let mut ticket = ticket(row);
    attach_labels(tx, &mut ticket).await?;
    save_snapshot(tx, &ticket, actor_id, command_id, None).await?;
    attach_planned_end(tx, &mut ticket).await?;
    let mut facts = json!({"ticketId":id,"revisionNo":1,"origin":"NEW"});
    match origin_kind {
        CreateOrigin::Copy { source_ticket_id } => {
            facts["origin"] = json!("COPY");
            facts["copiedFromTicketId"] = json!(source_ticket_id);
        }
        CreateOrigin::New if from_message => facts["origin"] = json!("FROM_MESSAGE"),
        CreateOrigin::New => {}
    }
    let (change_seq, _) =
        record_change(tx, &ticket, actor_id, command_id, "ticket.created", facts).await?;
    Ok(Created {
        ticket,
        change_seq,
        command_id,
    })
}

pub async fn update_ticket(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    expected_revision: i64,
    update: TicketUpdate,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let existing = sqlx::query_as::<_, TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL FOR UPDATE OF t")).bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    let mut old = ticket(existing);
    require_ticket_editor(&mut tx, old.project_id, old.channel_id, actor_id).await?;
    crate::platform::step_guard(&mut tx).await?;
    attach_labels(&mut tx, &mut old).await?;
    let command_id = Uuid::new_v4();
    let body = json!({"ticketId":ticket_id,"expectedRevision":expected_revision,"title":update.title,"description":update.description,"assigneeId":update.assignee_id,"requesterId":update.requester_id,"priority":update.priority,"dueOn":update.due_on,"labelIds":update.label_ids,"parentId":update.parent_id,"typeId":update.type_id,"estimate":update.estimate.as_ref().map(|e| e.as_ref().map(|e| json!([e.value, e.unit]))),"schedule":update.schedule.as_ref().map(|s| s.as_ref().map(|s| json!([s.planned_start_at, s.duration_minutes, s.is_schedule_milestone])))});
    if let Some(mut replay) = platform::replay::<Ticket>(
        &mut tx,
        old.workspace_id,
        actor_id,
        idem,
        "ticket.update",
        &body,
    )
    .await?
    {
        project_ticket(&mut tx, actor_id, &mut replay).await?;
        tx.commit().await?;
        return Ok((replay, None));
    }
    if old.revision_no != expected_revision {
        return Err(CoreError::stale(
            "version_conflict",
            "ticket revision conflict",
            "currentRevision",
            old.revision_no,
        ));
    }
    if update
        .title
        .as_deref()
        .is_some_and(|s| !title_is_valid(s.trim()))
    {
        return Err(CoreError::validation("title must be 1..300 characters"));
    }
    let title = update.title.as_deref().map(str::trim).unwrap_or(&old.title);
    let description = if let Some(description) = update.description {
        let body_id = Body::new("ticket", old.id, old.revision_no);
        let description = restricted::restore(
            &mut tx,
            actor_id,
            Some((body_id, &old.description_md)),
            &description,
        )
        .await?;
        let description = clean_description(description)?;
        check_description_attachments(&mut tx, old.id, &description).await?;
        Some(description)
    } else {
        None
    };
    let assignee = update.assignee_id.unwrap_or(old.assignee_id);
    if let Some(user) = assignee {
        // Only a new assignee must take part now; a ticket keeps the person it already has.
        check_assignee(
            &mut tx,
            old.workspace_id,
            old.project_id,
            old.channel_id,
            user,
            Some(user) != old.assignee_id,
        )
        .await?;
    }
    let requester = update.requester_id.or(old.requester_id);
    if let Some(user) = requester
        && Some(user) != old.requester_id
    {
        check_requester(&mut tx, old.workspace_id, user).await?;
    }
    let priority = update.priority.unwrap_or(old.priority.clone());
    if priority != old.priority && !priority_is_valid(priority.as_deref()) {
        return Err(CoreError::validation(
            "priority must be LOW, MEDIUM, HIGH, URGENT, or unset",
        ));
    }
    let due_on = update.due_on.unwrap_or(old.due_on);
    let labels = update
        .label_ids
        .unwrap_or_else(|| old.labels.iter().map(|label| label.id).collect());
    validate_labels(&mut tx, old.project_id, &labels).await?;
    let parent_id = update.parent_id.unwrap_or(old.parent_id);
    if parent_id != old.parent_id {
        check_parent(
            &mut tx,
            actor_id,
            old.project_id,
            &old.hierarchy_kind,
            old.channel_id,
            Some(old.id),
            parent_id,
        )
        .await?;
    }
    let type_id = update
        .type_id
        .unwrap_or(old.ticket_type.as_ref().map(|t| t.id));
    if type_id != old.ticket_type.as_ref().map(|t| t.id) {
        validate_type(&mut tx, old.project_id, type_id).await?;
    }
    let estimate = match update.estimate {
        None => old.estimate.clone(),
        Some(input) => {
            plan_fields::resolve_estimate(&mut tx, old.project_id, &old.hierarchy_kind, input)
                .await?
        }
    };
    let schedule = match update.schedule {
        None => old.schedule.clone(),
        Some(input) => plan_fields::resolve_schedule(input)?,
    };
    if title == old.title
        && description
            .as_ref()
            .is_none_or(|value| value == &old.description_md)
        && assignee == old.assignee_id
        && requester == old.requester_id
        && priority == old.priority
        && due_on == old.due_on
        && parent_id == old.parent_id
        && type_id == old.ticket_type.as_ref().map(|t| t.id)
        && estimate == old.estimate
        && schedule == old.schedule
        && labels == old.labels.iter().map(|label| label.id).collect::<Vec<_>>()
    {
        attach_planned_end(&mut tx, &mut old).await?;
        platform::finish(&mut tx, old.workspace_id, actor_id, idem, 200, &old).await?;
        project_ticket(&mut tx, actor_id, &mut old).await?;
        tx.commit().await?;
        return Ok((old, None));
    }
    let result = sqlx::query("UPDATE penfii.tickets SET title=$3,description_md=COALESCE($4,description_md),assignee_id=$5,priority=$6,due_on=$7,parent_id=$8,ticket_type_id=$9,estimate_value=$10::text::numeric,estimate_unit=$11,requester_id=COALESCE($12,requester_id),revision_no=revision_no+1,updated_at=now() WHERE id=$1 AND revision_no=$2")
        .bind(ticket_id).bind(expected_revision).bind(title).bind(&description).bind(assignee).bind(priority).bind(due_on).bind(parent_id).bind(type_id)
        .bind(estimate.as_ref().map(|e| e.value.clone())).bind(estimate.as_ref().map(|e| e.unit.clone())).bind(requester).execute(&mut *tx).await?;
    if result.rows_affected() != 1 {
        return Err(CoreError::conflict(
            "version_conflict",
            "ticket revision conflict",
        ));
    }
    replace_labels(&mut tx, ticket_id, &labels).await?;
    plan_fields::write_schedule(&mut tx, ticket_id, schedule.as_ref()).await?;
    crate::docs::backrefs::refresh_source(&mut tx, "TICKET", ticket_id).await?;
    let mut updated = ticket(
        sqlx::query_as::<_, TicketRow>(&format!(
            "SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1"
        ))
        .bind(ticket_id)
        .fetch_one(&mut *tx)
        .await?,
    );
    attach_labels(&mut tx, &mut updated).await?;
    save_snapshot(&mut tx, &updated, actor_id, command_id, None).await?;
    attach_derived(&mut tx, &mut updated, actor_id).await?;
    attach_planned_end(&mut tx, &mut updated).await?;
    let (seq, _) = record_change(
        &mut tx,
        &updated,
        actor_id,
        command_id,
        "ticket.updated",
        json!({"ticketId":ticket_id,"revisionNo":updated.revision_no}),
    )
    .await?;
    platform::finish(&mut tx, old.workspace_id, actor_id, idem, 200, &updated).await?;
    project_ticket(&mut tx, actor_id, &mut updated).await?;
    tx.commit().await?;
    Ok((
        updated,
        Some(ChangeNotice::Ticket {
            project_id: old.project_id,
            change_seq: seq,
            ticket_id,
            ticket_revision_no: expected_revision + 1,
            change_kind: "ticket.updated".into(),
            write_id: None,
            shown_in: Default::default(),
        }),
    ))
}

/// System rule S1: a Task cannot enter a DONE-category State while it has unfinished Subtasks.
/// System rules S1 to S3 cannot be weakened by a Workflow setting; they run for every status change,
/// whatever path it takes.
async fn check_open_subtasks(
    tx: &mut PgConnection,
    ticket: &Ticket,
    target_category: &str,
) -> Result<(), CoreError> {
    if ticket.hierarchy_kind == "TASK" && target_category == "DONE" {
        let unfinished:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.tickets WHERE parent_id=$1 AND hierarchy_kind='SUBTASK' AND status_id IN (SELECT id FROM penfii.workflow_statuses WHERE project_id=$2 AND category NOT IN ('DONE','CANCELED')) AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL)").bind(ticket.id).bind(ticket.project_id).fetch_one(&mut *tx).await?;
        if unfinished {
            return Err(CoreError::conflict(
                "unfinished_subtasks",
                "Task has unfinished Subtasks",
            ));
        }
    }
    Ok(())
}

/// System rule S2: a Ticket whose parent is archived can be finished or canceled but not (re)opened:
/// the archive of the parent said its work was over, and reopening below it would leave live work under
/// an archived Ticket. The category decides (never a State name), the parent is read under a share lock
/// so that this and the parent's archive (which takes the row for update) are ordered one after the
/// other, and the way out is the parent's own unarchive. A parent that is Done is not in question here:
/// that stays open to reopening, and the parent is not changed by it.
async fn check_reopen_under_archived_parent(
    tx: &mut PgConnection,
    ticket: &Ticket,
    target_category: &str,
    lock: bool,
) -> Result<(), CoreError> {
    if target_category != "DONE"
        && target_category != "CANCELED"
        && let Some(parent_id) = ticket.parent_id
    {
        // A command holds the parent as it is; a read in a snapshot cannot lock, and needs not.
        let parent_archived: Option<bool> = sqlx::query_scalar(&format!(
            "SELECT archived_at IS NOT NULL FROM penfii.tickets WHERE id=$1 AND purged_at IS NULL{}",
            if lock { " FOR SHARE" } else { "" }
        ))
        .bind(parent_id)
        .fetch_optional(&mut *tx)
        .await?;
        if parent_archived == Some(true) {
            return Err(CoreError::conflict(
                "parent_archived",
                "the parent ticket is archived; unarchive it before reopening this one",
            ));
        }
    }
    Ok(())
}

/// System rule S3: a Dependency limits completion only: a successor may run in parallel, but it cannot
/// enter a DONE-category State while a predecessor is not DONE (a waived edge does not count). The check
/// is on the target category, never on State names or order, and runs for every move (command, drag,
/// any source State).
async fn check_open_blockers(
    tx: &mut PgConnection,
    ticket: &Ticket,
    target_category: &str,
) -> Result<(), CoreError> {
    if target_category == "DONE" {
        let (open_blockers, canceled_blockers) =
            planning::open_blockers(&mut *tx, ticket.id).await?;
        if open_blockers > 0 {
            return Err(CoreError::conflict_extra(
                "dependency_blocked",
                "Ticket cannot be completed while predecessors are unfinished",
                serde_json::from_value(
                    json!({"openBlockers":open_blockers,"canceledBlockers":canceled_blockers}),
                )
                .unwrap_or_default(),
            ));
        }
    }
    Ok(())
}

/// All system rules (S1 to S3) for putting `ticket` into a State of `target_category`, for a caller
/// that changes a Ticket's State without a transition: Move to another Project maps the State itself
/// and must still not slip a Ticket into DONE past an open blocker, or reopen it under an archived
/// parent. No path, mode or admin rule is evaluated here.
pub async fn check_system_rules(
    tx: &mut PgConnection,
    ticket: &Ticket,
    target_category: &str,
    lock: bool,
) -> Result<(), CoreError> {
    check_open_subtasks(&mut *tx, ticket, target_category).await?;
    check_reopen_under_archived_parent(&mut *tx, ticket, target_category, lock).await?;
    check_open_blockers(&mut *tx, ticket, target_category).await
}

/// Writes the field values a transition asked for. They are checked like an ordinary edit (an assignee
/// must take part in the Project, labels and the type must belong to it) and land in the same revision
/// as the State change.
async fn write_inputs(
    tx: &mut PgConnection,
    actor_id: Uuid,
    old: &Ticket,
    writes: &transition_rules::FieldWrites,
) -> Result<(), CoreError> {
    if let Some(user) = writes.assignee {
        check_assignee(
            &mut *tx,
            old.workspace_id,
            old.project_id,
            old.channel_id,
            user,
            Some(user) != old.assignee_id,
        )
        .await?;
        sqlx::query("UPDATE penfii.tickets SET assignee_id=$2 WHERE id=$1")
            .bind(old.id)
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(priority) = &writes.priority {
        sqlx::query("UPDATE penfii.tickets SET priority=$2 WHERE id=$1")
            .bind(old.id)
            .bind(priority)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(due_on) = writes.due_on {
        sqlx::query("UPDATE penfii.tickets SET due_on=$2 WHERE id=$1")
            .bind(old.id)
            .bind(due_on)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(labels) = &writes.labels {
        validate_labels(&mut *tx, old.project_id, labels).await?;
        replace_labels(&mut *tx, old.id, labels).await?;
    }
    if let Some(description) = &writes.description {
        let body_id = Body::new("ticket", old.id, old.revision_no);
        let description = restricted::restore(
            tx,
            actor_id,
            Some((body_id, &old.description_md)),
            description,
        )
        .await?;
        let clean = clean_description(description)?;
        check_description_attachments(tx, old.id, &clean).await?;
        sqlx::query("UPDATE penfii.tickets SET description_md=$2 WHERE id=$1")
            .bind(old.id)
            .bind(clean)
            .execute(&mut *tx)
            .await?;
        crate::docs::backrefs::refresh_source(&mut *tx, "TICKET", old.id).await?;
    }
    if let Some(type_id) = writes.type_id {
        validate_type(&mut *tx, old.project_id, Some(type_id)).await?;
        sqlx::query("UPDATE penfii.tickets SET ticket_type_id=$2 WHERE id=$1")
            .bind(old.id)
            .bind(type_id)
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}

/// What a status change did to a Ticket.
pub(crate) enum StatusOutcome {
    Unchanged(Ticket),
    Changed { updated: Ticket, change_seq: i64 },
}

/// Checks and applies one status change inside the caller's transaction. `old` is the locked,
/// current Ticket. Shared by the plain status command and by drag-and-drop moves.
pub(crate) async fn apply_status_change(
    tx: &mut PgConnection,
    actor_id: Uuid,
    old: Ticket,
    expected_revision: i64,
    status_id: Uuid,
    command_id: Uuid,
    request: &TransitionRequest,
) -> Result<StatusOutcome, CoreError> {
    let ticket_id = old.id;
    if old.revision_no != expected_revision {
        return Err(CoreError::stale(
            "version_conflict",
            "ticket revision conflict",
            "currentRevision",
            old.revision_no,
        ));
    }
    let target=sqlx::query("SELECT category FROM penfii.workflow_statuses WHERE project_id=$1 AND id=$2 AND retired_at IS NULL").bind(old.project_id).bind(status_id).fetch_optional(&mut *tx).await?.ok_or_else(||CoreError::validation("status must be active in this project workflow"))?;
    let target_category: String = target.try_get("category")?;
    // The path is resolved only for a real change of State: a move inside the same State is not a
    // transition and has no path, no rules and no event.
    let resolution = if status_id != old.status_id {
        Some(transition_rules::resolve(&mut *tx, &old, status_id, request.transition_id).await?)
    } else {
        None
    };
    check_open_subtasks(&mut *tx, &old, &target_category).await?;
    if status_id == old.status_id {
        return Ok(StatusOutcome::Unchanged(old));
    }
    check_reopen_under_archived_parent(&mut *tx, &old, &target_category, true).await?;
    check_open_blockers(&mut *tx, &old, &target_category).await?;
    let resolution =
        resolution.ok_or_else(|| CoreError::Internal("no path was resolved".into()))?;
    let approved = match &resolution.transition {
        Some(transition) => {
            transition_rules::approve(&mut *tx, actor_id, &old, transition, request).await?
        }
        None => {
            if let Some(key) = request.inputs.keys().next() {
                return Err(CoreError::validation(format!(
                    "inputs.{key} is not requested by this transition"
                )));
            }
            let (reason, comment) = transition_rules::reason_and_comment(request)?;
            transition_rules::Approved {
                writes: Default::default(),
                reason,
                comment,
            }
        }
    };
    let result=sqlx::query("UPDATE penfii.tickets SET status_id=$3,revision_no=revision_no+1,updated_at=now() WHERE id=$1 AND revision_no=$2").bind(ticket_id).bind(expected_revision).bind(status_id).execute(&mut *tx).await?;
    if result.rows_affected() != 1 {
        return Err(CoreError::conflict(
            "version_conflict",
            "ticket revision conflict",
        ));
    }
    write_inputs(&mut *tx, actor_id, &old, &approved.writes).await?;
    let comment_id = match &approved.comment {
        Some(text) => {
            Some(super::comments::insert_transition_comment(&mut *tx, actor_id, &old, text).await?)
        }
        None => None,
    };
    let mut updated = ticket(
        sqlx::query_as::<_, TicketRow>(&format!(
            "SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1"
        ))
        .bind(ticket_id)
        .fetch_one(&mut *tx)
        .await?,
    );
    attach_labels(&mut *tx, &mut updated).await?;
    save_snapshot(&mut *tx, &updated, actor_id, command_id, None).await?;
    attach_derived(&mut *tx, &mut updated, actor_id).await?;
    // The derived end is not part of the revision. A single-Ticket response still carries it,
    // the same way a read does, so replacing the open Ticket does not drop a calculable end.
    attach_planned_end(&mut *tx, &mut updated).await?;
    let facts = json!({"ticketId":ticket_id,"fromStatusId":old.status_id,"toStatusId":status_id,"revisionNo":updated.revision_no,
        "transitionId":resolution.transition.as_ref().map(|t| t.id),"transitionName":resolution.transition.as_ref().map(|t| t.name.clone()),
        "workflowVersion":resolution.workflow_version,
        "inputs":{"fields":approved.writes.fields(),"reasonProvided":approved.reason.is_some(),"commentId":comment_id}});
    let (change_seq, _) = record_change(
        &mut *tx,
        &updated,
        actor_id,
        command_id,
        "ticket.status_changed",
        facts,
    )
    .await?;
    if let Some(reason) = &approved.reason {
        // The reason text belongs to the activity entry, which is scoped like the Ticket; the event only says one was given.
        sqlx::query("UPDATE penfii.activity_entries SET data=data||jsonb_build_object('reason',$3::text) WHERE ticket_id=$1 AND ticket_revision_no=$2 AND activity_kind='ticket.status_changed'")
            .bind(ticket_id).bind(updated.revision_no).bind(reason).execute(&mut *tx).await?;
    }
    Ok(StatusOutcome::Changed {
        updated,
        change_seq,
    })
}

/// A live Ticket with its Labels. `lock` takes the row lock for a command.
pub(crate) async fn load_live_ticket(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    lock: bool,
) -> Result<Ticket, CoreError> {
    if lock {
        planning::lock_ticket_project(&mut *conn, ticket_id).await?;
    }
    let lock = if lock { " FOR UPDATE OF t" } else { "" };
    let row=sqlx::query_as::<_,TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL{lock}")).bind(ticket_id).fetch_optional(&mut *conn).await?.ok_or(CoreError::NotFound)?;
    let mut value = ticket(row);
    attach_labels(&mut *conn, &mut value).await?;
    Ok(value)
}

/// A Ticket that may be read: live or archived, never trashed or purged. Reads of an archived Ticket
/// use this; every command keeps [`load_live_ticket`], which is what makes an archived Ticket read-only.
pub(crate) async fn load_readable_ticket(
    conn: &mut PgConnection,
    ticket_id: Uuid,
) -> Result<Ticket, CoreError> {
    let row=sqlx::query_as::<_,TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.trashed_at IS NULL AND t.purged_at IS NULL")).bind(ticket_id).fetch_optional(&mut *conn).await?.ok_or(CoreError::NotFound)?;
    let mut value = ticket(row);
    attach_labels(&mut *conn, &mut value).await?;
    Ok(value)
}

/// The Ticket an event is about, as it is now, for judging a rule's trigger filter: archived and trashed ones too
/// (their events are about them). `actor_id` is whose view the counted subtasks and the like are.
pub(crate) async fn load_event_ticket(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<Ticket>, CoreError> {
    let row = sqlx::query_as::<_, TicketRow>(&format!(
        "SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.purged_at IS NULL"
    ))
    .bind(ticket_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let mut value = ticket(row);
    attach_labels(&mut *conn, &mut value).await?;
    attach_derived(&mut *conn, &mut value, actor_id).await?;
    Ok(Some(value))
}

pub(super) async fn locked_editable_ticket(
    tx: &mut PgConnection,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Ticket, CoreError> {
    planning::lock_ticket_project(&mut *tx, ticket_id).await?;
    let row=sqlx::query_as::<_,TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL FOR UPDATE OF t")).bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    let mut old = ticket(row);
    require_ticket_editor(&mut *tx, old.project_id, old.channel_id, actor_id).await?;
    attach_labels(&mut *tx, &mut old).await?;
    Ok(old)
}

/// A plain status change: no named path, inputs, reason or comment. [`transition_ticket`] with a
/// default request.
pub async fn change_status(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    expected_revision: i64,
    status_id: Uuid,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    transition_ticket(
        pool,
        actor_id,
        ticket_id,
        expected_revision,
        status_id,
        &TransitionRequest::default(),
        idem,
    )
    .await
}

/// The public status-change command (REST, MCP, bulk, Automation): moves a Ticket to `status_id`,
/// optionally along a named transition with inputs (see [`TransitionRequest`]). A refusal is a
/// [`CoreError`] whose code is one of `transition::code` or a system rule code
/// (`unfinished_subtasks`, `parent_archived`, `dependency_blocked`); nothing is written then.
pub async fn transition_ticket(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    expected_revision: i64,
    status_id: Uuid,
    request: &TransitionRequest,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    let old = locked_editable_ticket(&mut tx, actor_id, ticket_id).await?;
    crate::platform::step_guard(&mut tx).await?;
    let command_id = Uuid::new_v4();
    let mut body =
        json!({"ticketId":ticket_id,"expectedRevision":expected_revision,"statusId":status_id});
    if !request.is_plain() {
        body["transition"] = json!({"transitionId":request.transition_id,"inputs":request.inputs,"reason":request.reason,"comment":request.comment});
    }
    if let Some(mut replay) = platform::replay::<Ticket>(
        &mut tx,
        old.workspace_id,
        actor_id,
        idem,
        "ticket.change_status",
        &body,
    )
    .await?
    {
        project_ticket(&mut tx, actor_id, &mut replay).await?;
        tx.commit().await?;
        return Ok((replay, None));
    }
    let workspace = old.workspace_id;
    let project_id = old.project_id;
    let outcome = apply_status_change(
        &mut tx,
        actor_id,
        old,
        expected_revision,
        status_id,
        command_id,
        request,
    )
    .await?;
    let (mut updated, notice) = match outcome {
        StatusOutcome::Unchanged(mut ticket) => {
            attach_planned_end(&mut tx, &mut ticket).await?;
            (ticket, None)
        }
        StatusOutcome::Changed {
            updated,
            change_seq,
        } => {
            let notice = ChangeNotice::Ticket {
                project_id,
                change_seq,
                ticket_id,
                ticket_revision_no: updated.revision_no,
                change_kind: "ticket.status_changed".into(),
                write_id: None,
                shown_in: Default::default(),
            };
            (updated, Some(notice))
        }
    };
    platform::finish(&mut tx, workspace, actor_id, idem, 200, &updated).await?;
    project_ticket(&mut tx, actor_id, &mut updated).await?;
    tx.commit().await?;
    Ok((updated, notice))
}

/// Drag-and-drop in one command: an optional State change plus an optional new place in the
/// shared order. A pure reorder is not a Ticket edit, so it adds no revision.
pub async fn move_ticket(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    expected_revision: Option<i64>,
    status_id: Option<Uuid>,
    placement: planning::Placement,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    move_ticket_with(
        pool,
        actor_id,
        ticket_id,
        expected_revision,
        status_id,
        placement,
        &TransitionRequest::default(),
        idem,
    )
    .await
}

/// [`move_ticket`] with a transition request (named path, inputs, reason, comment) for the State
/// change, if there is one. The reorder and the State change stay one transaction: a refused
/// transition repositions nothing.
#[allow(clippy::too_many_arguments)]
pub async fn move_ticket_with(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    expected_revision: Option<i64>,
    status_id: Option<Uuid>,
    placement: planning::Placement,
    request: &TransitionRequest,
    idem: &str,
) -> Result<(Ticket, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    let old = locked_editable_ticket(&mut tx, actor_id, ticket_id).await?;
    let command_id = Uuid::new_v4();
    let mut body = json!({"ticketId":ticket_id,"expectedRevision":expected_revision,"statusId":status_id,"placement":placement.to_json()});
    if !request.is_plain() {
        body["transition"] = json!({"transitionId":request.transition_id,"inputs":request.inputs,"reason":request.reason,"comment":request.comment});
    }
    if let Some(mut replay) = platform::replay::<Ticket>(
        &mut tx,
        old.workspace_id,
        actor_id,
        idem,
        "ticket.move",
        &body,
    )
    .await?
    {
        project_ticket(&mut tx, actor_id, &mut replay).await?;
        tx.commit().await?;
        return Ok((replay, None));
    }
    let workspace = old.workspace_id;
    let project_id = old.project_id;
    let changes_status = status_id.is_some_and(|id| id != old.status_id);
    if changes_status && expected_revision.is_none() {
        return Err(CoreError::validation(
            "expectedRevision is required when the status changes",
        ));
    }
    let mut current = old.clone();
    let mut notice = None;
    if changes_status {
        let outcome = apply_status_change(
            &mut tx,
            actor_id,
            old,
            expected_revision.unwrap_or_default(),
            status_id.unwrap_or_default(),
            command_id,
            request,
        )
        .await?;
        if let StatusOutcome::Changed {
            updated,
            change_seq,
        } = outcome
        {
            notice = Some(ChangeNotice::Ticket {
                project_id,
                change_seq,
                ticket_id,
                ticket_revision_no: updated.revision_no,
                change_kind: "ticket.status_changed".into(),
                write_id: None,
                shown_in: Default::default(),
            });
            current = updated;
        }
    }
    let reordered =
        planning::reposition(&mut tx, actor_id, project_id, ticket_id, placement).await?;
    if reordered && notice.is_none() {
        let change_seq = project_change(
            &mut tx,
            project_id,
            ticket_id,
            current.revision_no,
            "ticket.reordered",
        )
        .await?;
        notice = Some(ChangeNotice::Ticket {
            project_id,
            change_seq,
            ticket_id,
            ticket_revision_no: current.revision_no,
            change_kind: "ticket.reordered".into(),
            write_id: None,
            shown_in: Default::default(),
        });
    }
    attach_derived(&mut tx, &mut current, actor_id).await?;
    attach_planned_end(&mut tx, &mut current).await?;
    platform::finish(&mut tx, workspace, actor_id, idem, 200, &current).await?;
    project_ticket(&mut tx, actor_id, &mut current).await?;
    tx.commit().await?;
    Ok((current, notice))
}

pub async fn children(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Vec<Ticket>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let access = read_access(&mut tx, actor_id, ticket_id).await?;
    // An archived parent shows its archived children too: they were archived with it.
    let archived_parent = !access.live;
    let rows = sqlx::query_as::<_, TicketRow>(&format!("SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.parent_id=$1 AND ($2 OR t.archived_at IS NULL) AND t.trashed_at IS NULL AND t.purged_at IS NULL ORDER BY t.created_at,t.id"))
        .bind(ticket_id)
        .bind(archived_parent)
        .fetch_all(&mut *tx)
        .await?;
    let mut access: HashMap<Uuid, bool> = HashMap::new();
    let mut out = Vec::new();
    for row in rows {
        let mut item = ticket(row);
        if let Some(channel_id) = item.channel_id {
            if let std::collections::hash_map::Entry::Vacant(e) = access.entry(channel_id) {
                let allowed = channel_allowed(&mut tx, Some(channel_id), actor_id).await?;
                e.insert(allowed);
            }
            if !access[&channel_id] {
                continue;
            }
        }
        attach_labels(&mut tx, &mut item).await?;
        attach_derived(&mut tx, &mut item, actor_id).await?;
        project_ticket(&mut tx, actor_id, &mut item).await?;
        out.push(item);
    }
    super::attach_planned_ends(&mut tx, &mut out).await?;
    tx.commit().await?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_description_is_kept_exactly_and_a_bad_reference_refused() {
        let text = "  *x*  \r\n";
        assert_eq!(clean_description(text.to_string()).unwrap(), text);
        assert!(matches!(
            clean_description("[x](penfii:ticket/not-an-id)".to_string()),
            Err(CoreError::Rule { .. }) | Err(CoreError::Validation(_))
        ));
    }
}
