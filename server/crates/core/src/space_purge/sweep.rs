//! The Workspace's trash setting and the clean-up that follows it.

use std::time::Duration;

use penfii_contracts::{TrashSettings, TrashSettingsUpdate};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::Who;
use super::purge::{purge_channel, purge_project};
use crate::access;
use crate::admin;
use crate::error::CoreError;
use crate::platform::ChangeNotice;
use crate::space_lifecycle::Kind;

fn settings_row(
    row: Option<sqlx::postgres::PgRow>,
    can_manage: bool,
) -> Result<TrashSettings, CoreError> {
    let ticket_retention_days = crate::work::ticket_lifecycle::trash_retention_days();
    let Some(row) = row else {
        return Ok(TrashSettings {
            space_cleanup_enabled: false,
            space_cleanup_days: 30,
            version: 0,
            updated_at: None,
            updated_by: None,
            can_manage,
            ticket_retention_days,
            last_run_at: None,
            last_run_purged: None,
            last_run_held: None,
            last_run_failed: None,
        });
    };
    Ok(TrashSettings {
        space_cleanup_enabled: row.try_get("space_cleanup_enabled")?,
        space_cleanup_days: row.try_get("space_cleanup_days")?,
        version: row.try_get("version")?,
        updated_at: Some(row.try_get("updated_at")?),
        updated_by: row.try_get("updated_by")?,
        can_manage,
        ticket_retention_days,
        last_run_at: row.try_get("last_run_at")?,
        last_run_purged: row.try_get("last_run_purged")?,
        last_run_held: row.try_get("last_run_held")?,
        last_run_failed: row.try_get("last_run_failed")?,
    })
}

const SETTINGS_COLUMNS: &str =
    "space_cleanup_enabled, space_cleanup_days, version, updated_by, updated_at,
     last_run_at, last_run_purged, last_run_held, last_run_failed";

/// The setting, for any member who may open the trash screens; only owners and admins may change it.
pub async fn trash_settings(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<TrashSettings, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let role = access::require_member(&mut conn, workspace_id, actor).await?;
    let row = sqlx::query(&format!(
        "SELECT {SETTINGS_COLUMNS} FROM penfii.workspace_trash_settings WHERE workspace_id = $1"
    ))
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    settings_row(row, role == "OWNER" || role == "ADMIN")
}

/// How many items a setting makes due at the next pass: (Projects, channels).
async fn due_now(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    days: i32,
) -> Result<(i64, i64), CoreError> {
    let row = sqlx::query(
        "SELECT (SELECT count(*) FROM penfii.projects p
                  WHERE p.workspace_id = $1 AND p.trashed_at IS NOT NULL
                    AND p.trashed_at < now() - make_interval(days => $2)) AS projects,
                (SELECT count(*) FROM penfii.channels ch JOIN penfii.conversations c ON c.id = ch.id
                  WHERE c.workspace_id = $1 AND ch.trashed_at IS NOT NULL
                    AND ch.trashed_at < now() - make_interval(days => $2)
                    AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)) AS channels",
    )
    .bind(workspace_id)
    .bind(days)
    .fetch_one(&mut *conn)
    .await?;
    Ok((row.try_get("projects")?, row.try_get("channels")?))
}

