//! Mirrors: one Ticket shown on the Board of another Project.
//!
//! A Mirror is not a Ticket. `penfii.ticket_mirrors` holds one placement per (Ticket, Project): the column of the other
//! Project's workflow the card sits in, and its place among the other Mirror cards of that column. The Ticket stays
//! single, with its own status, text, people, comments and files, read with the viewer's own permission. Counts,
//! completion, estimates, plans, search and lists read `tickets` only, so a placement is never counted twice. Moving a
//! Mirror card is not a status change: it writes no revision, no `ticket.status_changed`, nothing of the source or of
//! another Mirror.
//!
//! Who sees a card: someone who takes part in the placement Project **and** can read the source (its Project and its
//! channel). A Mirror never shares access: a person who can open the target Board but not the source gets no card and no
//! count. Rows are kept when someone loses access, when the source is archived or trashed (the card is hidden) or when
//! the target is archived; only a purge of the source deletes them.
//!
//! Order: Mirror cards of a column are ordered among themselves (their own `sort_key`) and shown after the real cards.
//! The design note allows this form of the order; the API does not depend on it.

use penfii_contracts::{MirrorCard, MirrorProject, MirrorStatus, Ticket, TicketMirror};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use super::{
    TICKET_COLUMNS, TICKET_FROM, TicketRow, attach_labels_batch, load_readable_ticket, ticket,
};
use crate::error::CoreError;
use crate::events::{self, NewEvent};
use crate::planning::{self, Placement};
use crate::platform::{self, ChangeNotice};
use crate::project_role::{can_collaborate, can_manage, channel_allowed, require_project_role};

/// Distance between neighbours when a rank is appended or a column is rebalanced.
const STEP: i64 = 1024;

#[derive(Debug, Clone)]
pub struct MirrorAdd {
    pub project_id: Uuid,
    pub status_id: Uuid,
    pub placement: Placement,
}

