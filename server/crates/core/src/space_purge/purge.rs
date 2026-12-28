//! The deletion: the checks under lock, the deletes in one transaction, the record of it.

use chrono::{DateTime, Utc};
use penfii_contracts::{SpacePurgeRequest, SpacePurgeResult};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::delete::{bulk_events, channel_targets, delete_channels, delete_project};
use super::{
    Who, blocker_error, channel_blocker, channel_refusal, lock_project, project_refusal,
    refusal_error,
};
use crate::erasure::{self, Reapplied};
use crate::error::CoreError;
use crate::platform::{self, ChangeNotice, ChangeOf};
use crate::space_lifecycle::{self, Action, Kind, Marks};

/// Deletes a Project or channel in the trash for good. `request` is required for a person (the typed name) and is ignored
/// for the system. The notices go to the people whose lists and open pages change; publish them after this returns.
pub async fn purge(
    pool: &PgPool,
    who: Who,
    kind: Kind,
    id: Uuid,
    request: Option<&SpacePurgeRequest>,
    idempotency_key: Option<&str>,
) -> Result<(SpacePurgeResult, Vec<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    let outcome = match kind {
        Kind::Project => purge_project(&mut tx, who, id, request, idempotency_key, false).await?,
        Kind::Channel => purge_channel(&mut tx, who, id, request, idempotency_key, false).await?,
    };
    let Some((result, notices)) = outcome else {
        return Err(CoreError::NotFound);
    };
    tx.commit().await?;
    Ok((result, notices))
}

fn name_matches(typed: &str, name: &str, channel: bool) -> bool {
    let typed = typed.trim();
    let typed = if channel {
        typed.strip_prefix('#').unwrap_or(typed)
    } else {
        typed
    };
    !typed.is_empty() && typed == name
}

fn check_request(
    who: Who,
    request: Option<&SpacePurgeRequest>,
    name: &str,
    trashed_at: DateTime<Utc>,
    channel: bool,
) -> Result<(), CoreError> {
    if matches!(who, Who::System { .. }) {
        return Ok(());
    }
    let request = request.ok_or_else(|| CoreError::validation("confirmName is required"))?;
    if !name_matches(&request.confirm_name, name, channel) {
        return Err(CoreError::conflict(
            "confirm_name_mismatch",
            "the typed name is not the name of what is being deleted",
        ));
    }
    if let Some(expected) = request.expected_trashed_at
        && expected != trashed_at
    {
        return Err(CoreError::conflict(
            "state_changed",
            "it was restored and trashed again since the confirmation was opened; read it again",
        ));
    }
    Ok(())
}

