//! Permanent deletion of Projects and channels that are in the trash (PFI-170) and the automatic clean-up of the trash
//! (PFI-195).
//!
//! **Who.** A person may delete a Project for good only when they administer the Project *and* are an owner or admin of the
//! Workspace; a channel only when they manage the channel and are an owner or admin of the Workspace. Each role alone is
//! refused: a Workspace admin who does not administer a Project never learns that it is in the trash (the trash is for the
//! people who may restore it), and a Project admin who is not a Workspace admin sees the item, with the reason it is not
//! theirs to delete. The recent sign-in is asked by the HTTP layer (`RecentActor`) and MCP has no tool for it
//! (`mcp::web_only`); the automatic clean-up is a system job that runs because the Workspace's owners and admins turned it
//! on (`workspace_trash_settings`), and it asks nobody.
//!
//! **What goes.** Everything that belongs to the Project and to nothing else: its channels and their messages, its Tickets
//! with their comments, history and attachments, its Sprints, Milestones, labels, workflow, rules, saved views, pins and
//! the placements of other Projects' Tickets on its boards, the Docs shared with that Project alone, and every personal
//! reference to any of it (favorites, later, subscriptions, recent visits, drafts, inbox entries). **What stays:** Docs that
//! are shared beyond the Project (they lose their place under it), Tickets that were moved to another Project, the other
//! Projects' own Tickets and files (only a link to the deleted work goes), a file that something else still names, and the
//! audit log. The Project's ticket prefix is retired for good (`retired_project_prefixes`).
//!
//! **How.** One transaction: the gate of the Workspace's permissions (shared), the Project's exclusive write lock, the row
//! lock, then the checks, then the deletes, then the audit entry and the events. A restore, an archive or another purge of
//! the same item waits on the row lock and then finds what the winner left (a restored Project is no longer in the trash and
//! the purge is refused; a purged one is gone and the restore says so). Nothing is half deleted: a failure rolls everything
//! back and the item stays in the trash. The files' objects are removed after the commit by the storage consumer, from the
//! `storage.file_delete` events written in the same transaction. The write guard of the Project (migration 0009) lets the
//! deleting transaction through for the one Project it names (migration 0010).
//!
//! A table that holds a foreign key into what is deleted and is not handled below makes the final `DELETE` fail, and the
//! whole purge is rolled back: it can never leave a dangling row. A test (`space_purge::every_table_below_a_project_is_handled`)
//! fails when a migration adds such a table without a decision here.

use std::time::Duration;

use chrono::{DateTime, Utc};
use penfii_contracts::{
    SpacePurgeCounts, SpacePurgeImpact, SpacePurgeRequest, SpacePurgeResult, TrashSettings,
    TrashSettingsUpdate,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::admin;
use crate::error::CoreError;
use crate::platform::{self, ChangeNotice, ChangeOf};
use crate::project_role;
use crate::space_lifecycle::{self, Action, Kind, Marks};

/// Who deletes: a person, whose roles were checked, or the clean-up job under the Workspace's setting.
#[derive(Debug, Clone, Copy)]
pub enum Who {
    Person(Uuid),
    System { retention_days: i32 },
}

impl Who {
    fn actor(self) -> Option<Uuid> {
        match self {
            Self::Person(actor) => Some(actor),
            Self::System { .. } => None,
        }
    }
}

/// What the confirmation shows and the deletion checks: the roles, in the words the answers use.
#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    /// The person may not even know that the item is in the trash.
    Unknown,
    WorkspaceAdminRequired,
    ChannelManagerRequired,
}

fn refusal_error(refusal: &Refusal) -> CoreError {
    match refusal {
        Refusal::Unknown => CoreError::NotFound,
        Refusal::WorkspaceAdminRequired => CoreError::denied_extra(
            "workspace_admin_required",
            "only a Workspace owner or admin may delete it for good",
            Default::default(),
        ),
        Refusal::ChannelManagerRequired => CoreError::denied_extra(
            "channel_manager_required",
            "only the channel's manager may delete it for good",
            Default::default(),
        ),
    }
}

fn refusal_word(refusal: &Refusal) -> &'static str {
    match refusal {
        Refusal::Unknown => "not_found",
        Refusal::WorkspaceAdminRequired => "workspace_admin_required",
        Refusal::ChannelManagerRequired => "channel_manager_required",
    }
}

/// The Project's state as the purge reads it under the row lock.
struct ProjectRow {
    marks: Marks,
    ticket_prefix: String,
}

