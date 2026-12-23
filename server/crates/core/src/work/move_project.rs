//! Moving a Ticket (and, on request, its subtree) to another Project of the Workspace (PFI-057).
//!
//! The Ticket keeps its id, comments, files, history, creator, requester and watchers. It gets the next key of the
//! target; every key it had stays in `ticket_key_aliases`. Nothing is guessed: whatever the target cannot take
//! over by itself (state, type, labels, estimate unit, assignee) is a choice the caller makes, and a move with an
//! open choice, or one that loses Sprint, Milestone or pin links without `acknowledgeLoss`, changes nothing.
//! `dryRun` returns the same plan the move would execute.

use penfii_contracts::Ticket;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use super::changes::{project_change, record_change, save_snapshot};
use super::tickets::{check_system_rules, locked_editable_ticket};
use super::{TICKET_COLUMNS, TICKET_FROM, TicketRow, attach_labels, load_readable_ticket, ticket};
use crate::error::CoreError;
use crate::platform::{self, ChangeNotice};
use crate::project_role::{channel_allowed, require_project_role};

const SUBTREE_MAX: usize = 200;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MoveInput {
    pub target_project_id: Uuid,
    pub expected_revision: i64,
    /// `SUBTREE` or `DETACH`; required when the Ticket has a parent or children.
    pub hierarchy_mode: Option<String>,
    /// Source state id to target state id.
    pub status_map: HashMap<Uuid, Uuid>,
    /// Source type id to a target type id, or null for none.
    pub type_map: HashMap<Uuid, Option<Uuid>>,
    /// Source label id to a target label id, or null to drop it.
    pub label_map: HashMap<Uuid, Option<Uuid>>,
    /// `CLEAR` or `KEEP_VALUE` (the same number in the target's unit; never converted).
    pub estimate: Option<String>,
    /// `CLEAR`: people who do not take part in the target lose the assignment.
    pub assignee: Option<String>,
    pub acknowledge_loss: bool,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveOption {
    pub id: Option<Uuid>,
    pub name: String,
}

/// A value the target cannot take over by itself.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveNeed {
    /// `status`, `type`, `label`, `estimate` or `assignee`.
    pub kind: String,
    pub source_id: Option<Uuid>,
    pub name: String,
    pub options: Vec<MoveOption>,
    pub suggested: Option<Uuid>,
    /// For a state choice: the keys of the Tickets in the moved set that are in that state.
    #[serde(default)]
    pub ticket_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveLoss {
    /// `sprint`, `milestone` or `pin`.
    pub kind: String,
    pub ticket_key: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedRef {
    pub id: Uuid,
    pub old_key: String,
    pub new_key: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveResult {
    pub dry_run: bool,
    pub source_project_id: Uuid,
    pub target_project_id: Uuid,
    /// The Tickets that move (new keys only once moved).
    pub tickets: Vec<MovedRef>,
    pub needs: Vec<MoveNeed>,
    pub loss: Vec<MoveLoss>,
    /// Plain facts the caller is told (a channel that is left, a mirror that was removed).
    pub notes: Vec<String>,
    pub ticket: Option<Ticket>,
}

/// The seam for mirrors (PFI-058): called once inside the move's transaction, after the Tickets were rewritten,
/// with every moved Ticket. A mirror of a moved Ticket that now sits in the Project that shows the mirror must be
/// removed here (it would show the same Ticket twice); mirrors in other Projects stay. Returns notes for the caller.
pub(crate) async fn on_tickets_moved(
    tx: &mut PgConnection,
    actor_id: Uuid,
    moved: &[(Uuid, Uuid, Uuid)],
) -> Result<Vec<String>, CoreError> {
    // (ticket id, source project, target project).
    super::mirror::on_moved(tx, actor_id, moved).await
}

fn extra(key: &str, value: Value) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert(key.into(), value);
    map
}

fn open_category(category: &str) -> bool {
    matches!(category, "NOT_STARTED" | "IN_PROGRESS")
}

struct TargetState {
    id: Uuid,
    name: String,
    category: String,
    initial: bool,
}

pub async fn move_to_project(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    input: MoveInput,
    idem: &str,
) -> Result<(MoveResult, Vec<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    crate::platform::permission_change_gate(&mut tx, crate::platform::ChangeOf::Ticket(ticket_id))
        .await?;
    let source_project: Uuid =
        sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1 AND trashed_at IS NULL AND purged_at IS NULL")
            .bind(ticket_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    let target = input.target_project_id;
    let (workspace, _) = require_project_role(&mut tx, target, actor_id, true).await?;
    let body = serde_json::to_value(&input).map_err(|e| CoreError::Internal(e.to_string()))?;
    if !input.dry_run
        && let Some(done) = platform::replay::<MoveResult>(
            &mut tx,
            workspace,
            actor_id,
            idem,
            "ticket.move_project",
            &json!({"ticketId": ticket_id, "body": body}),
        )
        .await?
    {
        return Ok((done, Vec::new()));
    }
    if source_project == target {
        return Err(CoreError::conflict(
            "same_project",
            "the Ticket is already in this project",
        ));
    }
    // Both Project rows, in a fixed order: Move is the only writer of two Projects. `FOR NO KEY UPDATE` as every
    // Project writer lock, so a foreign-key lock of another writer never makes it wait.
    let mut both = [source_project, target];
    both.sort();
    for id in both {
        crate::planning::lock_project(&mut tx, id).await?;
    }
    // Checked before the Ticket is locked: a Ticket that moved while this command waited is in a Project whose lock
    // this command does not hold.
    let now: Uuid = sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id=$1")
        .bind(ticket_id)
        .fetch_one(&mut *tx)
        .await?;
    if now != source_project {
        return Err(CoreError::conflict(
            "same_project",
            "the Ticket moved meanwhile",
        ));
    }
    let root = locked_editable_ticket(&mut tx, actor_id, ticket_id).await?;
    if root.workspace_id != workspace {
        return Err(CoreError::validation(
            "the target project must be in the same workspace",
        ));
    }
    if root.revision_no != input.expected_revision {
        return Err(CoreError::conflict(
            "version_conflict",
            "the Ticket changed; read it again",
        ));
    }
    let archived: bool =
        sqlx::query_scalar("SELECT archived_at IS NOT NULL FROM penfii.projects WHERE id=$1")
            .bind(target)
            .fetch_one(&mut *tx)
            .await?;
    if archived {
        return Err(CoreError::conflict(
            "target_project_archived",
            "the target project is archived",
        ));
    }

    // The set that moves.
    let descendants: Vec<(Uuid, bool)> = sqlx::query_as(
        "WITH RECURSIVE d AS (SELECT id FROM penfii.tickets WHERE parent_id=$1 AND purged_at IS NULL
           UNION SELECT t.id FROM penfii.tickets t JOIN d ON t.parent_id=d.id WHERE t.purged_at IS NULL)
         SELECT t.id, t.trashed_at IS NOT NULL FROM penfii.tickets t JOIN d USING (id) ORDER BY t.created_at, t.id",
    )
    .bind(ticket_id)
    .fetch_all(&mut *tx)
    .await?;
    let mode = input.hierarchy_mode.as_deref();
    if !matches!(mode, None | Some("SUBTREE") | Some("DETACH")) {
        return Err(CoreError::validation(
            "hierarchyMode must be SUBTREE or DETACH",
        ));
    }
    let affected_ids: Vec<Uuid> = descendants
        .iter()
        .map(|d| d.0)
        .chain(root.parent_id)
        .collect();
    if (!descendants.is_empty() || root.parent_id.is_some()) && mode.is_none() {
        return Err(CoreError::rule_extra(
            "hierarchy_split_requires_confirmation",
            "the Ticket has a parent or children: choose SUBTREE or DETACH",
            extra("tickets", json!(affected_ids)),
        ));
    }
    if mode == Some("SUBTREE") && root.parent_id.is_some() {
        return Err(CoreError::validation(
            "a child cannot take its parent along; use DETACH",
        ));
    }
    let subtree = mode == Some("SUBTREE");
    if subtree && descendants.iter().any(|d| d.1) {
        return Err(CoreError::rule(
            "subtree_has_trashed",
            "a descendant is in the trash; restore or purge it first",
        ));
    }
    if subtree && descendants.len() + 1 > SUBTREE_MAX {
        return Err(CoreError::rule(
            "subtree_too_large",
            "too many Tickets to move at once",
        ));
    }
    let mut set_ids = vec![root.id];
    if subtree {
        set_ids.extend(descendants.iter().map(|d| d.0));
    }
    let mut tickets: Vec<Ticket> = Vec::new();
    for id in &set_ids {
        let row = sqlx::query_as::<_, TicketRow>(&format!(
            "SELECT {TICKET_COLUMNS} FROM {TICKET_FROM} WHERE t.id=$1 FOR UPDATE OF t"
        ))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        let mut value = ticket(row);
        attach_labels(&mut tx, &mut value).await?;
        if !channel_allowed(&mut tx, value.channel_id, actor_id).await? {
            return Err(CoreError::NotFound);
        }
        if let Some(channel) = value.channel_id {
            let private: bool =
                sqlx::query_scalar("SELECT visibility='PRIVATE' FROM penfii.channels WHERE id=$1")
                    .bind(channel)
                    .fetch_one(&mut *tx)
                    .await?;
            if private {
                return Err(CoreError::conflict(
                    "channel_restricted",
                    "a Ticket in a private channel cannot be moved",
                ));
            }
        }
        tickets.push(value);
    }

    // Mapping.
    let states: Vec<TargetState> = sqlx::query(
        "SELECT id,name,category,is_initial FROM penfii.workflow_statuses WHERE project_id=$1 AND retired_at IS NULL ORDER BY position,id",
    )
    .bind(target)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|r| -> Result<_, sqlx::Error> {
        Ok(TargetState { id: r.try_get("id")?, name: r.try_get("name")?, category: r.try_get("category")?, initial: r.try_get("is_initial")? })
    })
    .collect::<Result<_, _>>()?;
    let mut needs: Vec<MoveNeed> = Vec::new();
    let mut status_to: HashMap<Uuid, Uuid> = HashMap::new();
    let mut seen: HashSet<Uuid> = HashSet::new();
    for t in &tickets {
        if !seen.insert(t.status_id) {
            continue;
        }
        let (name, category): (String, String) =
            sqlx::query_as("SELECT name,category FROM penfii.workflow_statuses WHERE id=$1")
                .bind(t.status_id)
                .fetch_one(&mut *tx)
                .await?;
        let open = open_category(&category);
        let legal: Vec<&TargetState> = states
            .iter()
            .filter(|s| open_category(&s.category) == open)
            .collect();
        if legal.is_empty() {
            return Err(CoreError::rule(
                "no_compatible_state",
                "the target project has no state that keeps the Ticket open or closed",
            ));
        }
        if let Some(chosen) = input.status_map.get(&t.status_id) {
            if !legal.iter().any(|s| s.id == *chosen) {
                return Err(CoreError::validation(
                    "statusMap names a state the target cannot take for this Ticket",
                ));
            }
            status_to.insert(t.status_id, *chosen);
            continue;
        }
        let same: Vec<&&TargetState> = legal
            .iter()
            .filter(|s| s.name.to_lowercase() == name.to_lowercase())
            .collect();
        if same.len() == 1 {
            status_to.insert(t.status_id, same[0].id);
            continue;
        }
        let suggested = legal
            .iter()
            .find(|s| s.category == category)
            .or_else(|| legal.iter().find(|s| s.initial))
            .or_else(|| legal.first())
            .map(|s| s.id);
        needs.push(MoveNeed {
            kind: "status".into(),
            source_id: Some(t.status_id),
            name,
            options: legal
                .iter()
                .map(|s| MoveOption {
                    id: Some(s.id),
                    name: s.name.clone(),
                })
                .collect(),
            suggested,
            ticket_keys: tickets
                .iter()
                .filter(|x| x.status_id == t.status_id)
                .map(|x| x.key.clone())
                .collect(),
        });
    }
    // Types.
    let target_types: Vec<(Uuid, String)> = sqlx::query_as("SELECT id,name FROM penfii.ticket_types WHERE project_id=$1 AND retired_at IS NULL ORDER BY name,id")
        .bind(target)
        .fetch_all(&mut *tx)
        .await?;
    let mut type_to: HashMap<Uuid, Option<Uuid>> = HashMap::new();
    for t in &tickets {
        let Some(kind) = &t.ticket_type else { continue };
        if type_to.contains_key(&kind.id)
            || needs
                .iter()
                .any(|n| n.kind == "type" && n.source_id == Some(kind.id))
        {
            continue;
        }
        if let Some(chosen) = input.type_map.get(&kind.id) {
            if let Some(id) = chosen
                && !target_types.iter().any(|(t, _)| t == id)
            {
                return Err(CoreError::validation(
                    "typeMap names a type the target does not have",
                ));
            }
            type_to.insert(kind.id, *chosen);
        } else if let Some((id, _)) = target_types
            .iter()
            .find(|(_, n)| n.to_lowercase() == kind.name.to_lowercase())
        {
            type_to.insert(kind.id, Some(*id));
        } else {
            let mut options = vec![MoveOption {
                id: None,
                name: String::new(),
            }];
            options.extend(target_types.iter().map(|(id, n)| MoveOption {
                id: Some(*id),
                name: n.clone(),
            }));
            needs.push(MoveNeed {
                kind: "type".into(),
                source_id: Some(kind.id),
                name: kind.name.clone(),
                options,
                suggested: None,
                ticket_keys: Vec::new(),
            });
        }
    }
    // Labels.
    let target_labels: Vec<(Uuid, String)> = sqlx::query_as("SELECT id,name FROM penfii.labels WHERE project_id=$1 AND retired_at IS NULL ORDER BY name,id")
        .bind(target)
        .fetch_all(&mut *tx)
        .await?;
    let mut label_to: HashMap<Uuid, Option<Uuid>> = HashMap::new();
    for label in tickets.iter().flat_map(|t| t.labels.iter()) {
        if label_to.contains_key(&label.id)
            || needs
                .iter()
                .any(|n| n.kind == "label" && n.source_id == Some(label.id))
        {
            continue;
        }
        if let Some(chosen) = input.label_map.get(&label.id) {
            if let Some(id) = chosen
                && !target_labels.iter().any(|(l, _)| l == id)
            {
                return Err(CoreError::validation(
                    "labelMap names a label the target does not have",
                ));
            }
            label_to.insert(label.id, *chosen);
        } else if let Some((id, _)) = target_labels
            .iter()
            .find(|(_, n)| n.to_lowercase() == label.name.to_lowercase())
        {
            label_to.insert(label.id, Some(*id));
        } else {
            let mut options = vec![MoveOption {
                id: None,
                name: String::new(),
            }];
            options.extend(target_labels.iter().map(|(id, n)| MoveOption {
                id: Some(*id),
                name: n.clone(),
            }));
            needs.push(MoveNeed {
                kind: "label".into(),
                source_id: Some(label.id),
                name: label.name.clone(),
                options,
                suggested: None,
                ticket_keys: Vec::new(),
            });
        }
    }
    // Estimate unit.
    let target_unit: String =
        sqlx::query_scalar("SELECT estimate_unit FROM penfii.projects WHERE id=$1")
            .bind(target)
            .fetch_one(&mut *tx)
            .await?;
    let estimate_mismatch = tickets
        .iter()
        .any(|t| t.estimate.as_ref().is_some_and(|e| e.unit != target_unit));
    let mut keep_estimate = false;
    if estimate_mismatch {
        match input.estimate.as_deref() {
            Some("CLEAR") => {}
            Some("KEEP_VALUE") if target_unit != "NONE" => keep_estimate = true,
            Some(_) => {
                return Err(CoreError::validation(
                    "estimate must be CLEAR or KEEP_VALUE (the target has a unit)",
                ));
            }
            None => {
                let mut options = vec![MoveOption {
                    id: None,
                    name: "CLEAR".into(),
                }];
                if target_unit != "NONE" {
                    options.push(MoveOption {
                        id: None,
                        name: "KEEP_VALUE".into(),
                    });
                }
                needs.push(MoveNeed {
                    kind: "estimate".into(),
                    source_id: None,
                    name: target_unit.clone(),
                    options,
                    suggested: None,
                    ticket_keys: Vec::new(),
                });
            }
        }
    }
    // Assignees.
    let mut clear_assignees: HashSet<Uuid> = HashSet::new();
    for user in tickets
        .iter()
        .filter_map(|t| t.assignee_id)
        .collect::<HashSet<_>>()
    {
        if !crate::access::in_share_scope(&mut tx, target, None, user).await? {
            clear_assignees.insert(user);
        }
    }
    if !clear_assignees.is_empty() && input.assignee.as_deref() != Some("CLEAR") {
        needs.push(MoveNeed {
            kind: "assignee".into(),
            source_id: None,
            name: String::new(),
            options: vec![MoveOption {
                id: None,
                name: "CLEAR".into(),
            }],
            suggested: None,
            ticket_keys: Vec::new(),
        });
    }

    // What the move loses.
    let mut loss: Vec<MoveLoss> = Vec::new();
    for t in &tickets {
        let sprints: Vec<String> = sqlx::query_scalar(
            "SELECT s.name FROM penfii.sprint_assignments a JOIN penfii.sprints s ON s.id=a.sprint_id WHERE a.ticket_id=$1 AND a.ended_at IS NULL",
        )
        .bind(t.id)
        .fetch_all(&mut *tx)
        .await?;
        loss.extend(sprints.into_iter().map(|n| MoveLoss {
            kind: "sprint".into(),
            ticket_key: t.key.clone(),
            name: Some(n),
        }));
        let milestones: Vec<String> = sqlx::query_scalar("SELECT m.name FROM penfii.ticket_milestones tm JOIN penfii.milestones m ON m.id=tm.milestone_id WHERE tm.ticket_id=$1")
            .bind(t.id)
            .fetch_all(&mut *tx)
            .await?;
        loss.extend(milestones.into_iter().map(|n| MoveLoss {
            kind: "milestone".into(),
            ticket_key: t.key.clone(),
            name: Some(n),
        }));
        let pins: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.project_pins WHERE ticket_id=$1 AND project_id=$2",
        )
        .bind(t.id)
        .bind(source_project)
        .fetch_one(&mut *tx)
        .await?;
        if pins > 0 {
            loss.push(MoveLoss {
                kind: "pin".into(),
                ticket_key: t.key.clone(),
                name: None,
            });
        }
    }
    let mut notes: Vec<String> = Vec::new();
    if tickets.iter().any(|t| t.channel_id.is_some()) {
        notes.push("channel_cleared".into());
    }
    let refs = |new_keys: &HashMap<Uuid, String>| -> Vec<MovedRef> {
        tickets
            .iter()
            .map(|t| MovedRef {
                id: t.id,
                old_key: t.key.clone(),
                new_key: new_keys.get(&t.id).cloned().unwrap_or_default(),
                title: t.title.clone(),
            })
            .collect()
    };
    let mut result = MoveResult {
        dry_run: input.dry_run,
        source_project_id: source_project,
        target_project_id: target,
        tickets: refs(&HashMap::new()),
        needs,
        loss,
        notes,
        ticket: None,
    };
    if input.dry_run {
        return Ok((result, Vec::new()));
    }
    if !result.needs.is_empty() {
        return Err(CoreError::rule_extra(
            "mapping_required",
            "the target needs choices before the move",
            extra("needs", json!(result.needs)),
        ));
    }
    if !result.loss.is_empty() && !input.acknowledge_loss {
        return Err(CoreError::rule_extra(
            "confirmation_required",
            "the move drops Sprint, Milestone or pin links; acknowledge the loss",
            extra("loss", json!(result.loss)),
        ));
    }

    // Execute.
    let command_id = Uuid::new_v4();
    let target_cats: HashMap<Uuid, String> =
        states.iter().map(|s| (s.id, s.category.clone())).collect();
    let mut notices: Vec<ChangeNotice> = Vec::new();
    let mut new_keys: HashMap<Uuid, String> = HashMap::new();
    let mut moved_triples: Vec<(Uuid, Uuid, Uuid)> = Vec::new();
    let mut root_after: Option<Ticket> = None;

    // Children that stay behind become independent Tasks (before the parent leaves).
    if mode == Some("DETACH") {
        let direct: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.tickets WHERE parent_id=$1 AND purged_at IS NULL ORDER BY created_at,id")
            .bind(root.id)
            .fetch_all(&mut *tx)
            .await?;
        for child in direct {
            sqlx::query("UPDATE penfii.tickets SET parent_id=NULL,hierarchy_kind=CASE WHEN hierarchy_kind='SUBTASK' THEN 'TASK' ELSE hierarchy_kind END,revision_no=revision_no+1,updated_at=now() WHERE id=$1")
                .bind(child)
                .execute(&mut *tx)
                .await?;
            let after = load_readable_ticket_any(&mut tx, child).await?;
            save_snapshot(&mut tx, &after, actor_id, command_id, None).await?;
            let (seq, _) = record_change(&mut tx, &after, actor_id, command_id, "ticket.updated", json!({"ticketId": child, "revisionNo": after.revision_no, "reason": "parent_moved"})).await?;
            notices.push(ChangeNotice::Ticket {
                project_id: source_project,
                change_seq: seq,
                ticket_id: child,
                ticket_revision_no: after.revision_no,
                change_kind: "ticket.updated".into(),
                write_id: None,
            });
        }
    }

    for old in &tickets {
        let counter = sqlx::query("UPDATE penfii.projects SET ticket_seq=ticket_seq+1 WHERE id=$1 RETURNING ticket_prefix,ticket_seq")
            .bind(target)
            .fetch_one(&mut *tx)
            .await?;
        let prefix: String = counter.try_get("ticket_prefix")?;
        let sequence: i64 = counter.try_get("ticket_seq")?;
        let new_key = crate::ticket_key::format_key(&prefix, sequence);
        sqlx::query("INSERT INTO penfii.ticket_key_aliases(workspace_id,alias_key,ticket_id,from_project_id,moved_by) VALUES($1,upper($2),$3,$4,$5)")
            .bind(workspace)
            .bind(&old.key)
            .bind(old.id)
            .bind(source_project)
            .bind(actor_id)
            .execute(&mut *tx)
            .await?;
        let to_status = status_to[&old.status_id];
        let old_category: String =
            sqlx::query_scalar("SELECT category FROM penfii.workflow_statuses WHERE id=$1")
                .bind(old.status_id)
                .fetch_one(&mut *tx)
                .await?;
        if target_cats[&to_status] != old_category {
            check_system_rules(&mut tx, old, &target_cats[&to_status]).await?;
        }
        // Sprint accounting while the Ticket still has its old state and estimate.
        let open: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM penfii.sprint_assignments WHERE ticket_id=$1 AND ended_at IS NULL",
        )
        .bind(old.id)
        .fetch_all(&mut *tx)
        .await?;
        for assignment in open {
            sqlx::query("UPDATE penfii.sprint_assignments SET ended_at=now(), end_reason='MOVED' WHERE id=$1")
                .bind(assignment)
                .execute(&mut *tx)
                .await?;
            crate::planning::snapshot_assignment_end(&mut tx, assignment).await?;
        }
        sqlx::query("DELETE FROM penfii.ticket_milestones WHERE ticket_id=$1")
            .bind(old.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM penfii.project_pins WHERE ticket_id=$1 AND project_id=$2")
            .bind(old.id)
            .bind(source_project)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM penfii.project_ticket_order WHERE ticket_id=$1")
            .bind(old.id)
            .execute(&mut *tx)
            .await?;
        crate::planning::append_order(&mut tx, target, old.id).await?;
        sqlx::query("UPDATE penfii.ticket_dependencies SET project_id=$2 WHERE successor_id=$1")
            .bind(old.id)
            .bind(target)
            .execute(&mut *tx)
            .await?;
        let new_type = old
            .ticket_type
            .as_ref()
            .and_then(|k| type_to.get(&k.id).copied().flatten());
        let assignee = old.assignee_id.filter(|u| !clear_assignees.contains(u));
        let detached_root = old.id == root.id && mode == Some("DETACH");
        let (estimate_value, estimate_unit) = match &old.estimate {
            Some(e) if e.unit == target_unit => (Some(e.value.clone()), Some(e.unit.clone())),
            Some(e) if keep_estimate => (Some(e.value.clone()), Some(target_unit.clone())),
            _ => (None, None),
        };
        sqlx::query("UPDATE penfii.tickets SET project_id=$2,public_key=$3,project_sequence=$4,status_id=$5,ticket_type_id=$6,channel_id=NULL,assignee_id=$7,estimate_value=$8::text::numeric,estimate_unit=$9,
                     parent_id=CASE WHEN $10 THEN NULL ELSE parent_id END,
                     hierarchy_kind=CASE WHEN $10 AND hierarchy_kind='SUBTASK' THEN 'TASK' ELSE hierarchy_kind END,
                     revision_no=revision_no+1,updated_at=now() WHERE id=$1")
            .bind(old.id).bind(target).bind(&new_key).bind(sequence).bind(to_status).bind(new_type).bind(assignee)
            .bind(estimate_value).bind(estimate_unit).bind(detached_root)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM penfii.ticket_labels WHERE ticket_id=$1")
            .bind(old.id)
            .execute(&mut *tx)
            .await?;
        let mut mapped: Vec<Uuid> = old
            .labels
            .iter()
            .filter_map(|l| label_to.get(&l.id).copied().flatten())
            .collect();
        mapped.sort();
        mapped.dedup();
        for label in mapped {
            sqlx::query("INSERT INTO penfii.ticket_labels(ticket_id,label_id) VALUES($1,$2)")
                .bind(old.id)
                .bind(label)
                .execute(&mut *tx)
                .await?;
        }
        let after = load_readable_ticket_any(&mut tx, old.id).await?;
        save_snapshot(&mut tx, &after, actor_id, command_id, None).await?;
        // The source Project's feed and activity learn only that the Ticket left, under its old key.
        let out_seq = project_change(
            &mut tx,
            source_project,
            old.id,
            after.revision_no,
            "ticket.moved_out",
        )
        .await?;
        sqlx::query("INSERT INTO penfii.activity_entries(id,workspace_id,origin_project_id,origin_channel_id,ticket_id,ticket_revision_no,actor_kind,actor_user_id,command_id,activity_kind,data,security_context)
                     VALUES($1,$2,$3,NULL,$4,$5,'USER',$6,$7,'ticket.moved_out',$8,jsonb_build_object('projectId',$3::text,'channelId',NULL))")
            .bind(Uuid::new_v4()).bind(workspace).bind(source_project).bind(old.id).bind(after.revision_no).bind(actor_id).bind(command_id)
            .bind(json!({"oldKey": old.key}))
            .execute(&mut *tx)
            .await?;
        let facts = json!({"ticketId": old.id, "revisionNo": after.revision_no, "fromProjectId": source_project, "toProjectId": target,
                           "oldKey": old.key, "newKey": new_key, "fromStatusId": old.status_id, "toStatusId": to_status,
                           "subtreeIds": set_ids});
        let (seq, _) = record_change(
            &mut tx,
            &after,
            actor_id,
            command_id,
            "ticket.project_moved",
            facts,
        )
        .await?;
        notices.push(ChangeNotice::Ticket {
            project_id: source_project,
            change_seq: out_seq,
            ticket_id: old.id,
            ticket_revision_no: after.revision_no,
            change_kind: "ticket.moved_out".into(),
            write_id: None,
        });
        notices.push(ChangeNotice::Ticket {
            project_id: target,
            change_seq: seq,
            ticket_id: old.id,
            ticket_revision_no: after.revision_no,
            change_kind: "ticket.project_moved".into(),
            write_id: None,
        });
        moved_triples.push((old.id, source_project, target));
        new_keys.insert(old.id, new_key);
        if old.id == root.id {
            root_after = Some(after);
        }
    }
    result
        .notes
        .extend(on_tickets_moved(&mut tx, actor_id, &moved_triples).await?);
    result.tickets = refs(&new_keys);
    result.ticket = root_after;
    platform::finish(&mut tx, workspace, actor_id, idem, 200, &result).await?;
    tx.commit().await?;
    Ok((result, notices))
}

/// A live or archived Ticket by id, whatever Project it is in now (the caller holds the locks and the rights).
async fn load_readable_ticket_any(tx: &mut PgConnection, id: Uuid) -> Result<Ticket, CoreError> {
    load_readable_ticket(tx, id).await
}

/// What a key means now: the Ticket that has it, or the one that had it before a move. The caller then reads the
/// Ticket with its own rights; a key nobody may read is not found.
pub async fn resolve_key(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    key: &str,
) -> Result<(Ticket, &'static str), CoreError> {
    let member: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.workspace_members WHERE workspace_id=$1 AND user_id=$2 AND state='ACTIVE')")
        .bind(workspace_id)
        .bind(actor_id)
        .fetch_one(pool)
        .await?;
    if !member {
        return Err(CoreError::NotFound);
    }
    let key = key.trim().to_uppercase();
    let current: Option<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.tickets WHERE workspace_id=$1 AND upper(public_key)=$2 AND purged_at IS NULL")
        .bind(workspace_id)
        .bind(&key)
        .fetch_optional(pool)
        .await?;
    let (id, how) = match current {
        Some(id) => (id, "CURRENT"),
        None => (
            sqlx::query_scalar("SELECT ticket_id FROM penfii.ticket_key_aliases WHERE workspace_id=$1 AND alias_key=$2")
                .bind(workspace_id)
                .bind(&key)
                .fetch_optional(pool)
                .await?
                .ok_or(CoreError::NotFound)?,
            "PREVIOUS",
        ),
    };
    Ok((super::get_ticket(pool, actor_id, id).await?, how))
}
