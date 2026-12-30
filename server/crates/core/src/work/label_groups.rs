//! Label groups (PFI-169): a Project's labels sorted into groups, some of them single-choice.
//!
//! Who may do what is the rule of labels (a Project editor or admin makes a label), nothing new. A group is read by
//! every participant. The rule of a single-choice group — a live Ticket carries at most one of its labels — is kept
//! by every writer of a Ticket's labels through [`single_violations`] and [`apply_additions`]. A conversion that would
//! break it for Tickets that already carry two labels of the group is refused with the list of those Tickets, and
//! nothing is changed until each of them has been settled one by one: no label is ever removed on its own.

use std::collections::{HashMap, HashSet};

use penfii_contracts::LabelGroup;
use serde_json::{Map, Value, json};
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::CoreError;
use crate::project_role::{channel_allowed, require_project_role};

pub const GROUP_NAME_MAX_CHARS: usize = 50;

/// Most groups one Project keeps; a picker of more is not a picker.
pub const MAX_GROUPS_PER_PROJECT: i64 = 50;

/// At most this many Tickets are listed when a conversion is refused. The list is what a person works through, and
/// they work through it again after each settlement.
const CONFLICT_LIST_MAX: i64 = 200;

fn version_conflict(current: i64) -> CoreError {
    CoreError::stale(
        "version_conflict",
        "the label group changed since you opened it",
        "currentVersion",
        current,
    )
}

fn is_unique(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if db.is_unique_violation())
}

fn name_taken() -> CoreError {
    CoreError::conflict(
        "label_group_name_taken",
        "a label group with this name already exists in the Project",
    )
}

fn clean_name(name: &str) -> Result<String, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > GROUP_NAME_MAX_CHARS || name.contains('\0') {
        return Err(CoreError::validation(
            "label group name must be 1..50 characters",
        ));
    }
    Ok(name.to_owned())
}

fn clean_selection(selection: &str) -> Result<&'static str, CoreError> {
    match selection {
        "MULTIPLE" => Ok("MULTIPLE"),
        "SINGLE" => Ok("SINGLE"),
        _ => Err(CoreError::validation(
            "selection must be MULTIPLE or SINGLE",
        )),
    }
}

const COLUMNS: &str = "id,project_id,name,selection,\"position\",version";

fn group(row: &PgRow) -> Result<LabelGroup, sqlx::Error> {
    Ok(LabelGroup {
        id: row.try_get("id")?,
        project_id: row.try_get("project_id")?,
        name: row.try_get("name")?,
        selection: row.try_get("selection")?,
        position: row.try_get("position")?,
        version: row.try_get("version")?,
    })
}

/// Who may change the groups: the same people who may make a label (a Project editor or admin).
async fn require_label_manager(
    tx: &mut PgConnection,
    project_id: Uuid,
    actor: Uuid,
) -> Result<Uuid, CoreError> {
    let (workspace, _) = require_project_role(tx, project_id, actor, true).await?;
    Ok(workspace)
}

/// The groups of a Project in order, for any participant.
pub async fn list_groups(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
) -> Result<Vec<LabelGroup>, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    require_project_role(&mut tx, project_id, actor, false).await?;
    let groups = groups_of(&mut tx, project_id).await?;
    tx.commit().await?;
    Ok(groups)
}

async fn groups_of(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<Vec<LabelGroup>, CoreError> {
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.label_groups WHERE project_id=$1 ORDER BY \"position\", id"
    ))
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.iter().map(group).collect::<Result<_, _>>()?)
}