/// Saves the setting. A save that turns the clean-up on, or shortens its period, and so makes something due at the next pass
/// is refused until the person confirms it (`confirmEligible`); the refusal carries the counts.
pub async fn set_trash_settings(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    update: &TrashSettingsUpdate,
) -> Result<TrashSettings, CoreError> {
    if !(1..=3650).contains(&update.space_cleanup_days) {
        return Err(CoreError::validation(
            "spaceCleanupDays must be between 1 and 3650",
        ));
    }
    let mut tx = pool.begin().await?;
    admin::require_manager(&mut tx, workspace_id, actor).await?;
    // The row is the lock: the clean-up job takes it shared before it deletes anything.
    sqlx::query(
        "INSERT INTO penfii.workspace_trash_settings(workspace_id, version, updated_by, updated_at)
         VALUES ($1, 0, NULL, now()) ON CONFLICT (workspace_id) DO NOTHING",
    )
    .bind(workspace_id)
    .execute(&mut *tx)
    .await?;
    let current = sqlx::query(&format!(
        "SELECT {SETTINGS_COLUMNS} FROM penfii.workspace_trash_settings WHERE workspace_id = $1 FOR UPDATE"
    ))
    .bind(workspace_id)
    .fetch_one(&mut *tx)
    .await?;
    let version: i64 = current.try_get("version")?;
    if version != update.expected_version {
        return Err(CoreError::conflict(
            "version_conflict",
            "the setting was changed since it was read; read it again",
        ));
    }
    let was_enabled: bool = current.try_get("space_cleanup_enabled")?;
    let was_days: i32 = current.try_get("space_cleanup_days")?;
    let widens =
        update.space_cleanup_enabled && (!was_enabled || update.space_cleanup_days < was_days);
    if widens && !update.confirm_eligible {
        let (projects, channels) =
            due_now(&mut tx, workspace_id, update.space_cleanup_days).await?;
        if projects + channels > 0 {
            let mut extra = serde_json::Map::new();
            extra.insert("projects".into(), json!(projects));
            extra.insert("channels".into(), json!(channels));
            return Err(CoreError::conflict_extra(
                "cleanup_would_delete",
                "items in the trash are already older than this period and would be deleted at the next pass; confirm to save",
                extra,
            ));
        }
    }
    sqlx::query(
        "UPDATE penfii.workspace_trash_settings
         SET space_cleanup_enabled = $2, space_cleanup_days = $3, version = version + 1, updated_by = $4, updated_at = now()
         WHERE workspace_id = $1",
    )
    .bind(workspace_id)
    .bind(update.space_cleanup_enabled)
    .bind(update.space_cleanup_days)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor),
        "workspace.trash_settings_changed",
        "WORKSPACE",
        workspace_id,
        json!({
            "from": {"spaceCleanupEnabled": was_enabled, "spaceCleanupDays": was_days},
            "to": {"spaceCleanupEnabled": update.space_cleanup_enabled, "spaceCleanupDays": update.space_cleanup_days},
        }),
    )
    .await?;
    let row = sqlx::query(&format!(
        "SELECT {SETTINGS_COLUMNS} FROM penfii.workspace_trash_settings WHERE workspace_id = $1"
    ))
    .bind(workspace_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    settings_row(Some(row), true)
}

// ---------------------------------------------------------------------------------------------------------------------
// The automatic clean-up

/// What one pass did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpaceSweep {
    pub purged: usize,
    /// Due but kept for now: a refusal the data gives (Tickets still bound to a private channel).
    pub held: usize,
    /// Due and attempted, and the attempt failed; it is tried again on the next pass.
    pub failed: usize,
}