pub(super) async fn purge_project(
    tx: &mut PgConnection,
    who: Who,
    project_id: Uuid,
    request: Option<&SpacePurgeRequest>,
    idempotency_key: Option<&str>,
    skip_locked: bool,
) -> Result<Option<(SpacePurgeResult, Vec<ChangeNotice>)>, CoreError> {
    platform::permission_change_gate(tx, ChangeOf::Project(project_id)).await?;
    space_lifecycle::lock_project_writes(tx, project_id).await?;
    let Some(row) = lock_project(tx, project_id, skip_locked).await? else {
        return replay_after_purge(
            tx,
            who,
            "PROJECT",
            project_id,
            "project.purge",
            request,
            idempotency_key,
        )
        .await;
    };
    let workspace_id = row.marks.workspace_id;
    if let Who::Person(actor) = who {
        if let Some(refusal) = project_refusal(tx, actor, project_id, workspace_id).await? {
            return Err(refusal_error(&refusal));
        }
        if let Some(key) = idempotency_key {
            let body = json!({"id": project_id, "kind": "PROJECT", "confirmName": request.map(|r| r.confirm_name.as_str())});
            if let Some(first) = platform::replay::<SpacePurgeResult>(
                tx,
                workspace_id,
                actor,
                key,
                "project.purge",
                &body,
            )
            .await?
            {
                return Ok(Some((first, Vec::new())));
            }
        }
    }
    let Some(trashed_at) = row.marks.trashed_at else {
        return Err(CoreError::conflict(
            "project_not_trashed",
            "only a Project in the trash can be deleted for good",
        ));
    };
    check_request(who, request, &row.marks.name, trashed_at, false)?;
    if let Who::System { retention_days } = who {
        // The Workspace's own setting decides, read under a share lock so that a save that turns it off waits for this
        // transaction or is seen by it.
        if !cleanup_allows(tx, workspace_id, retention_days, trashed_at).await? {
            return Ok(None);
        }
    }
    let notices =
        space_lifecycle::project_notices(tx, project_id, workspace_id, Action::Trash).await?;
    let mut notices = notices;
    sqlx::query("SELECT set_config('penfii.purging_project', $1, true)")
        .bind(project_id.to_string())
        .execute(&mut *tx)
        .await?;
    let counts = delete_project(tx, workspace_id, project_id, &mut notices).await?;
    sqlx::query(
        "INSERT INTO penfii.retired_project_prefixes(workspace_id, ticket_prefix, retired_by, automatic)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(workspace_id)
    .bind(&row.ticket_prefix)
    .bind(who.actor())
    .bind(who.actor().is_none())
    .execute(&mut *tx)
    .await?;
    let result = SpacePurgeResult {
        kind: "PROJECT".into(),
        id: project_id,
        name: row.marks.name.clone(),
        ticket_prefix: Some(row.ticket_prefix.clone()),
        counts,
        purged_at: Utc::now(),
    };
    record(
        tx,
        who,
        workspace_id,
        "project.purged",
        "PROJECT",
        project_id,
        &result,
        &row.marks,
        trashed_at,
    )
    .await?;
    if let (Who::Person(actor), Some(key)) = (who, idempotency_key) {
        finish_without_name(tx, workspace_id, actor, key, &result).await?;
    }
    Ok(Some((result, notices)))
}

pub(super) async fn purge_channel(
    tx: &mut PgConnection,
    who: Who,
    channel_id: Uuid,
    request: Option<&SpacePurgeRequest>,
    idempotency_key: Option<&str>,
    skip_locked: bool,
) -> Result<Option<(SpacePurgeResult, Vec<ChangeNotice>)>, CoreError> {
    platform::permission_change_gate(tx, ChangeOf::Conversation(channel_id)).await?;
    let missing: bool = !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM penfii.channels WHERE id = $1)",
    )
    .bind(channel_id)
    .fetch_one(&mut *tx)
    .await?;
    if missing {
        return replay_after_purge(
            tx,
            who,
            "CHANNEL",
            channel_id,
            "channel.purge",
            request,
            idempotency_key,
        )
        .await;
    }
    let marks = if skip_locked {
        let locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM penfii.channels WHERE id = $1 FOR UPDATE SKIP LOCKED",
        )
        .bind(channel_id)
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Ok(None);
        }
        space_lifecycle::read_channel(tx, channel_id, false).await?
    } else {
        space_lifecycle::lock_channel(tx, channel_id).await?
    };
    let workspace_id = marks.workspace_id;
    if let Who::Person(actor) = who {
        if let Some(refusal) = channel_refusal(tx, actor, channel_id, &marks).await? {
            return Err(refusal_error(&refusal));
        }
        if let Some(key) = idempotency_key {
            let body = json!({"id": channel_id, "kind": "CHANNEL", "confirmName": request.map(|r| r.confirm_name.as_str())});
            if let Some(first) = platform::replay::<SpacePurgeResult>(
                tx,
                workspace_id,
                actor,
                key,
                "channel.purge",
                &body,
            )
            .await?
            {
                return Ok(Some((first, Vec::new())));
            }
        }
    }
    let Some(trashed_at) = marks.trashed_at else {
        return Err(CoreError::conflict(
            "channel_not_trashed",
            "only a channel in the trash can be deleted for good",
        ));
    };
    // A channel of a Project that is in the trash goes with the Project, not on its own.
    if let Some(project_id) = marks.project_id {
        let project_trashed: bool =
            sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM penfii.projects WHERE id = $1")
                .bind(project_id)
                .fetch_one(&mut *tx)
                .await?;
        if project_trashed {
            return Err(CoreError::conflict(
                "project_trashed",
                "the Project is in the trash; it is deleted as a whole",
            ));
        }
    }
    check_request(who, request, &marks.name, trashed_at, true)?;
    if let Who::System { retention_days } = who
        && !cleanup_allows(tx, workspace_id, retention_days, trashed_at).await?
    {
        return Ok(None);
    }
    if channel_blocker(
        tx,
        channel_id,
        marks.visibility.as_deref().unwrap_or("PUBLIC"),
    )
    .await?
    .is_some()
    {
        return Err(blocker_error());
    }
    let mut notices =
        space_lifecycle::channel_notices(tx, channel_id, &marks, Action::Trash).await?;
    if let Some(project_id) = marks.project_id {
        sqlx::query("SELECT set_config('penfii.purging_project', $1, true)")
            .bind(project_id.to_string())
            .execute(&mut *tx)
            .await?;
    }
    let targets = channel_targets(tx, &[channel_id]).await?;
    erasure::erase_copies(tx, workspace_id, &[], &targets).await?;
    let counts = delete_channels(tx, workspace_id, &[channel_id], &mut notices).await?;
    let result = SpacePurgeResult {
        kind: "CHANNEL".into(),
        id: channel_id,
        name: marks.name.clone(),
        ticket_prefix: None,
        counts,
        purged_at: Utc::now(),
    };
    record(
        tx,
        who,
        workspace_id,
        "channel.purged",
        "CHANNEL",
        channel_id,
        &result,
        &marks,
        trashed_at,
    )
    .await?;
    if let (Who::Person(actor), Some(key)) = (who, idempotency_key) {
        finish_without_name(tx, workspace_id, actor, key, &result).await?;
    }
    Ok(Some((result, notices)))
}