/// Where a Mirror card goes on its own Board.
#[derive(Debug, Clone)]
pub struct MirrorPlace {
    pub status_id: Option<Uuid>,
    pub placement: Placement,
    pub expected_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Removed {
    removed: bool,
}

fn status_of(row: &sqlx::postgres::PgRow, prefix: &str) -> Result<MirrorStatus, sqlx::Error> {
    Ok(MirrorStatus {
        id: row.try_get(format!("{prefix}id").as_str())?,
        name: row.try_get(format!("{prefix}name").as_str())?,
        category: row.try_get(format!("{prefix}category").as_str())?,
    })
}

/// Whether the person may read the source Ticket (live or archived; its Project and channel), as the Board and
/// the detail do. Hidden is `NotFound`, never "forbidden".
async fn require_readable_source(
    conn: &mut PgConnection,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Ticket, CoreError> {
    let source = load_readable_ticket(conn, ticket_id).await?;
    require_project_role(conn, source.project_id, actor_id, false).await?;
    if !channel_allowed(conn, source.channel_id, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    Ok(source)
}

async fn active_state(
    conn: &mut PgConnection,
    project_id: Uuid,
    status_id: Uuid,
) -> Result<MirrorStatus, CoreError> {
    let row = sqlx::query(
        "SELECT id,name,category FROM penfii.workflow_statuses WHERE project_id=$1 AND id=$2 AND retired_at IS NULL",
    )
    .bind(project_id)
    .bind(status_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| {
        CoreError::validation("the column is not a state of the target project's workflow")
    })?;
    Ok(status_of(&row, "")?)
}

async fn project_ref(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<MirrorProject, CoreError> {
    let row =
        sqlx::query("SELECT id,name,ticket_prefix AS prefix FROM penfii.projects WHERE id=$1")
            .bind(project_id)
            .fetch_one(&mut *conn)
            .await?;
    Ok(MirrorProject {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        prefix: row.try_get("prefix")?,
    })
}

// ---------------------------------------------------------------------------------------------
// Order among the Mirror cards of one column
// ---------------------------------------------------------------------------------------------

async fn step(conn: &mut PgConnection, key: &str, delta: i32) -> Result<String, CoreError> {
    Ok(sqlx::query_scalar("SELECT ($1::numeric+$2::int)::text")
        .bind(key)
        .bind(delta)
        .fetch_one(&mut *conn)
        .await?)
}

async fn rebalance(
    conn: &mut PgConnection,
    project_id: Uuid,
    status_id: Uuid,
) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.ticket_mirrors m SET sort_key=r.rn*$3::int, version=m.version+1, updated_at=now()
         FROM (SELECT id, row_number() OVER (ORDER BY sort_key, ticket_id) AS rn
               FROM penfii.ticket_mirrors WHERE project_id=$1 AND status_id=$2) r
         WHERE m.id=r.id",
    )
    .bind(project_id)
    .bind(status_id)
    .bind(STEP as i32)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The rank for a card placed in (project, column), or `None` when the neighbours are too close to split (the
/// caller rebalances and asks again). `ticket_id` is the card being placed: it is not its own neighbour.
async fn rank_for(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    status_id: Uuid,
    ticket_id: Uuid,
    placement: Placement,
) -> Result<Option<String>, CoreError> {
    let stale = || {
        CoreError::conflict(
            "stale_anchor",
            "the card to place next to is no longer in this column",
        )
    };
    match placement {
        Placement::Keep | Placement::Last | Placement::First => {
            let first = placement == Placement::First;
            let (direction, delta) = if first {
                ("ASC", -(STEP as i32))
            } else {
                ("DESC", STEP as i32)
            };
            // `o.sort_key`: a bare name in ORDER BY is the output column, the rank as text ("9728" after "17408").
            let edge: Option<String> = sqlx::query_scalar(&format!(
                "SELECT o.sort_key::text FROM penfii.ticket_mirrors o
                 WHERE project_id=$1 AND status_id=$2 AND ticket_id<>$3
                 ORDER BY o.sort_key {direction}, o.ticket_id {direction} LIMIT 1"
            ))
            .bind(project_id)
            .bind(status_id)
            .bind(ticket_id)
            .fetch_optional(&mut *conn)
            .await?;
            Ok(Some(match edge {
                None => STEP.to_string(),
                Some(key) => step(conn, &key, delta).await?,
            }))
        }
        Placement::After(anchor) | Placement::Before(anchor) => {
            if anchor == ticket_id {
                return Err(CoreError::validation(
                    "a card cannot be placed next to itself",
                ));
            }
            let after = matches!(placement, Placement::After(_));
            let row = sqlx::query(
                "SELECT m.sort_key::text AS key FROM penfii.ticket_mirrors m
                 WHERE m.project_id=$1 AND m.status_id=$2 AND m.ticket_id=$3",
            )
            .bind(project_id)
            .bind(status_id)
            .bind(anchor)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or_else(stale)?;
            // A card the person cannot see is no neighbour: it looks the same as a missing one.
            if !crate::visibility::tickets(conn, actor_id, &[anchor])
                .await?
                .contains(&anchor)
            {
                return Err(stale());
            }
            let key: String = row.try_get("key")?;
            let (cmp, direction, delta) = if after {
                (">", "ASC", STEP as i32)
            } else {
                ("<", "DESC", -(STEP as i32))
            };
            // `o.sort_key`: a bare name in ORDER BY is the output column, the rank as text ("9728" after "17408").
            let neighbour: Option<String> = sqlx::query_scalar(&format!(
                "SELECT o.sort_key::text FROM penfii.ticket_mirrors o
                 WHERE project_id=$1 AND status_id=$2 AND ticket_id<>$3 AND (sort_key, ticket_id) {cmp} ($4::numeric, $5::uuid)
                 ORDER BY o.sort_key {direction}, o.ticket_id {direction} LIMIT 1"
            ))
            .bind(project_id)
            .bind(status_id)
            .bind(ticket_id)
            .bind(&key)
            .bind(anchor)
            .fetch_optional(&mut *conn)
            .await?;
            match neighbour {
                None => Ok(Some(step(conn, &key, delta).await?)),
                Some(other) => Ok(sqlx::query_scalar(
                    "SELECT CASE WHEN abs($1::numeric-$2::numeric) >= 0.000001 THEN (($1::numeric+$2::numeric)/2)::text END",
                )
                .bind(&key)
                .bind(&other)
                .fetch_one(&mut *conn)
                .await?),
            }
        }
    }
}

async fn rank(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    status_id: Uuid,
    ticket_id: Uuid,
    placement: Placement,
) -> Result<String, CoreError> {
    for _ in 0..2 {
        if let Some(key) =
            rank_for(conn, actor_id, project_id, status_id, ticket_id, placement).await?
        {
            return Ok(key);
        }
        rebalance(conn, project_id, status_id).await?;
    }
    Err(CoreError::Internal(
        "mirror order rebalance did not make room".into(),
    ))
}

// ---------------------------------------------------------------------------------------------
// Events and the Project feed
// ---------------------------------------------------------------------------------------------

/// What an event needs of the source Ticket.
pub struct SourceRef {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub channel_id: Option<Uuid>,
    pub revision_no: i64,
}

impl From<&Ticket> for SourceRef {
    fn from(t: &Ticket) -> Self {
        SourceRef {
            id: t.id,
            workspace_id: t.workspace_id,
            project_id: t.project_id,
            channel_id: t.channel_id,
            revision_no: t.revision_no,
        }
    }
}

struct Moment<'a> {
    kind: &'a str,
    ticket: &'a SourceRef,
    placement_project: Uuid,
    facts: Value,
}

/// Writes the event and the placement Project's feed row, and returns the notice that makes that Project's Board
/// look again. A Mirror event is about the Board of the placement Project, never about the source's status.
async fn record(
    conn: &mut PgConnection,
    actor_id: Option<Uuid>,
    moment: Moment<'_>,
) -> Result<ChangeNotice, CoreError> {
    let Moment {
        kind,
        ticket,
        placement_project,
        facts,
    } = moment;
    let command_id = Uuid::new_v4();
    let change_seq =
        super::project_change(conn, placement_project, ticket.id, ticket.revision_no, kind).await?;
    events::emit(
        conn,
        NewEvent {
            workspace_id: ticket.workspace_id,
            target_kind: "TICKET",
            target_id: ticket.id,
            target_version: Some(ticket.revision_no),
            kind,
            actor_user_id: actor_id,
            command_id: crate::origin::command_id(command_id),
            facts,
            security_context: json!({
                "projectId": placement_project.to_string(),
                "sourceProjectId": ticket.project_id.to_string(),
                "channelId": ticket.channel_id.map(|c| c.to_string()),
            }),
        },
    )
    .await?;
    Ok(ChangeNotice::Project {
        project_id: placement_project,
        change_seq: Some(change_seq),
        write_id: None,
    })
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// Shows a Ticket on the Board of another Project, in a column of its workflow.
pub async fn add_mirror(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    input: MirrorAdd,
    idem: &str,
) -> Result<(TicketMirror, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    let source = require_readable_source(&mut tx, actor_id, ticket_id).await?;
    let (workspace, _) = require_project_role(&mut tx, input.project_id, actor_id, true).await?;
    if workspace != source.workspace_id {
        return Err(CoreError::validation(
            "the target project must be in the same workspace",
        ));
    }
    let body = json!({"ticketId": ticket_id, "projectId": input.project_id,
                      "statusId": input.status_id, "placement": input.placement.to_json()});
    if let Some(replay) = platform::replay::<TicketMirror>(
        &mut tx,
        workspace,
        actor_id,
        idem,
        "ticket.mirror.add",
        &body,
    )
    .await?
    {
        return Ok((replay, None));
    }
    if source.archived_at.is_some() {
        return Err(CoreError::conflict(
            "source_not_live",
            "an archived ticket cannot be mirrored",
        ));
    }
    if input.project_id == source.project_id {
        return Err(CoreError::conflict(
            "mirror_same_project",
            "the ticket already belongs to this project; choose another project",
        ));
    }
    crate::project_role::require_target_unarchived(&mut tx, input.project_id).await?;
    // One placement per Project: the board's lock also orders this check against a concurrent add. The State is read
    // under it, so a delete that was ahead of this request is seen.
    planning::lock_project(&mut tx, input.project_id).await?;
    let status = active_state(&mut tx, input.project_id, input.status_id).await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.ticket_mirrors WHERE ticket_id=$1 AND project_id=$2)",
    )
    .bind(ticket_id)
    .bind(input.project_id)
    .fetch_one(&mut *tx)
    .await?;
    if exists {
        return Err(CoreError::conflict(
            "mirror_exists",
            "the ticket is already mirrored in this project",
        ));
    }
    let placement = match input.placement {
        Placement::Keep => Placement::Last,
        other => other,
    };
    let key = rank(
        &mut tx,
        actor_id,
        input.project_id,
        input.status_id,
        ticket_id,
        placement,
    )
    .await?;
    let mirror_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.ticket_mirrors(id,workspace_id,ticket_id,project_id,status_id,sort_key,created_by)
         VALUES($1,$2,$3,$4,$5,$6::numeric,$7)",
    )
    .bind(mirror_id)
    .bind(workspace)
    .bind(ticket_id)
    .bind(input.project_id)
    .bind(input.status_id)
    .bind(&key)
    .bind(actor_id)
    .execute(&mut *tx)
    .await?;
    let notice = record(
        &mut tx,
        Some(actor_id),
        Moment {
            kind: "ticket.mirror_added",
            ticket: &SourceRef::from(&source),
            placement_project: input.project_id,
            facts: json!({"mirrorId": mirror_id, "mirrorProjectId": input.project_id,
                          "statusId": status.id, "statusName": status.name,
                          "sourceProjectId": source.project_id}),
        },
    )
    .await?;
    let result = TicketMirror {
        id: mirror_id,
        project: project_ref(&mut tx, input.project_id).await?,
        status,
        version: 1,
        can_place: true,
        can_remove: true,
        source_archived: false,
    };
    platform::finish(&mut tx, workspace, actor_id, idem, 201, &result).await?;
    tx.commit().await?;
    Ok((result, Some(notice)))
}

/// Puts a Mirror card in another column and/or place of its own Board. Not a status change.
pub async fn place_mirror(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    mirror_id: Uuid,
    input: MirrorPlace,
    idem: &str,
) -> Result<(TicketMirror, Option<ChangeNotice>), CoreError> {
    let MirrorPlace {
        status_id,
        placement,
        expected_version,
    } = input;
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    let row = sqlx::query(
        "SELECT project_id,status_id,version,workspace_id FROM penfii.ticket_mirrors WHERE id=$1 AND ticket_id=$2",
    )
    .bind(mirror_id)
    .bind(ticket_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let project_id: Uuid = row.try_get("project_id")?;
    let workspace: Uuid = row.try_get("workspace_id")?;
    // The card must be visible to the person (a role in the placement Project, and the source readable); then it
    // takes an editor of that Project to move it.
    require_project_role(&mut tx, project_id, actor_id, false).await?;
    let source = require_readable_source(&mut tx, actor_id, ticket_id).await?;
    require_project_role(&mut tx, project_id, actor_id, true).await?;
    let body = json!({"ticketId": ticket_id, "mirrorId": mirror_id, "statusId": status_id,
                      "placement": placement.to_json(), "expectedVersion": expected_version});
    if let Some(replay) = platform::replay::<TicketMirror>(
        &mut tx,
        workspace,
        actor_id,
        idem,
        "ticket.mirror.place",
        &body,
    )
    .await?
    {
        return Ok((replay, None));
    }
    planning::lock_project(&mut tx, project_id).await?;
    let row = sqlx::query(
        "SELECT status_id,version FROM penfii.ticket_mirrors WHERE id=$1 AND ticket_id=$2 FOR UPDATE",
    )
    .bind(mirror_id)
    .bind(ticket_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let from_status: Uuid = row.try_get("status_id")?;
    let version: i64 = row.try_get("version")?;
    if let Some(expected) = expected_version
        && expected != version
    {
        let mut extra = Map::new();
        extra.insert("currentVersion".into(), json!(version));
        return Err(CoreError::conflict_extra(
            "version_conflict",
            "the placement changed; read it again",
            extra,
        ));
    }
    let to_status = status_id.unwrap_or(from_status);
    let status = active_state(&mut tx, project_id, to_status).await?;
    let placement = if placement == Placement::Keep && to_status != from_status {
        Placement::Last
    } else {
        placement
    };
    let mut new_version = version;
    let moved = to_status != from_status || placement != Placement::Keep;
    if moved {
        let key = rank(
            &mut tx, actor_id, project_id, to_status, ticket_id, placement,
        )
        .await?;
        new_version = sqlx::query_scalar(
            "UPDATE penfii.ticket_mirrors SET status_id=$2, sort_key=$3::numeric, version=version+1, updated_at=now()
             WHERE id=$1 RETURNING version",
        )
        .bind(mirror_id)
        .bind(to_status)
        .bind(&key)
        .fetch_one(&mut *tx)
        .await?;
    }
    let notice = if moved {
        Some(
            record(
                &mut tx,
                Some(actor_id),
                Moment {
                    kind: "ticket.mirror_placed",
                    ticket: &SourceRef::from(&source),
                    placement_project: project_id,
                    facts: json!({"mirrorId": mirror_id, "mirrorProjectId": project_id,
                                  "fromStatusId": from_status, "toStatusId": to_status,
                                  "statusName": status.name, "sourceProjectId": source.project_id}),
                },
            )
            .await?,
        )
    } else {
        None
    };
    let result = TicketMirror {
        id: mirror_id,
        project: project_ref(&mut tx, project_id).await?,
        status,
        version: new_version,
        can_place: true,
        can_remove: true,
        source_archived: source.archived_at.is_some(),
    };
    platform::finish(&mut tx, workspace, actor_id, idem, 200, &result).await?;
    tx.commit().await?;
    Ok((result, notice))
}

/// Takes a placement away. The source and the other placements stay. An editor of the placement Project may do it, and
/// so may an admin of the source's Project.
pub async fn remove_mirror(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    mirror_id: Uuid,
    idem: &str,
) -> Result<Option<ChangeNotice>, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    let row = sqlx::query(
        "SELECT project_id,workspace_id FROM penfii.ticket_mirrors WHERE id=$1 AND ticket_id=$2",
    )
    .bind(mirror_id)
    .bind(ticket_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let project_id: Uuid = row.try_get("project_id")?;
    let workspace: Uuid = row.try_get("workspace_id")?;
    let source = require_readable_source(&mut tx, actor_id, ticket_id).await?;
    let (_, source_role) =
        require_project_role(&mut tx, source.project_id, actor_id, false).await?;
    let in_target = require_project_role(&mut tx, project_id, actor_id, false).await;
    let allowed = match &in_target {
        Ok((_, role)) => can_collaborate(role),
        Err(_) => false,
    } || can_manage(&source_role);
    if !allowed {
        return match in_target {
            Ok(_) => Err(CoreError::forbidden("project editor required")),
            Err(_) => Err(CoreError::NotFound),
        };
    }
    let body = json!({"ticketId": ticket_id, "mirrorId": mirror_id});
    if platform::replay::<Removed>(
        &mut tx,
        workspace,
        actor_id,
        idem,
        "ticket.mirror.remove",
        &body,
    )
    .await?
    .is_some()
    {
        return Ok(None);
    }
    planning::lock_project(&mut tx, project_id).await?;
    let removed = delete_row(
        &mut tx,
        Some(actor_id),
        &SourceRef::from(&source),
        mirror_id,
        "REMOVED",
    )
    .await?;
    platform::finish(
        &mut tx,
        workspace,
        actor_id,
        idem,
        200,
        &Removed {
            removed: removed.is_some(),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(removed)
}

/// Deletes one placement and records `ticket.mirror_removed` with the reason.
async fn delete_row(
    conn: &mut PgConnection,
    actor_id: Option<Uuid>,
    source: &SourceRef,
    mirror_id: Uuid,
    reason: &str,
) -> Result<Option<ChangeNotice>, CoreError> {
    let row =
        sqlx::query("DELETE FROM penfii.ticket_mirrors WHERE id=$1 RETURNING project_id,status_id")
            .bind(mirror_id)
            .fetch_optional(&mut *conn)
            .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let project_id: Uuid = row.try_get("project_id")?;
    let status_id: Uuid = row.try_get("status_id")?;
    let notice = record(
        conn,
        actor_id,
        Moment {
            kind: "ticket.mirror_removed",
            ticket: source,
            placement_project: project_id,
            facts: json!({"mirrorId": mirror_id, "mirrorProjectId": project_id, "statusId": status_id,
                          "reason": reason, "sourceProjectId": source.project_id}),
        },
    )
    .await?;
    Ok(Some(notice))
}

/// The placements of a Ticket the person may see: in Projects they take part in, while they can read the source.
pub async fn list_mirrors(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Vec<TicketMirror>, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let source = require_readable_source(&mut conn, actor_id, ticket_id).await?;
    let (_, source_role) =
        require_project_role(&mut conn, source.project_id, actor_id, false).await?;
    let rows = sqlx::query(
        "SELECT m.id,m.project_id,m.version,s.id AS sid,s.name AS sname,s.category AS scategory,
                p.name AS pname,p.ticket_prefix AS pprefix,p.archived_at IS NOT NULL AS project_archived
         FROM penfii.ticket_mirrors m
         JOIN penfii.workflow_statuses s ON s.id=m.status_id
         JOIN penfii.projects p ON p.id=m.project_id
         WHERE m.ticket_id=$1 ORDER BY p.name,m.id",
    )
    .bind(ticket_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::new();
    for row in rows {
        let project_id: Uuid = row.try_get("project_id")?;
        let Ok((_, role)) = require_project_role(&mut conn, project_id, actor_id, false).await
        else {
            continue;
        };
        if row.try_get::<bool, _>("project_archived")? {
            continue;
        }
        out.push(TicketMirror {
            id: row.try_get("id")?,
            project: MirrorProject {
                id: project_id,
                name: row.try_get("pname")?,
                prefix: row.try_get("pprefix")?,
            },
            status: MirrorStatus {
                id: row.try_get("sid")?,
                name: row.try_get("sname")?,
                category: row.try_get("scategory")?,
            },
            version: row.try_get("version")?,
            can_place: can_collaborate(&role),
            can_remove: can_collaborate(&role) || can_manage(&source_role),
            source_archived: source.archived_at.is_some(),
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// The Board
// ---------------------------------------------------------------------------------------------

/// The Mirror cards of a Project's Board for one viewer, by column. Hidden placements (source trashed, archived or
/// purged, source unreadable to the viewer) are not here, and not counted by whoever uses the result.
pub(crate) async fn board_cards(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    role: &str,
    with_description: bool,
    only_status: Option<Uuid>,
) -> Result<HashMap<Uuid, Vec<MirrorCard>>, CoreError> {
    let rows = sqlx::query(
        "SELECT m.id,m.ticket_id,m.status_id,m.sort_key::text AS sort_key,m.version
         FROM penfii.ticket_mirrors m JOIN penfii.tickets t ON t.id=m.ticket_id
         WHERE m.project_id=$1 AND ($2::uuid IS NULL OR m.status_id=$2)
           AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
         ORDER BY m.sort_key, m.ticket_id",
    )
    .bind(project_id)
    .bind(only_status)
    .fetch_all(&mut *conn)
    .await?;
    if rows.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get::<Uuid, _>("ticket_id"))
        .collect::<Result<_, _>>()?;
    let visible: HashSet<Uuid> = crate::visibility::tickets(conn, actor_id, &ids).await?;
    let columns = if with_description {
        TICKET_COLUMNS.to_owned()
    } else {
        TICKET_COLUMNS.replacen("t.description_md,", "''::text AS description_md,", 1)
    };
    let ticket_rows = sqlx::query_as::<_, TicketRow>(&format!(
        "SELECT {columns} FROM {TICKET_FROM} WHERE t.id=ANY($1)"
    ))
    .bind(visible.iter().copied().collect::<Vec<_>>())
    .fetch_all(&mut *conn)
    .await?;
    let mut tickets: Vec<Ticket> = ticket_rows.into_iter().map(ticket).collect();
    attach_labels_batch(conn, &mut tickets).await?;
    planning::attach_planning(conn, &mut tickets, actor_id).await?;
    super::attach_planned_ends(conn, &mut tickets).await?;
    let by_id: HashMap<Uuid, Ticket> = tickets.into_iter().map(|t| (t.id, t)).collect();
    let status_rows = sqlx::query(
        "SELECT s.id,s.name,s.category FROM penfii.workflow_statuses s
         WHERE s.id IN (SELECT status_id FROM penfii.tickets WHERE id=ANY($1))",
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut statuses: HashMap<Uuid, MirrorStatus> = HashMap::new();
    for row in &status_rows {
        let status = status_of(row, "")?;
        statuses.insert(status.id, status);
    }
    let mut projects: HashMap<Uuid, MirrorProject> = HashMap::new();
    let mut source_admin: HashMap<Uuid, bool> = HashMap::new();
    let can_place = can_collaborate(role);
    let mut out: HashMap<Uuid, Vec<MirrorCard>> = HashMap::new();
    for row in rows {
        let ticket_id: Uuid = row.try_get("ticket_id")?;
        if !visible.contains(&ticket_id) {
            continue;
        }
        let Some(source) = by_id.get(&ticket_id) else {
            continue;
        };
        let source_project = match projects.get(&source.project_id) {
            Some(known) => known.clone(),
            None => {
                let loaded = project_ref(conn, source.project_id).await?;
                projects.insert(source.project_id, loaded.clone());
                loaded
            }
        };
        let admin = match source_admin.get(&source.project_id) {
            Some(known) => *known,
            None => {
                let value = require_project_role(conn, source.project_id, actor_id, false)
                    .await
                    .map(|(_, source_role)| can_manage(&source_role))
                    .unwrap_or(false);
                source_admin.insert(source.project_id, value);
                value
            }
        };
        let status_id: Uuid = row.try_get("status_id")?;
        out.entry(status_id).or_default().push(MirrorCard {
            mirror_id: row.try_get("id")?,
            ticket: source.clone().into(),
            source_project,
            source_status: statuses
                .get(&source.status_id)
                .cloned()
                .unwrap_or(MirrorStatus {
                    id: source.status_id,
                    name: String::new(),
                    category: String::new(),
                }),
            placement_status_id: status_id,
            sort_key: row.try_get("sort_key")?,
            version: row.try_get("version")?,
            can_place,
            can_remove: can_place || admin,
        });
    }
    Ok(out)
}

/// Whether a card of `ticket_id` is shown on the Board of `project_id` to this person (a role there and the source
/// readable). One small check for a socket that is told a Ticket of another Project changed.
pub async fn shown_on_board(
    pool: &PgPool,
    project_id: Uuid,
    ticket_id: Uuid,
    actor_id: Uuid,
) -> Result<bool, CoreError> {
    // Every open Project socket asks this for every Ticket change of every other Project, and the answer is almost
    // always no: that answer is one statement, outside the snapshot the rights are read in.
    let placed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.ticket_mirrors WHERE ticket_id=$1 AND project_id=$2)",
    )
    .bind(ticket_id)
    .bind(project_id)
    .fetch_one(pool)
    .await?;
    if !placed {
        return Ok(false);
    }
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    if require_project_role(&mut conn, project_id, actor_id, false)
        .await
        .is_err()
    {
        return Ok(false);
    }
    // The Ticket may just have been trashed or archived (the card then disappears), so this is the read right alone:
    // a role in the source's Project and its channel gate.
    let row = sqlx::query("SELECT project_id,channel_id FROM penfii.tickets WHERE id=$1")
        .bind(ticket_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(false);
    };
    let source_project: Uuid = row.try_get("project_id")?;
    if require_project_role(&mut conn, source_project, actor_id, false)
        .await
        .is_err()
    {
        return Ok(false);
    }
    channel_allowed(&mut conn, row.try_get("channel_id")?, actor_id).await
}

// ---------------------------------------------------------------------------------------------
// Lifecycle hooks for the commands that own the Ticket
// ---------------------------------------------------------------------------------------------

/// A column goes away (workflow `delete_state`): its placements are not work and must not block it, so they move to
/// the Project's initial state, at the end of that column. One call in `states.rs::delete_state`, inside its
/// transaction and before the state is retired.
pub(crate) async fn relocate_placements(
    conn: &mut PgConnection,
    actor_id: Uuid,
    project_id: Uuid,
    state_id: Uuid,
) -> Result<(), CoreError> {
    let ids: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id,ticket_id FROM penfii.ticket_mirrors WHERE project_id=$1 AND status_id=$2 ORDER BY sort_key,ticket_id",
    )
    .bind(project_id)
    .bind(state_id)
    .fetch_all(&mut *conn)
    .await?;
    if ids.is_empty() {
        return Ok(());
    }
    let initial: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND is_initial AND retired_at IS NULL",
    )
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await?;
    for (mirror_id, ticket_id) in ids {
        let key = rank(
            conn,
            actor_id,
            project_id,
            initial,
            ticket_id,
            Placement::Last,
        )
        .await?;
        sqlx::query(
            "UPDATE penfii.ticket_mirrors SET status_id=$2, sort_key=$3::numeric, version=version+1, updated_at=now() WHERE id=$1",
        )
        .bind(mirror_id)
        .bind(initial)
        .bind(&key)
        .execute(&mut *conn)
        .await?;
        let source = load_readable_ticket(conn, ticket_id).await.ok();
        if let Some(source) = source {
            record(
                conn,
                Some(actor_id),
                Moment {
                    kind: "ticket.mirror_placed",
                    ticket: &SourceRef::from(&source),
                    placement_project: project_id,
                    facts: json!({"mirrorId": mirror_id, "mirrorProjectId": project_id,
                                  "fromStatusId": state_id, "toStatusId": initial,
                                  "reason": "STATE_DELETED", "sourceProjectId": source.project_id}),
                },
            )
            .await?;
        }
    }
    Ok(())
}

/// A source is permanently deleted: its placements go with it.
pub async fn delete_for_purged(
    conn: &mut PgConnection,
    actor_id: Option<Uuid>,
    source: &SourceRef,
) -> Result<Vec<ChangeNotice>, CoreError> {
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM penfii.ticket_mirrors WHERE ticket_id=$1 ORDER BY id")
            .bind(source.id)
            .fetch_all(&mut *conn)
            .await?;
    let mut notices = Vec::new();
    for id in ids {
        if let Some(notice) = delete_row(conn, actor_id, source, id, "SOURCE_PURGED").await? {
            notices.push(notice);
        }
    }
    Ok(notices)
}

/// The seam for the Move of a source into a Project that holds a placement of it: the placement is deleted (the
/// card is now a real ticket there). Called by the transfer code inside its transaction.
pub async fn remove_in_project(
    conn: &mut PgConnection,
    actor_id: Uuid,
    source: &SourceRef,
    project_id: Uuid,
    reason: &str,
) -> Result<Option<ChangeNotice>, CoreError> {
    let id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.ticket_mirrors WHERE ticket_id=$1 AND project_id=$2",
    )
    .bind(source.id)
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?;
    match id {
        Some(id) => delete_row(conn, Some(actor_id), source, id, reason).await,
        None => Ok(None),
    }
}

/// A Move put these Tickets in new Projects: a placement in the Project a Ticket now belongs to would show it twice,
/// so it is deleted (reason `SOURCE_MOVED_HERE`). Placements in other Projects, the old one included, stay.
pub(crate) async fn on_moved(
    conn: &mut PgConnection,
    actor_id: Uuid,
    moved: &[(Uuid, Uuid, Uuid)],
) -> Result<Vec<String>, CoreError> {
    let mut notes = Vec::new();
    for (ticket_id, _from, to) in moved {
        let row = sqlx::query(
            "SELECT workspace_id,project_id,channel_id,revision_no FROM penfii.tickets WHERE id=$1",
        )
        .bind(ticket_id)
        .fetch_one(&mut *conn)
        .await?;
        let source = SourceRef {
            id: *ticket_id,
            workspace_id: row.try_get("workspace_id")?,
            project_id: row.try_get("project_id")?,
            channel_id: row.try_get("channel_id")?,
            revision_no: row.try_get("revision_no")?,
        };
        if remove_in_project(conn, actor_id, &source, *to, "SOURCE_MOVED_HERE")
            .await?
            .is_some()
        {
            notes.push(format!("mirror_removed:{ticket_id}"));
        }
    }
    Ok(notes)
}
