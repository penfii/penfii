//! Copying a Ticket into the same or another Project of its Workspace.
//!
//! A copy is a new, independent Ticket made through the ordinary create path (`create_in_tx`): its own number, its
//! place at the end of the target's order, its first revision, its `ticket.created` event, the creator's
//! automatic follow, and the idempotency of a create. It starts in the target's initial state. It does not take
//! the source's comments, activity, revisions, dependencies, Sprint, Milestones, channel, chat origin, mirrors,
//! requester or watchers: the requester is the person copying. What can be chosen (`CopyInclude`) is carried
//! only when the target can hold it; anything that cannot is left out and reported (`excluded`), never guessed
//! and never created in the target (no labels, types or states are made).
//!
//! A source in a private channel is refused: the copy would carry its text and files to everyone who can open
//! the target. The source stays untouched.

use penfii_contracts::{Ticket, TicketRef};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

use super::tickets::{CreateOrigin, check_assignee, create_in_tx, project_ticket};
use super::{TicketInput, load_readable_ticket};
use crate::error::CoreError;
use crate::events::{self, NewEvent};
use crate::files::{self, ObjectStore};
use crate::plan_fields::{self, EstimateInput, ScheduleInput};
use crate::platform::{self, ChangeNotice};
use crate::project_role::{channel_allowed, require_project_role};

/// The most attachment bytes one copy duplicates. More is refused as a whole: a copy never carries some of
/// the files.
const ATTACHMENT_BYTES_MAX: i64 = 64 * 1024 * 1024;

/// What of the source a copy carries besides its title and text.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[serde(deny_unknown_fields)]
pub struct CopyInclude {
    pub priority: bool,
    pub ticket_type: bool,
    pub labels: bool,
    pub assignee: bool,
    pub estimate: bool,
    /// The due date and the planned schedule.
    pub schedule: bool,
    /// The files attached to the Ticket's body (copied, so deleting one Ticket's file never touches the other).
    pub attachments: bool,
}