/// The answer kept for a retry of this deletion, without the name of what was deleted: the retry reads it from the
/// audit entry, which has none for a private channel.
async fn finish_without_name(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
    key: &str,
    result: &SpacePurgeResult,
) -> Result<(), CoreError> {
    let kept = SpacePurgeResult {
        name: String::new(),
        ..result.clone()
    };
    platform::finish(conn, workspace_id, actor, key, 200, &kept).await
}

/// Deletes a Project or channel again that had been deleted after the backup this database was restored from. It
/// need not be in the trash. A private channel with Tickets still bound to it is held: without the channel more
/// people would read those Tickets.
pub(crate) async fn erase_restored(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    kind: Kind,
    id: Uuid,
) -> Result<Reapplied, CoreError> {
    let table = match kind {
        Kind::Project => "SELECT workspace_id FROM penfii.projects WHERE id = $1",
        Kind::Channel => {
            "SELECT c.workspace_id FROM penfii.channels ch
             JOIN penfii.conversations c ON c.id = ch.id WHERE ch.id = $1"
        }
    };
    let owner: Option<Uuid> = sqlx::query_scalar(table)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    if owner != Some(workspace_id) {
        return Ok(Reapplied::NotFound);
    }
    let (code, target, result, marks) = match kind {
        Kind::Project => {
            platform::permission_change_gate(tx, ChangeOf::Project(id)).await?;
            space_lifecycle::lock_project_writes(tx, id).await?;
            let Some(row) = lock_project(tx, id, false).await? else {
                return Ok(Reapplied::NotFound);
            };
            erasure::allow_closed_project(tx, id).await?;
            let counts = delete_project(tx, workspace_id, id, &mut Vec::new()).await?;
            sqlx::query(
                "INSERT INTO penfii.retired_project_prefixes(workspace_id, ticket_prefix, retired_by, automatic)
                 VALUES ($1, $2, NULL, true)",
            )
            .bind(workspace_id)
            .bind(&row.ticket_prefix)
            .execute(&mut *tx)
            .await?;
            let result = SpacePurgeResult {
                kind: "PROJECT".into(),
                id,
                name: row.marks.name.clone(),
                ticket_prefix: Some(row.ticket_prefix),
                counts,
                purged_at: Utc::now(),
            };
            ("project.purged", "PROJECT", result, row.marks)
        }
        Kind::Channel => {
            platform::permission_change_gate(tx, ChangeOf::Conversation(id)).await?;
            let marks = space_lifecycle::lock_channel(tx, id).await?;
            if channel_blocker(tx, id, marks.visibility.as_deref().unwrap_or("PUBLIC"))
                .await?
                .is_some()
            {
                return Ok(Reapplied::Held);
            }
            if let Some(project_id) = marks.project_id {
                erasure::allow_closed_project(tx, project_id).await?;
            }
            let targets = channel_targets(tx, &[id]).await?;
            erasure::erase_copies(tx, workspace_id, &[], &targets).await?;
            let counts = delete_channels(tx, workspace_id, &[id], &mut Vec::new()).await?;
            let result = SpacePurgeResult {
                kind: "CHANNEL".into(),
                id,
                name: marks.name.clone(),
                ticket_prefix: None,
                counts,
                purged_at: Utc::now(),
            };
            ("channel.purged", "CHANNEL", result, marks)
        }
    };
    let trashed_at = marks.trashed_at.unwrap_or_else(Utc::now);
    record(
        tx,
        Who::Operator,
        workspace_id,
        code,
        target,
        id,
        &result,
        &marks,
        trashed_at,
    )
    .await?;
    Ok(Reapplied::Erased)
}