async fn lock_project(
    conn: &mut PgConnection,
    project_id: Uuid,
    skip_locked: bool,
) -> Result<Option<ProjectRow>, CoreError> {
    let row = sqlx::query(&format!(
        "SELECT workspace_id, name, ticket_prefix, archived_at, archived_by, trashed_at, trashed_by
         FROM penfii.projects WHERE id = $1 FOR UPDATE{}",
        if skip_locked { " SKIP LOCKED" } else { "" }
    ))
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(ProjectRow {
        ticket_prefix: row.try_get("ticket_prefix")?,
        marks: Marks {
            workspace_id: row.try_get("workspace_id")?,
            name: row.try_get("name")?,
            visibility: None,
            project_id: None,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            trashed_at: row.try_get("trashed_at")?,
            trashed_by: row.try_get("trashed_by")?,
        },
    }))
}

/// The roles a person needs for the Project, checked against the row. `Ok(())` when they may delete it.
async fn project_refusal(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
    workspace_id: Uuid,
) -> Result<Option<Refusal>, CoreError> {
    let workspace_role = access::require_member(conn, workspace_id, actor).await?;
    let (_, role) = project_role::project_role_in_trash(conn, project_id, actor).await?;
    if !role.as_deref().is_some_and(project_role::can_manage) {
        return Ok(Some(Refusal::Unknown));
    }
    if workspace_role != "OWNER" && workspace_role != "ADMIN" {
        return Ok(Some(Refusal::WorkspaceAdminRequired));
    }
    Ok(None)
}

async fn channel_refusal(
    conn: &mut PgConnection,
    actor: Uuid,
    channel_id: Uuid,
    marks: &Marks,
) -> Result<Option<Refusal>, CoreError> {
    let workspace_role = access::require_member(conn, marks.workspace_id, actor).await?;
    let authority = space_lifecycle::channel_authority(conn, actor, channel_id, marks).await?;
    if !authority.runs {
        return Ok(Some(Refusal::Unknown));
    }
    if !authority.manager {
        return Ok(Some(Refusal::ChannelManagerRequired));
    }
    if workspace_role != "OWNER" && workspace_role != "ADMIN" {
        return Ok(Some(Refusal::WorkspaceAdminRequired));
    }
    Ok(None)
}

/// Why a channel cannot be deleted now even by someone who may: a private channel's Tickets are readable only by the channel's
/// people, and without the channel they would be readable by the whole Project. The Project admin deals with those Tickets
/// first (purge, or move them).
async fn channel_blocker(
    conn: &mut PgConnection,
    channel_id: Uuid,
    visibility: &str,
) -> Result<Option<&'static str>, CoreError> {
    if visibility != "PRIVATE" {
        return Ok(None);
    }
    let bound: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.tickets WHERE channel_id = $1 AND purged_at IS NULL)",
    )
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(bound.then_some("has_bound_tickets"))
}

/// [`channel_blocker`] for the Workspace's trash list: the reason a private channel cannot be deleted yet, if there is one.
pub(crate) async fn channel_hold(
    conn: &mut PgConnection,
    channel_id: Uuid,
    visibility: &str,
) -> Result<Option<&'static str>, CoreError> {
    channel_blocker(conn, channel_id, visibility).await
}

fn blocker_error() -> CoreError {
    CoreError::conflict(
        "channel_has_bound_tickets",
        "Tickets made in this private channel are still in the Project; delete or move them first",
    )
}

// ---------------------------------------------------------------------------------------------------------------------
// The confirmation