pub async fn create_group(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
    name: &str,
    selection: &str,
    idempotency_key: &str,
) -> Result<LabelGroup, CoreError> {
    let name = clean_name(name)?;
    let selection = clean_selection(selection)?;
    let mut tx = pool.begin().await?;
    let workspace = require_label_manager(&mut tx, project_id, actor).await?;
    if let Some(done) = crate::platform::replay::<LabelGroup>(
        &mut tx,
        workspace,
        actor,
        idempotency_key,
        "label_group.create",
        &json!({"projectId": project_id, "name": name, "selection": selection}),
    )
    .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    // One writer of a Project's groups at a time: the count and the order are decided together.
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR UPDATE")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    let (count, next): (i64, i32) = sqlx::query_as(
        "SELECT count(*), COALESCE(max(\"position\") + 1, 0)::int FROM penfii.label_groups WHERE project_id=$1",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;
    if count >= MAX_GROUPS_PER_PROJECT {
        return Err(CoreError::rule(
            "label_group_limit",
            format!("a Project keeps at most {MAX_GROUPS_PER_PROJECT} label groups"),
        ));
    }
    let id = Uuid::new_v4();
    let inserted = sqlx::query(&format!(
        "INSERT INTO penfii.label_groups(id,workspace_id,project_id,name,name_key,selection,\"position\",created_by)
         VALUES($1,$2,$3,$4,lower($4),$5,$6,$7) RETURNING {COLUMNS}"
    ))
    .bind(id)
    .bind(workspace)
    .bind(project_id)
    .bind(&name)
    .bind(selection)
    .bind(next)
    .bind(actor)
    .fetch_one(&mut *tx)
    .await;
    let row = match inserted {
        Ok(row) => row,
        Err(error) if is_unique(&error) => return Err(name_taken()),
        Err(error) => return Err(error.into()),
    };
    let created = group(&row)?;
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "LABEL_GROUP",
        id,
        "label_group.created",
        Some(actor),
        json!({"projectId": project_id}),
    )
    .await?;
    crate::platform::finish(&mut tx, workspace, actor, idempotency_key, 201, &created).await?;
    tx.commit().await?;
    Ok(created)
}

#[derive(Debug, Clone, Default)]
pub struct GroupUpdate {
    pub name: Option<String>,
    pub selection: Option<String>,
    /// The place in the Project's order, counted from 0; the other groups keep their order around it.
    pub position: Option<i32>,
}

/// Locks the group (and, through the Project row, every writer of the Project's groups) and checks the version.
async fn locked_group(
    tx: &mut PgConnection,
    actor: Uuid,
    group_id: Uuid,
    expected_version: i64,
) -> Result<(Uuid, LabelGroup), CoreError> {
    let project_id: Uuid =
        sqlx::query_scalar("SELECT project_id FROM penfii.label_groups WHERE id=$1")
            .bind(group_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    let workspace = require_label_manager(tx, project_id, actor).await?;
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR UPDATE")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.label_groups WHERE id=$1 FOR UPDATE"
    ))
    .bind(group_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let current = group(&row)?;
    if current.version != expected_version {
        return Err(version_conflict(current.version));
    }
    Ok((workspace, current))
}