/// Deletes the Projects and channels whose Workspace turned the clean-up on and that have been in the trash longer than the
/// Workspace's period, at most `limit` per pass. Each item is its own transaction and is judged again under its row lock and
/// the setting's share lock, so an item restored meanwhile, an item another instance took, and a Workspace that turned the
/// setting off are all left alone. Projects go before channels (a Project takes its channels with it). The notices are
/// returned for the caller to publish.
pub async fn sweep(
    pool: &PgPool,
    limit: i64,
) -> Result<(SpaceSweep, Vec<ChangeNotice>), CoreError> {
    let mut sweep = SpaceSweep::default();
    let mut notices = Vec::new();
    let mut per_workspace: std::collections::HashMap<Uuid, SpaceSweep> = Default::default();
    let projects: Vec<(Uuid, Uuid, i32)> = sqlx::query_as(
        "SELECT p.id, p.workspace_id, s.space_cleanup_days
         FROM penfii.projects p
         JOIN penfii.workspace_trash_settings s ON s.workspace_id = p.workspace_id AND s.space_cleanup_enabled
         WHERE p.trashed_at IS NOT NULL AND p.trashed_at < now() - make_interval(days => s.space_cleanup_days)
         ORDER BY p.trashed_at, p.id LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for (id, workspace_id, days) in projects {
        let counted = per_workspace.entry(workspace_id).or_default();
        run_one(
            pool,
            Kind::Project,
            id,
            days,
            counted,
            &mut sweep,
            &mut notices,
        )
        .await;
    }
    let channels: Vec<(Uuid, Uuid, i32)> = sqlx::query_as(
        "SELECT ch.id, c.workspace_id, s.space_cleanup_days
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         JOIN penfii.workspace_trash_settings s ON s.workspace_id = c.workspace_id AND s.space_cleanup_enabled
         WHERE ch.trashed_at IS NOT NULL AND ch.trashed_at < now() - make_interval(days => s.space_cleanup_days)
           AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)
         ORDER BY ch.trashed_at, ch.id LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;
    for (id, workspace_id, days) in channels {
        let counted = per_workspace.entry(workspace_id).or_default();
        run_one(
            pool,
            Kind::Channel,
            id,
            days,
            counted,
            &mut sweep,
            &mut notices,
        )
        .await;
    }
    for (workspace_id, counted) in per_workspace {
        sqlx::query(
            "UPDATE penfii.workspace_trash_settings
             SET last_run_at = now(), last_run_purged = $2, last_run_held = $3, last_run_failed = $4
             WHERE workspace_id = $1",
        )
        .bind(workspace_id)
        .bind(counted.purged as i32)
        .bind(counted.held as i32)
        .bind(counted.failed as i32)
        .execute(pool)
        .await?;
        if counted.failed > 0 {
            let mut conn = pool.acquire().await?;
            crate::audit::audit(
                &mut conn,
                workspace_id,
                None,
                "workspace.trash_cleanup_failed",
                "WORKSPACE",
                workspace_id,
                json!({"failed": counted.failed, "purged": counted.purged, "held": counted.held, "automatic": true}),
            )
            .await?;
        }
    }
    Ok((sweep, notices))
}

async fn run_one(
    pool: &PgPool,
    kind: Kind,
    id: Uuid,
    days: i32,
    counted: &mut SpaceSweep,
    sweep: &mut SpaceSweep,
    notices: &mut Vec<ChangeNotice>,
) {
    let attempt = async {
        let mut tx = pool.begin().await?;
        let who = Who::System {
            retention_days: days,
        };
        let outcome = match kind {
            Kind::Project => purge_project(&mut tx, who, id, None, None, true).await?,
            Kind::Channel => purge_channel(&mut tx, who, id, None, None, true).await?,
        };
        tx.commit().await?;
        Ok::<_, CoreError>(outcome)
    };
    match attempt.await {
        Ok(Some((_, more))) => {
            counted.purged += 1;
            sweep.purged += 1;
            notices.extend(more);
        }
        // Gone, restored, locked by someone else, or the setting changed: nothing to do and nothing to count.
        Ok(None) => {}
        Err(CoreError::Conflict {
            code: "channel_has_bound_tickets" | "project_trashed",
            ..
        }) => {
            counted.held += 1;
            sweep.held += 1;
        }
        Err(CoreError::Conflict {
            code: "project_not_trashed" | "channel_not_trashed",
            ..
        }) => {}
        Err(error) => {
            tracing::warn!(?error, ?kind, %id, "automatic purge failed; it is tried again on the next pass");
            counted.failed += 1;
            sweep.failed += 1;
        }
    }
}

/// Runs [`sweep`] shortly after start and then every hour; every instance runs it and the locks keep an item from being
/// deleted twice.
pub fn spawn_space_sweeper(
    pool: PgPool,
    changes: Option<tokio::sync::broadcast::Sender<ChangeNotice>>,
) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("space sweeper", async move {
        crate::lifecycle::pause(Duration::from_secs(45)).await;
        while !crate::lifecycle::stopping() {
            match crate::lifecycle::guarded("space sweeper", sweep(&pool, 50)).await {
                Ok((done, notices)) => {
                    if done.purged > 0 || done.held > 0 || done.failed > 0 {
                        tracing::info!(
                            purged = done.purged,
                            held = done.held,
                            failed = done.failed,
                            "expired Projects and channels swept"
                        );
                    }
                    if let Some(changes) = &changes {
                        for notice in notices {
                            let _ = changes.send(notice);
                        }
                    }
                }
                Err(error) => tracing::warn!(?error, "space sweep failed"),
            }
            crate::lifecycle::pause(Duration::from_secs(3600)).await;
        }
    })
}
