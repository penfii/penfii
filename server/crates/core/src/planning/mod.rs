//! Planning on top of Tickets: the shared Ticket order, dependencies, saved Views,
//! Sprints and Milestones.
//!
//! Tickets stay the source. Everything here is a view of Tickets or a link between them.
//! Each command runs in one transaction, checks the current permission, and takes the Project
//! row lock when it writes order or graph data.

mod dependencies;
mod derived;
mod milestones;
mod order;
mod sprint_archive;
mod sprints;
mod views;

pub use dependencies::{add_dependency, remove_dependency, set_waiver, ticket_dependencies};
pub use derived::DEPENDENCY_EDGES_SQL;
pub(crate) use derived::{attach_planning, open_blockers, visible};
use milestones::{MILESTONE_COLUMNS, milestone_from};
pub use milestones::{
    MilestoneInput, MilestoneUpdate, create_milestone, delete_milestone, milestone_delete_preview,
    set_milestones, update_milestone,
};
pub use order::Placement;
pub(crate) use order::{append_order, lock_project, lock_ticket_project, reposition};
pub use sprint_archive::{
    ArchiveCounts, SprintArchive, archive_schedule, cancel_archive, reschedule_archive, run_due,
    run_due_notices, spawn as spawn_archive_scheduler, sprint_project_id,
};
pub use sprints::{
    CloseChoice, SprintCommand, SprintInput, SprintUpdate, assign_sprint, create_sprint,
    delete_sprint, sprint_close_preview, sprint_command, sprint_delete_preview, sprint_results,
    update_sprint,
};
pub(crate) use sprints::{SPRINT_COLUMNS, snapshot_assignment_end, sprint_from};
pub use views::{
    EstimateFilter, LabelSet, ViewDefinition, ViewDisplay, ViewFilter, ViewSort, ViewTarget,
    create_view, delete_view, list_views, update_view,
};

use penfii_contracts::{PlanningDeletePreview, ProjectPlanning};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::error::CoreError;
use crate::project_role::require_project_role;

#[derive(sqlx::FromRow)]
struct DeleteLink {
    ticket_id: Uuid,
    channel_id: Option<Uuid>,
    trashed: bool,
    category: String,
}

async fn delete_preview(
    tx: &mut PgConnection,
    actor: Uuid,
    version: i64,
    links: &[DeleteLink],
) -> Result<PlanningDeletePreview, CoreError> {
    let mut preview = PlanningDeletePreview {
        version,
        linked_count: 0,
        done: 0,
        canceled: 0,
        unfinished: 0,
    };
    let mut access = std::collections::HashMap::new();
    for link in links {
        if !derived::visible(tx, &mut access, link.channel_id, actor).await? {
            continue;
        }
        preview.linked_count += 1;
        match link.category.as_str() {
            "DONE" => preview.done += 1,
            "CANCELED" => preview.canceled += 1,
            _ => preview.unfinished += 1,
        }
    }
    Ok(preview)
}

async fn check_delete_impact(
    tx: &mut PgConnection,
    actor: Uuid,
    version: i64,
    links: &[DeleteLink],
    expected: Option<i64>,
) -> Result<(), CoreError> {
    if let Some(expected) = expected
        && expected
            != delete_preview(tx, actor, version, links)
                .await?
                .linked_count
    {
        return Err(CoreError::conflict(
            "planning_impact_changed",
            "linked Tickets changed",
        ));
    }
    Ok(())
}

fn is_unique(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if db.is_unique_violation())
}

fn version_conflict(current: i64) -> CoreError {
    CoreError::stale(
        "version_conflict",
        "version conflict",
        "currentVersion",
        current,
    )
}

/// A name of 1 to 80 characters after trimming, counted in Unicode scalars (never bytes): Sprints, Milestones and
/// workflow states.
pub(crate) fn short_name(name: &str, what: &str) -> Result<String, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(CoreError::validation(format!(
            "{what} name must be 1..80 characters"
        )));
    }
    Ok(name.to_owned())
}

/// A goal or a description: Markdown, at most 500 characters (the markup counts), through the write contract of `mdbody`.
fn long_text(text: Option<String>, what: &str) -> Result<Option<String>, CoreError> {
    crate::mdbody::short_field(
        text.as_deref(),
        500,
        &format!("{what} is limited to 500 characters"),
    )
}

pub async fn project_planning(
    pool: &PgPool,
    actor_id: Uuid,
    project_id: Uuid,
) -> Result<ProjectPlanning, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (_, role) = require_project_role(&mut tx, project_id, actor_id, false).await?;
    let sprints = sqlx::query(&format!(
        "SELECT {SPRINT_COLUMNS} FROM penfii.sprints WHERE project_id=$1 AND deleted_at IS NULL ORDER BY starts_on, created_at, id"
    ))
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    let milestones = sqlx::query(&format!(
        "SELECT {MILESTONE_COLUMNS} FROM penfii.milestones WHERE project_id=$1 ORDER BY target_on NULLS LAST, created_at, id"
    ))
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ProjectPlanning {
        can_manage: crate::project_role::can_manage(&role),
        sprints: sprints.iter().map(sprint_from).collect::<Result<_, _>>()?,
        milestones: milestones
            .iter()
            .map(milestone_from)
            .collect::<Result<_, _>>()?,
    })
}

async fn require_admin(
    tx: &mut PgConnection,
    project_id: Uuid,
    actor_id: Uuid,
) -> Result<Uuid, CoreError> {
    let (workspace, role) = require_project_role(tx, project_id, actor_id, true).await?;
    if role != "ADMIN" {
        return Err(CoreError::forbidden("project admin required"));
    }
    Ok(workspace)
}