pub async fn update_group(
    pool: &PgPool,
    actor: Uuid,
    group_id: Uuid,
    expected_version: i64,
    change: GroupUpdate,
) -> Result<LabelGroup, CoreError> {
    let name = change.name.as_deref().map(clean_name).transpose()?;
    let selection = change
        .selection
        .as_deref()
        .map(clean_selection)
        .transpose()?;
    let mut tx = pool.begin().await?;
    let (workspace, current) = locked_group(&mut tx, actor, group_id, expected_version).await?;
    if selection == Some("SINGLE") && current.selection != "SINGLE" {
        let members: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM penfii.labels WHERE group_id=$1 AND retired_at IS NULL",
        )
        .bind(group_id)
        .fetch_all(&mut *tx)
        .await?;
        settle_or_refuse(&mut tx, actor, current.project_id, &current.name, &members).await?;
    }
    if let Some(position) = change.position {
        let mut ids: Vec<Uuid> = groups_of(&mut tx, current.project_id)
            .await?
            .into_iter()
            .map(|g| g.id)
            .filter(|id| *id != group_id)
            .collect();
        let at = usize::try_from(position.max(0)).unwrap_or(0).min(ids.len());
        ids.insert(at, group_id);
        for (index, id) in ids.iter().enumerate() {
            sqlx::query(
                "UPDATE penfii.label_groups SET \"position\"=$2 WHERE id=$1 AND \"position\" <> $2",
            )
            .bind(id)
            .bind(i32::try_from(index).unwrap_or(i32::MAX))
            .execute(&mut *tx)
            .await?;
        }
    }
    let updated = sqlx::query(&format!(
        "UPDATE penfii.label_groups SET name=COALESCE($2,name), name_key=lower(COALESCE($2,name)),
             selection=COALESCE($3,selection), version=version+1, updated_at=now()
         WHERE id=$1 RETURNING {COLUMNS}"
    ))
    .bind(group_id)
    .bind(name.as_deref())
    .bind(selection)
    .fetch_one(&mut *tx)
    .await;
    let row = match updated {
        Ok(row) => row,
        Err(error) if is_unique(&error) => return Err(name_taken()),
        Err(error) => return Err(error.into()),
    };
    let result = group(&row)?;
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "LABEL_GROUP",
        group_id,
        "label_group.updated",
        Some(actor),
        json!({"projectId": current.project_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(result)
}

/// Deletes the group only: its labels are in no group afterwards, and neither the labels nor the Tickets that carry
/// them change.
pub async fn delete_group(
    pool: &PgPool,
    actor: Uuid,
    group_id: Uuid,
    expected_version: i64,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, current) = locked_group(&mut tx, actor, group_id, expected_version).await?;
    sqlx::query("UPDATE penfii.labels SET group_id=NULL WHERE group_id=$1")
        .bind(group_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM penfii.label_groups WHERE id=$1")
        .bind(group_id)
        .execute(&mut *tx)
        .await?;
    // The remaining groups keep their order, closing the gap.
    let rest = groups_of(&mut tx, current.project_id).await?;
    for (index, g) in rest.iter().enumerate() {
        let index = i32::try_from(index).unwrap_or(i32::MAX);
        if g.position != index {
            sqlx::query("UPDATE penfii.label_groups SET \"position\"=$2 WHERE id=$1")
                .bind(g.id)
                .bind(index)
                .execute(&mut *tx)
                .await?;
        }
    }
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "LABEL_GROUP",
        group_id,
        "label_group.deleted",
        Some(actor),
        json!({"projectId": current.project_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Puts a label into a group, or into none (`None`). Into a single-choice group the label may only go when no live
/// Ticket would then carry two labels of it; otherwise the move is refused with those Tickets.
pub async fn move_label(
    pool: &PgPool,
    actor: Uuid,
    label_id: Uuid,
    group_id: Option<Uuid>,
) -> Result<penfii_contracts::TicketLabel, CoreError> {
    let mut tx = pool.begin().await?;
    let project_id: Uuid = sqlx::query_scalar(
        "SELECT project_id FROM penfii.labels WHERE id=$1 AND retired_at IS NULL",
    )
    .bind(label_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let workspace = require_label_manager(&mut tx, project_id, actor).await?;
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR UPDATE")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    if let Some(group_id) = group_id {
        let target = sqlx::query(&format!(
            "SELECT {COLUMNS} FROM penfii.label_groups WHERE id=$1 AND project_id=$2 FOR UPDATE"
        ))
        .bind(group_id)
        .bind(project_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(CoreError::NotFound)?;
        let target = group(&target)?;
        let current: Option<Uuid> =
            sqlx::query_scalar("SELECT group_id FROM penfii.labels WHERE id=$1")
                .bind(label_id)
                .fetch_one(&mut *tx)
                .await?;
        if target.selection == "SINGLE" && current != Some(group_id) {
            let mut members: Vec<Uuid> = sqlx::query_scalar(
                "SELECT id FROM penfii.labels WHERE group_id=$1 AND retired_at IS NULL",
            )
            .bind(group_id)
            .fetch_all(&mut *tx)
            .await?;
            members.push(label_id);
            settle_or_refuse(&mut tx, actor, project_id, &target.name, &members).await?;
        }
    }
    let row = sqlx::query(
        "UPDATE penfii.labels SET group_id=$2 WHERE id=$1 RETURNING id,name,color,group_id",
    )
    .bind(label_id)
    .bind(group_id)
    .fetch_one(&mut *tx)
    .await?;
    let label = penfii_contracts::TicketLabel {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        color: row.try_get("color")?,
        group_id: row.try_get("group_id")?,
    };
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "LABEL_GROUP",
        group_id.unwrap_or(label_id),
        "label_group.label_moved",
        Some(actor),
        json!({"projectId": project_id, "labelId": label_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(label)
}

/// A Ticket that carries two or more of the labels of a group that is (or would become) single-choice.
struct Conflict {
    ticket_id: Uuid,
    key: String,
    title: String,
    channel_id: Option<Uuid>,
    label_ids: Vec<Uuid>,
}

async fn conflicts_among(
    conn: &mut PgConnection,
    project_id: Uuid,
    members: &[Uuid],
    limit: i64,
) -> Result<Vec<Conflict>, CoreError> {
    if members.len() < 2 {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT t.id, t.public_key, t.title, t.channel_id, array_agg(l.id ORDER BY l.name, l.id) AS label_ids
         FROM penfii.tickets t
         JOIN penfii.ticket_labels tl ON tl.ticket_id = t.id AND tl.label_id = ANY($2)
         JOIN penfii.labels l ON l.id = tl.label_id AND l.retired_at IS NULL
         WHERE t.project_id = $1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
         GROUP BY t.id
         HAVING count(*) > 1
         ORDER BY t.public_key, t.id
         LIMIT $3",
    )
    .bind(project_id)
    .bind(members)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(Conflict {
                ticket_id: row.try_get("id")?,
                key: row.try_get("public_key")?,
                title: row.try_get("title")?,
                channel_id: row.try_get("channel_id")?,
                label_ids: row.try_get("label_ids")?,
            })
        })
        .collect::<Result<_, _>>()
        .map_err(Into::into)
}

/// Refuses a conversion to single-choice (or the move of a label into a single-choice group) that would leave a live
/// Ticket with two labels of the group. The refusal lists the Tickets the person may open and edit (key, title, the
/// labels of the group they carry); Tickets they may not open are not named or counted: the answer only says that
/// some remain (`blocked`).
async fn settle_or_refuse(
    tx: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
    group_name: &str,
    members: &[Uuid],
) -> Result<(), CoreError> {
    let all = conflicts_among(tx, project_id, members, CONFLICT_LIST_MAX + 1).await?;
    if all.is_empty() {
        return Ok(());
    }
    let mut channels: HashMap<Uuid, bool> = HashMap::new();
    let mut visible = Vec::new();
    let mut blocked = false;
    for conflict in all
        .iter()
        .take(usize::try_from(CONFLICT_LIST_MAX).unwrap_or(usize::MAX))
    {
        let allowed = match conflict.channel_id {
            None => true,
            Some(channel) => match channels.get(&channel) {
                Some(known) => *known,
                None => {
                    let known = channel_allowed(tx, Some(channel), actor).await?;
                    channels.insert(channel, known);
                    known
                }
            },
        };
        if allowed {
            visible.push(json!({
                "ticketId": conflict.ticket_id,
                "key": conflict.key,
                "title": conflict.title,
                "labelIds": conflict.label_ids,
            }));
        } else {
            blocked = true;
        }
    }
    if all.len() > usize::try_from(CONFLICT_LIST_MAX).unwrap_or(usize::MAX) {
        // More than the list shows: the rest is settled after this part, and the conversion is tried again.
    }
    let mut extra = Map::new();
    extra.insert("groupName".into(), Value::String(group_name.to_owned()));
    extra.insert("conflicts".into(), Value::Array(visible));
    extra.insert("blocked".into(), Value::Bool(blocked));
    Err(CoreError::conflict_extra(
        "label_group_conflict",
        "some Tickets carry more than one label of the group; settle them first",
        extra,
    ))
}

/// A single-choice group that a set of labels would break, with the labels of the set in it.
#[derive(Debug, Clone)]
pub struct Violation {
    pub group_id: Uuid,
    pub group_name: String,
    pub label_ids: Vec<Uuid>,
}

/// The single-choice groups that hold two or more of `label_ids`. Labels that are not active labels of the Project
/// are ignored (their own check says so).
pub async fn single_violations(
    conn: &mut PgConnection,
    project_id: Uuid,
    label_ids: &[Uuid],
) -> Result<Vec<Violation>, CoreError> {
    if label_ids.len() < 2 {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT g.id, g.name, array_agg(l.id ORDER BY l.name, l.id) AS label_ids
         FROM penfii.labels l JOIN penfii.label_groups g ON g.id = l.group_id AND g.selection = 'SINGLE'
         WHERE l.project_id = $1 AND l.id = ANY($2) AND l.retired_at IS NULL
         GROUP BY g.id, g.name, g.\"position\"
         HAVING count(*) > 1
         ORDER BY g.\"position\", g.id",
    )
    .bind(project_id)
    .bind(label_ids)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(Violation {
                group_id: row.try_get("id")?,
                group_name: row.try_get("name")?,
                label_ids: row.try_get("label_ids")?,
            })
        })
        .collect::<Result<_, _>>()
        .map_err(Into::into)
}

/// [`single_violations`] for labels that may belong to several Projects (a bulk edit across a Workspace): a group is
/// one Project's, so the labels are sorted by their group wherever it is.
pub async fn single_violations_any(
    conn: &mut PgConnection,
    label_ids: &[Uuid],
) -> Result<Vec<Violation>, CoreError> {
    if label_ids.len() < 2 {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT g.id, g.name, array_agg(l.id ORDER BY l.name, l.id) AS label_ids
         FROM penfii.labels l JOIN penfii.label_groups g ON g.id = l.group_id AND g.selection = 'SINGLE'
         WHERE l.id = ANY($1) AND l.retired_at IS NULL
         GROUP BY g.id, g.name, g.\"position\"
         HAVING count(*) > 1
         ORDER BY g.\"position\", g.id",
    )
    .bind(label_ids)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| -> Result<_, sqlx::Error> {
            Ok(Violation {
                group_id: row.try_get("id")?,
                group_name: row.try_get("name")?,
                label_ids: row.try_get("label_ids")?,
            })
        })
        .collect::<Result<_, _>>()
        .map_err(Into::into)
}

/// The refusal of a request that names two labels of one single-choice group: nothing is changed, and the group is
/// named.
pub fn single_error(violation: &Violation) -> CoreError {
    let mut extra = Map::new();
    extra.insert("groupId".into(), json!(violation.group_id));
    extra.insert(
        "groupName".into(),
        Value::String(violation.group_name.clone()),
    );
    extra.insert("labelIds".into(), json!(violation.label_ids));
    CoreError::rule_extra(
        "label_group_single",
        format!(
            "the label group '{}' takes one label: choose one",
            violation.group_name
        ),
        extra,
    )
}

/// The labels of a Ticket after `added` is put on top of `current` ("add", in a bulk edit or an Automation action):
/// a label of a single-choice group replaces the Ticket's label of that group. Two added labels of one such group are
/// ambiguous and refused (nothing is applied).
pub async fn apply_additions(
    conn: &mut PgConnection,
    project_id: Uuid,
    current: &[Uuid],
    added: &[Uuid],
) -> Result<Vec<Uuid>, CoreError> {
    if let Some(violation) = single_violations(conn, project_id, added)
        .await?
        .into_iter()
        .next()
    {
        return Err(single_error(&violation));
    }
    let mut result: Vec<Uuid> = current.to_vec();
    if !added.is_empty() {
        let rows = sqlx::query(
            "SELECT l.id, l.group_id FROM penfii.labels l JOIN penfii.label_groups g ON g.id = l.group_id AND g.selection = 'SINGLE'
             WHERE l.project_id = $1 AND l.id = ANY($2) AND l.retired_at IS NULL",
        )
        .bind(project_id)
        .bind([current, added].concat())
        .fetch_all(&mut *conn)
        .await?;
        let mut group_of: HashMap<Uuid, Uuid> = HashMap::new();
        for row in &rows {
            group_of.insert(row.try_get("id")?, row.try_get("group_id")?);
        }
        let replaced: HashSet<Uuid> = added
            .iter()
            .filter_map(|id| group_of.get(id).copied())
            .collect();
        result.retain(|id| match group_of.get(id) {
            Some(group) => !replaced.contains(group) || added.contains(id),
            None => true,
        });
    }
    for id in added {
        if !result.contains(id) {
            result.push(*id);
        }
    }
    Ok(result)
}