/// A retry of a deletion that went through: the Project or channel is gone, and the same person with the same key and
/// request gets the first answer again. Anyone else, or a request that was never made, finds nothing.
async fn replay_after_purge(
    tx: &mut PgConnection,
    who: Who,
    target: &str,
    id: Uuid,
    scope: &str,
    request: Option<&SpacePurgeRequest>,
    idempotency_key: Option<&str>,
) -> Result<Option<(SpacePurgeResult, Vec<ChangeNotice>)>, CoreError> {
    let (Who::Person(actor), Some(key)) = (who, idempotency_key) else {
        return Ok(None);
    };
    let recorded: Option<(Uuid, Option<String>)> = sqlx::query_as(
        "SELECT workspace_id, data ->> 'name' FROM penfii.audit_entries
         WHERE target_kind = $1 AND target_id = $2 AND action_code = $3 LIMIT 1",
    )
    .bind(target)
    .bind(id)
    .bind(format!("{}.purged", target.to_lowercase()))
    .fetch_optional(&mut *tx)
    .await?;
    let Some((workspace, name)) = recorded else {
        return Ok(None);
    };
    let body =
        json!({"id": id, "kind": target, "confirmName": request.map(|r| r.confirm_name.as_str())});
    Ok(
        platform::replay::<SpacePurgeResult>(tx, workspace, actor, key, scope, &body)
            .await?
            .map(|mut first| {
                first.name = name.unwrap_or_default();
                (first, Vec::new())
            }),
    )
}

/// The Workspace's setting still allows the clean-up to delete an item trashed at `trashed_at`, judged now.
async fn cleanup_allows(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    retention_days: i32,
    trashed_at: DateTime<Utc>,
) -> Result<bool, CoreError> {
    let row = sqlx::query(
        "SELECT space_cleanup_enabled, space_cleanup_days,
                $2::timestamptz < now() - make_interval(days => space_cleanup_days) AS due
         FROM penfii.workspace_trash_settings WHERE workspace_id = $1 FOR SHARE",
    )
    .bind(workspace_id)
    .bind(trashed_at)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(false) };
    let _ = retention_days;
    Ok(row.try_get::<bool, _>("space_cleanup_enabled")? && row.try_get::<bool, _>("due")?)
}

/// The audit entry and the event of a deletion. A private channel's name is never written (the audit log is read by people
/// who may not know the channel); a Project's name and prefix are, with the counts. An automatic deletion has no actor and
/// names the period it was due after.
#[allow(clippy::too_many_arguments)]
async fn record(
    conn: &mut PgConnection,
    who: Who,
    workspace_id: Uuid,
    code: &str,
    target: &str,
    id: Uuid,
    result: &SpacePurgeResult,
    marks: &Marks,
    trashed_at: DateTime<Utc>,
) -> Result<(), CoreError> {
    let named = target == "PROJECT" || marks.visibility.as_deref() != Some("PRIVATE");
    let mut data = json!({
        "counts": result.counts,
        "trashedAt": trashed_at,
        "automatic": who.actor().is_none(),
    });
    if named {
        data["name"] = json!(result.name);
    }
    if let Some(prefix) = &result.ticket_prefix {
        data["ticketPrefix"] = json!(prefix);
    }
    if let Some(project) = marks.project_id {
        data["projectId"] = json!(project);
    }
    if let Who::System { retention_days } = who {
        data["retentionDays"] = json!(retention_days);
    }
    crate::audit::audit(conn, workspace_id, who.actor(), code, target, id, data).await?;
    bulk_events(conn, workspace_id, target, code, &[id], who.actor()).await
}