impl Default for CopyInclude {
    fn default() -> Self {
        Self {
            priority: true,
            ticket_type: true,
            labels: true,
            assignee: false,
            estimate: false,
            schedule: false,
            attachments: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CopyInput {
    pub target_project_id: Uuid,
    /// The copy's title; the source's when absent.
    pub title: Option<String>,
    pub include: CopyInclude,
    /// The state the copy ends in: one of the target workflow's states, reached from the initial state by a normal
    /// transition (its rules and required inputs apply; a refusal refuses the whole copy). The initial state when absent.
    pub status_id: Option<Uuid>,
}

/// Something that was asked for or implied and is not in the copy. `reason` is a stable code.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Excluded {
    pub field: String,
    pub reason: String,
    /// A name the person already sees on the source (a label, for example), never anything else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn excluded(field: &str, reason: &str, detail: Option<String>) -> Excluded {
    Excluded {
        field: field.to_owned(),
        reason: reason.to_owned(),
        detail,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResult {
    pub ticket: Ticket,
    pub excluded: Vec<Excluded>,
    pub source: TicketRef,
}

pub async fn copy_ticket(
    pool: &PgPool,
    store: Option<&ObjectStore>,
    actor_id: Uuid,
    source_id: Uuid,
    input: CopyInput,
    idem: &str,
) -> Result<(CopyResult, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    // Object keys written for this copy; removed again if the transaction does not commit.
    let mut written: Vec<String> = Vec::new();
    let result = run(
        &mut tx,
        store,
        actor_id,
        source_id,
        &input,
        idem,
        &mut written,
    )
    .await;
    let outcome = match result {
        Ok(done) => tx.commit().await.map(|()| done).map_err(CoreError::from),
        Err(error) => Err(error),
    };
    if outcome.is_err()
        && let Some(store) = store
    {
        for key in &written {
            let _ = store.delete(key).await;
        }
    }
    outcome
}

fn body_of(source_id: Uuid, input: &CopyInput) -> Value {
    let mut body = json!({"sourceTicketId": source_id, "targetProjectId": input.target_project_id,
           "title": input.title, "include": input.include});
    // Only when asked for, so a request written before the field existed is still the same request.
    if let Some(status) = input.status_id {
        body["statusId"] = json!(status);
    }
    body
}

async fn run(
    tx: &mut PgConnection,
    store: Option<&ObjectStore>,
    actor_id: Uuid,
    source_id: Uuid,
    input: &CopyInput,
    idem: &str,
    written: &mut Vec<String>,
) -> Result<(CopyResult, Option<ChangeNotice>), CoreError> {
    // The source must be readable now: live or archived, never trashed, and its channel open to the person.
    let source = load_readable_ticket(tx, source_id).await?;
    let (workspace, _) = require_project_role(tx, source.project_id, actor_id, false).await?;
    if !channel_allowed(tx, source.channel_id, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    let (target_workspace, _) =
        require_project_role(tx, input.target_project_id, actor_id, true).await?;
    if target_workspace != workspace {
        return Err(CoreError::validation(
            "the target project must be in the same workspace",
        ));
    }
    let body = body_of(source_id, input);
    if let Some(mut replay) =
        platform::replay::<CopyResult>(tx, workspace, actor_id, idem, "ticket.copy", &body).await?
    {
        project_ticket(tx, actor_id, &mut replay.ticket).await?;
        return Ok((replay, None));
    }
    let target = input.target_project_id;
    let target_archived: bool =
        sqlx::query_scalar("SELECT archived_at IS NOT NULL FROM penfii.projects WHERE id=$1")
            .bind(target)
            .fetch_one(&mut *tx)
            .await?;
    if target_archived {
        return Err(CoreError::conflict(
            "target_project_archived",
            "the target project is archived",
        ));
    }
    if let Some(channel_id) = source.channel_id {
        let private: bool =
            sqlx::query_scalar("SELECT visibility='PRIVATE' FROM penfii.channels WHERE id=$1")
                .bind(channel_id)
                .fetch_one(&mut *tx)
                .await?;
        if private {
            return Err(CoreError::conflict(
                "channel_restricted",
                "a ticket from a private channel cannot be copied: the copy would be open to everyone in the target project",
            ));
        }
    }

    let include = input.include;
    let mut left_out: Vec<Excluded> = Vec::new();
    let same_project = target == source.project_id;

    // Hierarchy: a copy has no children. It keeps its parent only inside the same Project, and only when that
    // parent can still take a child that sits in no channel.
    let mut kind = source.hierarchy_kind.clone();
    let mut parent_id = None;
    if let Some(parent) = source.parent_id {
        if same_project {
            let usable: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.tickets WHERE id=$1 AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL AND channel_id IS NULL)")
                .bind(parent)
                .fetch_one(&mut *tx)
                .await?;
            if usable {
                parent_id = Some(parent);
            }
        }
        if parent_id.is_none() {
            left_out.push(excluded("parent", "parent_not_copied", None));
            if kind == "SUBTASK" {
                kind = "TASK".into();
                left_out.push(excluded("hierarchyKind", "subtask_becomes_task", None));
            }
        }
    }

    let priority = if include.priority {
        source.priority.clone()
    } else {
        None
    };

    let mut type_id = None;
    if include.ticket_type
        && let Some(ticket_type) = &source.ticket_type
    {
        type_id = sqlx::query_scalar("SELECT id FROM penfii.ticket_types WHERE project_id=$1 AND retired_at IS NULL AND lower(name)=lower($2) ORDER BY id LIMIT 1")
            .bind(target)
            .bind(&ticket_type.name)
            .fetch_optional(&mut *tx)
            .await?;
        if type_id.is_none() {
            left_out.push(excluded(
                "type",
                "type_unavailable",
                Some(ticket_type.name.clone()),
            ));
        }
    }

    let mut label_ids: Vec<Uuid> = Vec::new();
    if include.labels {
        for label in &source.labels {
            let found: Option<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.labels WHERE project_id=$1 AND retired_at IS NULL AND lower(name)=lower($2) ORDER BY id LIMIT 1")
                .bind(target)
                .bind(&label.name)
                .fetch_optional(&mut *tx)
                .await?;
            match found {
                Some(id) if !label_ids.contains(&id) => label_ids.push(id),
                Some(_) => {}
                None => left_out.push(excluded(
                    "labels",
                    "label_unavailable",
                    Some(label.name.clone()),
                )),
            }
        }
    }

    let mut assignee_id = None;
    if include.assignee
        && let Some(user) = source.assignee_id
    {
        match check_assignee(tx, workspace, target, None, user, true).await {
            Ok(()) => assignee_id = Some(user),
            Err(CoreError::Validation(_)) => left_out.push(excluded(
                "assignee",
                "assignee_unavailable",
                source.assignee_name.clone(),
            )),
            Err(other) => return Err(other),
        }
    }

    let mut estimate = None;
    if include.estimate
        && let Some(carried) = &source.estimate
    {
        let wanted = EstimateInput {
            value: carried.value.clone(),
            unit: Some(carried.unit.clone()),
        };
        match plan_fields::resolve_estimate(tx, target, &kind, Some(wanted.clone())).await {
            Ok(_) => estimate = Some(wanted),
            Err(CoreError::Rule { code, .. }) => left_out.push(excluded("estimate", code, None)),
            Err(other) => return Err(other),
        }
    }

    let (due_on, schedule) = if include.schedule {
        (
            source.due_on,
            source.schedule.as_ref().map(|s| ScheduleInput {
                planned_start_at: s.planned_start_at,
                duration_minutes: s.duration_minutes,
                is_schedule_milestone: s.is_schedule_milestone,
            }),
        )
    } else {
        (None, None)
    };

    // Files. The body's attachments are copied when asked for; any file the text still names that is not copied
    // becomes its file name, so the copy never points at a file it does not hold.
    let attachments: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT a.file_id,f.byte_size FROM penfii.ticket_attachments a JOIN penfii.files f ON f.id=a.file_id
         WHERE a.ticket_id=$1 AND a.comment_id IS NULL AND f.deleted_at IS NULL AND f.state='AVAILABLE'
         ORDER BY a.attached_at,a.id",
    )
    .bind(source_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut file_map: HashMap<Uuid, Uuid> = HashMap::new();
    if include.attachments && !attachments.is_empty() {
        let total: i64 = attachments.iter().map(|(_, size)| size).sum();
        if total > ATTACHMENT_BYTES_MAX {
            return Err(CoreError::conflict(
                "attachments_too_large",
                "the attachments are too large to copy; copy without them",
            ));
        }
        let store = store.ok_or_else(|| {
            CoreError::Internal("object storage is not available for the copy".into())
        })?;
        for (file_id, _) in &attachments {
            let (new_id, key) =
                files::copy_available(tx, store, actor_id, workspace, *file_id).await?;
            written.push(key);
            file_map.insert(*file_id, new_id);
        }
    } else if !attachments.is_empty() {
        left_out.push(excluded("attachments", "not_included", None));
    }
    let source_description =
        crate::restricted::remove_hidden_files(tx, actor_id, &source.description_md).await?;
    // Uncopied files become labels. Every surviving link names a new attachment.
    let stripped =
        crate::mdfiles::strip_selected(&source_description, |id| !file_map.contains_key(&id), true);
    let description = crate::mdfiles::replace_file_ids(&stripped, &file_map);

    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(&source.title)
        .to_owned();
    let ticket_input = TicketInput {
        title,
        description,
        hierarchy_kind: kind,
        parent_id,
        channel_id: None,
        status_id: None,
        assignee_id,
        requester_id: None,
        priority,
        due_on,
        label_ids,
        type_id,
        estimate,
        schedule,
        file_ids: Vec::new(),
        origin_message_id: None,
        derived_from: None,
    };
    let created = create_in_tx(
        tx,
        actor_id,
        target,
        &ticket_input,
        CreateOrigin::Copy {
            source_ticket_id: source_id,
        },
    )
    .await?;
    let mut new_ticket = created.ticket;
    let mut change_seq = created.change_seq;

    for new_file in file_map.values() {
        sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,comment_id,file_id,attached_by) VALUES($1,$2,NULL,$3,$4)")
            .bind(Uuid::new_v4())
            .bind(new_ticket.id)
            .bind(new_file)
            .bind(actor_id)
            .execute(&mut *tx)
            .await?;
        events::emit_simple(
            tx,
            workspace,
            "FILE",
            *new_file,
            "file.attached",
            Some(actor_id),
            json!({"ticketId": new_ticket.id, "commentId": null}),
        )
        .await?;
    }
    sqlx::query("INSERT INTO penfii.ticket_copies(ticket_id,source_ticket_id,source_project_id,copied_by) VALUES($1,$2,$3,$4)")
        .bind(new_ticket.id)
        .bind(source_id)
        .bind(source.project_id)
        .bind(actor_id)
        .execute(&mut *tx)
        .await?;
    events::emit(
        tx,
        NewEvent {
            workspace_id: workspace,
            target_kind: "TICKET",
            target_id: new_ticket.id,
            target_version: Some(new_ticket.revision_no),
            kind: "ticket.copied",
            actor_user_id: Some(actor_id),
            command_id: created.command_id,
            facts: json!({"sourceTicketId": source_id, "sourceProjectId": source.project_id,
                          "targetProjectId": target}),
            security_context: json!({"projectId": target.to_string(), "channelId": null}),
        },
    )
    .await?;
    // The chosen state, by the same transition a person would make right after creating the ticket.
    if let Some(status) = input.status_id
        && status != new_ticket.status_id
    {
        let revision = new_ticket.revision_no;
        match super::tickets::apply_status_change(
            tx,
            actor_id,
            new_ticket.clone(),
            revision,
            status,
            created.command_id,
            &super::TransitionRequest::default(),
        )
        .await?
        {
            super::tickets::StatusOutcome::Changed {
                updated,
                change_seq: seq,
            } => {
                new_ticket = updated;
                change_seq = seq;
            }
            super::tickets::StatusOutcome::Unchanged(ticket) => new_ticket = ticket,
        }
    }
    let mut result = CopyResult {
        source: TicketRef {
            id: source.id,
            key: source.key.clone(),
            title: source.title.clone(),
            hierarchy_kind: source.hierarchy_kind.clone(),
        },
        ticket: new_ticket,
        excluded: left_out,
    };
    platform::finish(tx, workspace, actor_id, idem, 201, &result).await?;
    project_ticket(tx, actor_id, &mut result.ticket).await?;
    let notice = ChangeNotice::Ticket {
        project_id: target,
        change_seq,
        ticket_id: result.ticket.id,
        ticket_revision_no: result.ticket.revision_no,
        change_kind: "ticket.created".into(),
        write_id: None,
    };
    Ok((result, Some(notice)))
}

/// The source a copy came from, for someone who can read that source now. Otherwise nothing: not that there is
/// one, not where.
pub(crate) async fn readable_copy_source(
    conn: &mut PgConnection,
    ticket_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<TicketRef>, CoreError> {
    let row = sqlx::query(
        "SELECT s.id,s.public_key,s.title,s.hierarchy_kind FROM penfii.ticket_copies c
         JOIN penfii.tickets s ON s.id=c.source_ticket_id WHERE c.ticket_id=$1",
    )
    .bind(ticket_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let id: Uuid = row.try_get("id")?;
    if !crate::visibility::tickets(conn, actor_id, &[id])
        .await?
        .contains(&id)
    {
        return Ok(None);
    }
    Ok(Some(TicketRef {
        id,
        key: row.try_get("public_key")?,
        title: row.try_get("title")?,
        hierarchy_kind: row.try_get("hierarchy_kind")?,
    }))
}