/// What a permanent deletion would remove, for the person who is about to confirm it. Counts cover what the person may read;
/// what they may not is named by kind only.
pub async fn impact(
    pool: &PgPool,
    actor: Uuid,
    kind: Kind,
    id: Uuid,
    recently_authenticated: bool,
) -> Result<SpacePurgeImpact, CoreError> {
    let mut conn = pool.acquire().await?;
    let window = crate::identity::reauth_window_seconds();
    match kind {
        Kind::Project => {
            let row = lock_project_read(&mut conn, id).await?;
            let Some(trashed_at) = row.marks.trashed_at else {
                return Err(CoreError::NotFound);
            };
            let refusal = project_refusal(&mut conn, actor, id, row.marks.workspace_id).await?;
            if refusal == Some(Refusal::Unknown) {
                return Err(CoreError::NotFound);
            }
            let (counts, restricted) = project_counts(&mut conn, actor, id).await?;
            Ok(SpacePurgeImpact {
                kind: "PROJECT".into(),
                id,
                name: row.marks.name,
                ticket_prefix: Some(row.ticket_prefix),
                trashed_at,
                can_purge: refusal.is_none(),
                refusal: refusal.as_ref().map(|r| refusal_word(r).to_owned()),
                counts,
                restricted,
                reauth_window_seconds: window,
                recently_authenticated,
            })
        }
        Kind::Channel => {
            let marks = space_lifecycle::read_channel(&mut conn, id, false).await?;
            let Some(trashed_at) = marks.trashed_at else {
                return Err(CoreError::NotFound);
            };
            let mut refusal = channel_refusal(&mut conn, actor, id, &marks).await?;
            if refusal == Some(Refusal::Unknown) {
                return Err(CoreError::NotFound);
            }
            if refusal.is_none()
                && let Some(code) = channel_blocker(
                    &mut conn,
                    id,
                    marks.visibility.as_deref().unwrap_or("PUBLIC"),
                )
                .await?
            {
                return Ok(channel_impact(
                    id,
                    &marks,
                    trashed_at,
                    false,
                    Some(code.to_owned()),
                    window,
                    recently_authenticated,
                    channel_counts(&mut conn, id).await?,
                ));
            }
            let counts = channel_counts(&mut conn, id).await?;
            let can = refusal.is_none();
            let word = refusal.take().map(|r| refusal_word(&r).to_owned());
            Ok(channel_impact(
                id,
                &marks,
                trashed_at,
                can,
                word,
                window,
                recently_authenticated,
                counts,
            ))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn channel_impact(
    id: Uuid,
    marks: &Marks,
    trashed_at: DateTime<Utc>,
    can_purge: bool,
    refusal: Option<String>,
    window: i64,
    recent: bool,
    counts: SpacePurgeCounts,
) -> SpacePurgeImpact {
    SpacePurgeImpact {
        kind: "CHANNEL".into(),
        id,
        name: marks.name.clone(),
        ticket_prefix: None,
        trashed_at,
        can_purge,
        refusal,
        counts,
        restricted: Vec::new(),
        reauth_window_seconds: window,
        recently_authenticated: recent,
    }
}

async fn lock_project_read(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<ProjectRow, CoreError> {
    let row = sqlx::query(
        "SELECT workspace_id, name, ticket_prefix, archived_at, archived_by, trashed_at, trashed_by
         FROM penfii.projects WHERE id = $1",
    )
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(ProjectRow {
        ticket_prefix: row.try_get("ticket_prefix")?,
        marks: Marks {
            workspace_id: row.try_get("workspace_id")?,
            name: row.try_get("name")?,
            visibility: None,
            project_id: None,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            trashed_at: row.try_get("trashed_at")?,
            trashed_by: row.try_get("trashed_by")?,
        },
    })
}

async fn project_counts(
    conn: &mut PgConnection,
    actor: Uuid,
    project_id: Uuid,
) -> Result<(SpacePurgeCounts, Vec<String>), CoreError> {
    let row = sqlx::query(
        "WITH ch AS (
             SELECT c.id, (c.visibility <> 'PRIVATE'
                           OR EXISTS (SELECT 1 FROM penfii.channel_members m WHERE m.channel_id = c.id AND m.user_id = $2)) AS readable
             FROM penfii.channels c WHERE c.project_id = $1)
         SELECT (SELECT count(*) FROM ch WHERE readable) AS channels,
                (SELECT count(*) FROM ch WHERE NOT readable) AS hidden_channels,
                (SELECT count(*) FROM penfii.tickets t WHERE t.project_id = $1
                    AND (t.channel_id IS NULL OR t.channel_id IN (SELECT id FROM ch WHERE readable))) AS tickets,
                (SELECT count(*) FROM penfii.tickets t WHERE t.project_id = $1
                    AND t.channel_id IN (SELECT id FROM ch WHERE NOT readable)) AS hidden_tickets,
                (SELECT count(*) FROM penfii.doc_pages d WHERE d.scope_project_id = $1
                    AND (d.scope_team_id IS NULL OR EXISTS (SELECT 1 FROM penfii.team_members tm WHERE tm.team_id = d.scope_team_id AND tm.user_id = $2))) AS docs,
                (SELECT count(*) FROM penfii.doc_pages d WHERE d.scope_project_id = $1
                    AND d.scope_team_id IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM penfii.team_members tm WHERE tm.team_id = d.scope_team_id AND tm.user_id = $2)) AS hidden_docs,
                (SELECT count(*) FROM penfii.messages m WHERE m.conversation_id IN (SELECT id FROM ch WHERE readable)) AS messages,
                (SELECT count(*) FROM penfii.ticket_attachments a JOIN penfii.tickets t ON t.id = a.ticket_id
                    WHERE t.project_id = $1 AND (t.channel_id IS NULL OR t.channel_id IN (SELECT id FROM ch WHERE readable)))
                + (SELECT count(*) FROM penfii.message_attachments a JOIN penfii.messages m ON m.id = a.message_id
                    WHERE m.conversation_id IN (SELECT id FROM ch WHERE readable)) AS files",
    )
    .bind(project_id)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await?;
    let mut restricted = Vec::new();
    if row.try_get::<i64, _>("hidden_channels")? > 0 {
        restricted.push("CHANNEL".to_owned());
    }
    if row.try_get::<i64, _>("hidden_tickets")? > 0 {
        restricted.push("TICKET".to_owned());
    }
    if row.try_get::<i64, _>("hidden_docs")? > 0 {
        restricted.push("DOC".to_owned());
    }
    Ok((
        SpacePurgeCounts {
            channels: row.try_get("channels")?,
            tickets: row.try_get("tickets")?,
            docs: row.try_get("docs")?,
            messages: row.try_get("messages")?,
            files: row.try_get("files")?,
        },
        restricted,
    ))
}

async fn channel_counts(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<SpacePurgeCounts, CoreError> {
    let row = sqlx::query(
        "SELECT (SELECT count(*) FROM penfii.messages WHERE conversation_id = $1) AS messages,
                (SELECT count(*) FROM penfii.message_attachments a JOIN penfii.messages m ON m.id = a.message_id
                  WHERE m.conversation_id = $1) AS files",
    )
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(SpacePurgeCounts {
        channels: 1,
        tickets: 0,
        docs: 0,
        messages: row.try_get("messages")?,
        files: row.try_get("files")?,
    })
}

// ---------------------------------------------------------------------------------------------------------------------
// The deletion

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

async fn purge_project(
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
        platform::finish(tx, workspace_id, actor, key, 200, &result).await?;
    }
    Ok(Some((result, notices)))
}

async fn purge_channel(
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
        platform::finish(tx, workspace_id, actor, key, 200, &result).await?;
    }
    Ok(Some((result, notices)))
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
    let workspace: Option<Uuid> = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.audit_entries
         WHERE target_kind = $1 AND target_id = $2 AND action_code = $3 LIMIT 1",
    )
    .bind(target)
    .bind(id)
    .bind(format!("{}.purged", target.to_lowercase()))
    .fetch_optional(&mut *tx)
    .await?;
    let Some(workspace) = workspace else {
        return Ok(None);
    };
    let body =
        json!({"id": id, "kind": target, "confirmName": request.map(|r| r.confirm_name.as_str())});
    Ok(
        platform::replay::<SpacePurgeResult>(tx, workspace, actor, key, scope, &body)
            .await?
            .map(|first| (first, Vec::new())),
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
    admin::audit(conn, workspace_id, who.actor(), code, target, id, data).await?;
    bulk_events(conn, workspace_id, target, code, &[id], who.actor()).await
}

// ---------------------------------------------------------------------------------------------------------------------
// The deletes

async fn ids(conn: &mut PgConnection, sql: &str, bind: &[Uuid]) -> Result<Vec<Uuid>, CoreError> {
    Ok(sqlx::query_scalar(sql)
        .bind(bind)
        .fetch_all(&mut *conn)
        .await?)
}

async fn run(conn: &mut PgConnection, sql: &str, bind: &[Uuid]) -> Result<u64, CoreError> {
    Ok(sqlx::query(sql)
        .bind(bind)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// One domain event per target, written set-based; the search index and the live sockets read them and find the rows gone.
async fn bulk_events(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    target_kind: &str,
    kind: &str,
    targets: &[Uuid],
    actor: Option<Uuid>,
) -> Result<(), CoreError> {
    for chunk in targets.chunks(5000) {
        let event_ids: Vec<Uuid> = sqlx::query_scalar(
            "INSERT INTO penfii.domain_events
                (event_id, workspace_id, target_kind, target_id, target_version, event_kind, actor_kind, actor_user_id,
                 initiated_by_user_id, command_id, schema_version, facts, security_context)
             SELECT gen_random_uuid(), $1, $2, t, NULL, $3, CASE WHEN $4::uuid IS NULL THEN 'SYSTEM' ELSE 'USER' END, $4, $4,
                    gen_random_uuid(), 1, '{}'::jsonb, '{}'::jsonb
             FROM unnest($5::uuid[]) AS t
             RETURNING event_id",
        )
        .bind(workspace_id)
        .bind(target_kind)
        .bind(kind)
        .bind(actor)
        .bind(chunk)
        .fetch_all(&mut *conn)
        .await?;
        sqlx::query("INSERT INTO penfii.outbox(event_id) SELECT unnest($1::uuid[])")
            .bind(&event_ids)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// What the old events of a deleted thing still say (its facts) and the Inbox entries made from them go; the events stay as
/// the record that something happened.
async fn scrub_events(
    conn: &mut PgConnection,
    target_kind: &str,
    targets: &[Uuid],
) -> Result<(), CoreError> {
    for chunk in targets.chunks(5000) {
        sqlx::query(
            "DELETE FROM penfii.inbox_items
             WHERE event_id IN (SELECT event_id FROM penfii.domain_events WHERE target_kind = $1 AND target_id = ANY($2))",
        )
        .bind(target_kind)
        .bind(chunk)
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "UPDATE penfii.domain_events SET facts = '{}'::jsonb WHERE target_kind = $1 AND target_id = ANY($2)",
        )
        .bind(target_kind)
        .bind(chunk)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The files that were bound to deleted rows: those that nothing else names any more are retired (their objects go after
/// the commit); a file another page, message, comment or Ticket still names is left alone.
async fn retire_unreferenced(
    conn: &mut PgConnection,
    candidates: &[Uuid],
) -> Result<i64, CoreError> {
    if candidates.is_empty() {
        return Ok(0);
    }
    let free: Vec<Uuid> = sqlx::query_scalar(
        "SELECT f FROM unnest($1::uuid[]) AS f
         WHERE NOT EXISTS (SELECT 1 FROM penfii.message_attachments WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.ticket_attachments WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_page_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_comment_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.doc_version_files WHERE file_id = f)
           AND NOT EXISTS (SELECT 1 FROM penfii.message_version_files WHERE file_id = f)",
    )
    .bind(candidates)
    .fetch_all(&mut *conn)
    .await?;
    crate::files::retire(conn, &free).await?;
    Ok(free.len() as i64)
}

/// A person's own references to deleted things.
async fn drop_personal(
    conn: &mut PgConnection,
    favorite_kind: &str,
    subscription_kind: Option<&str>,
    recent_kind: Option<&str>,
    later_kind: Option<&str>,
    targets: &[Uuid],
) -> Result<(), CoreError> {
    if targets.is_empty() {
        return Ok(());
    }
    sqlx::query("DELETE FROM penfii.favorites WHERE kind = $1 AND target_id = ANY($2)")
        .bind(favorite_kind)
        .bind(targets)
        .execute(&mut *conn)
        .await?;
    if let Some(kind) = subscription_kind {
        sqlx::query(
            "DELETE FROM penfii.subscriptions WHERE target_kind = $1 AND target_id = ANY($2)",
        )
        .bind(kind)
        .bind(targets)
        .execute(&mut *conn)
        .await?;
    }
    if let Some(kind) = recent_kind {
        sqlx::query("DELETE FROM penfii.recent_visits WHERE kind = $1 AND target_id = ANY($2)")
            .bind(kind)
            .bind(targets)
            .execute(&mut *conn)
            .await?;
    }
    if let Some(kind) = later_kind {
        sqlx::query("DELETE FROM penfii.later_items WHERE kind = $1 AND target_id = ANY($2)")
            .bind(kind)
            .bind(targets)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// A whole Project, inside the transaction that holds its locks. Returns what was removed.
async fn delete_project(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    notices: &mut Vec<ChangeNotice>,
) -> Result<SpacePurgeCounts, CoreError> {
    let pid = [project_id];
    let channel_ids = ids(
        tx,
        "SELECT id FROM penfii.channels WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    let ticket_ids = ids(
        tx,
        "SELECT id FROM penfii.tickets WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    let doc_ids = ids(
        tx,
        "SELECT id FROM penfii.doc_pages WHERE scope_project_id = ANY($1)",
        &pid,
    )
    .await?;
    // Boards of other Projects that show a Ticket of this one look again.
    let other_boards: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT project_id FROM penfii.ticket_mirrors WHERE ticket_id = ANY($1) AND project_id <> $2",
    )
    .bind(&ticket_ids)
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    notices.extend(
        other_boards
            .into_iter()
            .map(|project_id| ChangeNotice::Project {
                project_id,
                change_seq: None,
                write_id: None,
            }),
    );

    // Channels first: their messages and files (the Tickets made in them are deleted with the Project below).
    let mut counts = delete_channels(tx, workspace_id, &channel_ids, &mut Vec::new()).await?;
    counts.docs = delete_docs(tx, workspace_id, project_id, &doc_ids).await?;
    counts.tickets =
        delete_tickets(tx, workspace_id, project_id, &ticket_ids, &mut counts.files).await?;
    delete_project_rows(tx, workspace_id, project_id).await?;
    Ok(counts)
}

/// Channels (all of one Project, or one on its own): messages and what hangs on them, memberships, webhooks, and the
/// references to them. A Ticket of another Project that was made in a channel keeps existing without its channel.
async fn delete_channels(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    channel_ids: &[Uuid],
    _notices: &mut Vec<ChangeNotice>,
) -> Result<SpacePurgeCounts, CoreError> {
    let mut counts = SpacePurgeCounts {
        channels: channel_ids.len() as i64,
        ..Default::default()
    };
    if channel_ids.is_empty() {
        return Ok(counts);
    }
    let message_ids = ids(
        tx,
        "SELECT id FROM penfii.messages WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    counts.messages = message_ids.len() as i64;
    let mut files: Vec<Uuid> = Vec::new();
    for chunk in message_ids.chunks(20_000) {
        files.extend(
            ids(
                tx,
                "DELETE FROM penfii.message_attachments WHERE message_id = ANY($1) RETURNING file_id",
                chunk,
            )
            .await?,
        );
        files.extend(
            ids(
                tx,
                "DELETE FROM penfii.message_version_files WHERE message_id = ANY($1) RETURNING file_id",
                chunk,
            )
            .await?,
        );
    }
    run(
        tx,
        "DELETE FROM penfii.conversation_changes WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    for chunk in message_ids.chunks(20_000) {
        run(
            tx,
            "DELETE FROM penfii.message_mentions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.message_reactions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.message_versions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.thread_reads WHERE thread_root_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.ticket_origins WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
    }
    run(
        tx,
        "DELETE FROM penfii.ticket_origins WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    // Messages refer to each other (thread root, reply): one statement removes them all.
    run(
        tx,
        "DELETE FROM penfii.messages WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.conversation_reads WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_members WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_mutes WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_group_grants WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_content_auditors WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.webhook_post_windows WHERE webhook_id IN (SELECT id FROM penfii.webhooks WHERE channel_id = ANY($1))",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.webhooks WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    // Work that stays: its channel is gone, and so is the mark of where it was made.
    run(
        tx,
        "UPDATE penfii.tickets SET channel_id = NULL WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(tx, "UPDATE penfii.activity_entries SET origin_channel_id = NULL WHERE origin_channel_id = ANY($1)", channel_ids).await?;
    drop_personal(tx, "CHANNEL", None, Some("CONVERSATION"), None, channel_ids).await?;
    drop_personal(
        tx,
        "MESSAGE",
        Some("THREAD"),
        None,
        Some("MESSAGE"),
        &message_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.drafts WHERE context_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.drafts WHERE context_id = ANY($1)",
        &message_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_targets WHERE target_kind = 'MESSAGE' AND target_id = ANY($1)",
        &message_ids,
    )
    .await?;
    scrub_events(tx, "MESSAGE", &message_ids).await?;
    scrub_events(tx, "CHANNEL", channel_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.channels WHERE id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.conversations WHERE id = ANY($1)",
        channel_ids,
    )
    .await?;
    counts.files = retire_unreferenced(tx, &files).await?;
    bulk_events(
        tx,
        workspace_id,
        "MESSAGE",
        "message.purged",
        &message_ids,
        None,
    )
    .await?;
    bulk_events(
        tx,
        workspace_id,
        "CHANNEL",
        "channel.purged",
        channel_ids,
        None,
    )
    .await?;
    Ok(counts)
}

/// The Docs that were shared with the Project alone, with their comments, versions and files. A Doc shared beyond the
/// Project stays and only loses its place under it; its sub-pages that stay move up to the nearest page that stays.
async fn delete_docs(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    doc_ids: &[Uuid],
) -> Result<i64, CoreError> {
    // Docs that stay: out from under the Project and from under pages that go.
    if !doc_ids.is_empty() {
        sqlx::query(
            "WITH RECURSIVE up(doc, anc) AS (
                 SELECT p.id, p.parent_id FROM penfii.doc_pages p
                 WHERE p.parent_id = ANY($1) AND NOT (p.id = ANY($1))
                 UNION ALL
                 SELECT up.doc, a.parent_id FROM up JOIN penfii.doc_pages a ON a.id = up.anc AND a.id = ANY($1)
             )
             UPDATE penfii.doc_pages d
             SET parent_id = (SELECT up.anc FROM up WHERE up.doc = d.id AND (up.anc IS NULL OR NOT (up.anc = ANY($1))) LIMIT 1)
             WHERE d.id IN (SELECT doc FROM up)",
        )
        .bind(doc_ids)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "UPDATE penfii.doc_pages SET project_id = NULL WHERE project_id = $1 AND NOT (id = ANY($2))",
    )
    .bind(project_id)
    .bind(doc_ids)
    .execute(&mut *tx)
    .await?;
    // A pin of a Doc that stays in another Project's list is that Project's own business; a pin in this Project goes below.
    if doc_ids.is_empty() {
        return Ok(0);
    }
    let mut files: Vec<Uuid> = Vec::new();
    files.extend(
        ids(
            tx,
            "SELECT file_id FROM penfii.doc_page_files WHERE page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    files.extend(
        ids(
            tx,
            "SELECT file_id FROM penfii.doc_version_files WHERE page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    files.extend(
        ids(
            tx,
            "SELECT cf.file_id FROM penfii.doc_comment_files cf
             JOIN penfii.doc_comments c ON c.id = cf.comment_id WHERE c.page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    run(tx, "DELETE FROM penfii.doc_comment_files WHERE comment_id IN (SELECT id FROM penfii.doc_comments WHERE page_id = ANY($1))", doc_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.doc_comments WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_version_files WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_versions WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    // The collaboration tables of the old live co-editing are dropped by the last step of `admin-cli migrate`
    // (`markdown_migration::drop_legacy_columns`), on a new installation as on an upgraded one; they are only there
    // until that step has run. A statement on a missing table would abort the whole deletion (500 on the NAS for every
    // Project with a Doc), so each runs only when its table is there, as `docs::trash` erases a page.
    for table in ["doc_collab_updates", "doc_collab_state"] {
        let there: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
            .bind(format!("penfii.{table}"))
            .fetch_one(&mut *tx)
            .await?;
        if there {
            run(
                tx,
                &format!("DELETE FROM penfii.{table} WHERE page_id = ANY($1)"),
                doc_ids,
            )
            .await?;
        }
    }
    run(
        tx,
        "DELETE FROM penfii.doc_page_files WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_participants WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_targets WHERE page_id = ANY($1) OR (target_kind = 'DOC' AND target_id = ANY($1))",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_backrefs WHERE target_doc_id = ANY($1) OR (source_kind = 'DOC' AND source_id = ANY($1))",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.project_pins WHERE doc_id = ANY($1)",
        doc_ids,
    )
    .await?;
    drop_personal(tx, "DOC", None, Some("DOC"), None, doc_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.drafts WHERE context_id = ANY($1)",
        doc_ids,
    )
    .await?;
    scrub_events(tx, "DOC", doc_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.doc_pages WHERE id = ANY($1)",
        doc_ids,
    )
    .await?;
    retire_unreferenced(tx, &files).await?;
    bulk_events(tx, workspace_id, "DOC", "doc.deleted", doc_ids, None).await?;
    Ok(doc_ids.len() as i64)
}

/// The Project's Tickets and everything that hangs on them. Tickets moved to another Project are not the Project's any
/// more and are not touched; a link between them and the deleted work is.
async fn delete_tickets(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    ticket_ids: &[Uuid],
    files_count: &mut i64,
) -> Result<i64, CoreError> {
    if ticket_ids.is_empty() {
        return Ok(0);
    }
    for chunk in ticket_ids.chunks(20_000) {
        let files = ids(
            tx,
            "DELETE FROM penfii.ticket_attachments WHERE ticket_id = ANY($1) RETURNING file_id",
            chunk,
        )
        .await?;
        *files_count += retire_unreferenced(tx, &files).await?;
        for sql in [
            "DELETE FROM penfii.ticket_comments WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_revisions WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_labels WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_milestones WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_schedules WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_mirrors WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_origins WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_copies WHERE ticket_id = ANY($1) OR source_ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_key_aliases WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.dependency_waiver_history WHERE predecessor_id = ANY($1) OR successor_id = ANY($1)",
            "DELETE FROM penfii.ticket_dependencies WHERE predecessor_id = ANY($1) OR successor_id = ANY($1)",
            "DELETE FROM penfii.project_pins WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.project_ticket_changes WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.project_ticket_order WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.sprint_assignments WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.sprint_baseline_tickets WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.activity_entries WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.doc_page_targets WHERE target_kind = 'TICKET' AND target_id = ANY($1)",
            "DELETE FROM penfii.doc_backrefs WHERE source_kind = 'TICKET' AND source_id = ANY($1)",
            "DELETE FROM penfii.drafts WHERE context_id = ANY($1)",
            "DELETE FROM penfii.automation_run_steps WHERE target_ticket_id = ANY($1)",
        ] {
            run(tx, sql, chunk).await?;
        }
        drop_personal(
            tx,
            "TICKET",
            Some("TICKET"),
            Some("TICKET"),
            Some("TICKET"),
            chunk,
        )
        .await?;
        scrub_events(tx, "TICKET", chunk).await?;
    }
    // Tickets that stay and had one of these as their parent (they cannot, across Projects; the database allows it).
    sqlx::query(
        "UPDATE penfii.tickets SET parent_id = NULL WHERE parent_id = ANY($1) AND project_id <> $2",
    )
    .bind(ticket_ids)
    .bind(project_id)
    .execute(&mut *tx)
    .await?;
    // Parents and children are deleted by one statement per project, so the parent link does not stand in the way.
    sqlx::query("DELETE FROM penfii.tickets WHERE project_id = $1")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    bulk_events(
        tx,
        workspace_id,
        "TICKET",
        "ticket.purged",
        ticket_ids,
        None,
    )
    .await?;
    Ok(ticket_ids.len() as i64)
}

/// The Project's own rows, in the order the foreign keys allow.
async fn delete_project_rows(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<(), CoreError> {
    let pid = [project_id];
    // Automation rules, their versions, approvals, runs and schedules refer to each other in a ring.
    run(
        tx,
        "UPDATE penfii.automation_rules SET active_version_id = NULL, approval_id = NULL WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    for sql in [
        "DELETE FROM penfii.automation_run_steps WHERE run_id IN
            (SELECT r.id FROM penfii.automation_runs r JOIN penfii.automation_rules a ON a.id = r.rule_id WHERE a.project_id = ANY($1))",
        "DELETE FROM penfii.automation_runs WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_schedules WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_approvals WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_rule_versions WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_rules WHERE project_id = ANY($1)",
        // Sprints and what was recorded for them.
        "DELETE FROM penfii.sprint_assignments WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))
            OR carried_to_sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))
            OR carried_from_sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_baseline_tickets WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_baselines WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_archive_schedules WHERE project_id = ANY($1)",
        "DELETE FROM penfii.sprints WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_milestones WHERE milestone_id IN (SELECT id FROM penfii.milestones WHERE project_id = ANY($1))",
        "DELETE FROM penfii.milestones WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_labels WHERE label_id IN (SELECT id FROM penfii.labels WHERE project_id = ANY($1))",
        "DELETE FROM penfii.labels WHERE project_id = ANY($1)",
        "DELETE FROM penfii.label_groups WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_templates WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_types WHERE project_id = ANY($1)",
        // Placements of other Projects' Tickets on this Project's boards: the placement goes, the Ticket stays where it is.
        "DELETE FROM penfii.ticket_mirrors WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_dependencies WHERE project_id = ANY($1)",
        "DELETE FROM penfii.dependency_waiver_history WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_pins WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_ticket_changes WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_ticket_order WHERE project_id = ANY($1)",
        "DELETE FROM penfii.favorites WHERE kind = 'VIEW' AND target_id IN (SELECT id FROM penfii.project_views WHERE project_id = ANY($1))",
        "DELETE FROM penfii.project_views WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_calendars WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_status_history WHERE status_id IN (SELECT id FROM penfii.workflow_statuses WHERE project_id = ANY($1))",
        "DELETE FROM penfii.workflow_transitions WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_drafts WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_statuses WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflows WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_user_grants WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_group_grants WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_teams WHERE project_id = ANY($1)",
        // The old key of a Ticket that moved out of this Project no longer leads anywhere.
        "DELETE FROM penfii.ticket_key_aliases WHERE from_project_id = ANY($1)",
        "UPDATE penfii.activity_entries SET origin_project_id = NULL WHERE origin_project_id = ANY($1)",
        "DELETE FROM penfii.drafts WHERE context_id = ANY($1)",
    ] {
        run(tx, sql, &pid).await?;
    }
    drop_personal(tx, "PROJECT", Some("PROJECT"), Some("PROJECT"), None, &pid).await?;
    scrub_events(tx, "PROJECT", &pid).await?;
    run(tx, "DELETE FROM penfii.projects WHERE id = ANY($1)", &pid).await?;
    bulk_events(tx, workspace_id, "PROJECT", "project.purged", &pid, None).await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------
// The Workspace's setting

fn settings_row(
    row: Option<sqlx::postgres::PgRow>,
    can_manage: bool,
) -> Result<TrashSettings, CoreError> {
    let ticket_retention_days = crate::ticket_lifecycle::trash_retention_days();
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
    let mut conn = pool.acquire().await?;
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
    admin::audit(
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
            admin::audit(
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
