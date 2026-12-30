//! Ticket comments.

use penfii_contracts::{TicketAttachment, TicketComment};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::changes::project_change;
use super::read_access;
use super::tickets::check_markdown;
use crate::error::CoreError;
use crate::platform::ChangeNotice;
use crate::project_role::{can_manage, channel_allowed, require_project_role};
use crate::restricted::{self, Body};

pub async fn comments(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
) -> Result<Vec<TicketComment>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let access = read_access(&mut tx, actor_id, ticket_id).await?;
    let moderator =
        can_moderate_comments(&mut tx, &access.role, access.channel_id, actor_id).await?;
    let rows=sqlx::query("SELECT c.id,c.ticket_id,c.author_id,u.display_name AS author_name,c.body_md,c.created_at,c.edited_at,c.version FROM penfii.ticket_comments c LEFT JOIN penfii.users u ON u.id=c.author_id WHERE c.ticket_id=$1 AND c.deleted_at IS NULL ORDER BY c.created_at,c.id").bind(ticket_id).fetch_all(&mut *tx).await?;
    let comment_ids: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get("id"))
        .collect::<Result<_, sqlx::Error>>()?;
    let mut attachments =
        crate::work::ticket_files::for_comments(&mut tx, ticket_id, &comment_ids).await?;
    let mut values = Vec::with_capacity(rows.len());
    for row in rows {
        let attachments = attachments
            .remove(&row.try_get::<Uuid, _>("id")?)
            .unwrap_or_default();
        values.push(
            comment_value(
                &mut tx,
                &row,
                attachments,
                actor_id,
                access.live && access.project_open,
                moderator,
            )
            .await?,
        );
    }
    tx.commit().await?;
    Ok(values)
}

/// Adds a comment (or Ticket file) change to the Project change feed and returns the notice that tells open boards and
/// Ticket panels to look again. A comment is not a Ticket revision, so the notice carries the
/// revision the Ticket already has.
pub(crate) async fn comment_change(
    conn: &mut PgConnection,
    project_id: Uuid,
    ticket_id: Uuid,
    kind: &str,
) -> Result<ChangeNotice, CoreError> {
    let revision_no: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(ticket_id)
        .fetch_one(&mut *conn)
        .await?;
    let change_seq = project_change(conn, project_id, ticket_id, revision_no, kind).await?;
    Ok(ChangeNotice::Ticket {
        project_id,
        change_seq,
        ticket_id,
        ticket_revision_no: revision_no,
        change_kind: kind.into(),
        write_id: None,
        shown_in: Default::default(),
    })
}

/// Whom a Ticket comment's mentions notify. Unlike a Doc comment, a mention of someone who is not an active member is
/// no reason to refuse the comment (API clients write such text today): they are left out.
async fn notified_mentions(
    conn: &mut PgConnection,
    workspace: Uuid,
    body: &str,
) -> Result<Vec<Uuid>, CoreError> {
    let (mut users, members) = crate::docs::mentioned_in(conn, workspace, body).await?;
    users.retain(|user| members.contains(user));
    Ok(users)
}

/// The command kind a Ticket comment is recorded under for its idempotency key.
const TICKET_COMMENT: &str = "ticket.comment";

/// Adds a comment. With an `idempotency_key`, the same request again (same Ticket, body and files) makes no second
/// comment: it answers the comment that was made, read again with the person's current rights, and no change notice
/// (the first run sent it). The same key with another request is `idempotency_conflict`. The receipt holds the id of
/// the comment only, never its text.
pub async fn create_comment(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    body: String,
    file_ids: &[Uuid],
    idempotency_key: Option<&str>,
) -> Result<(TicketComment, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::step_gate(&mut tx).await?;
    crate::planning::lock_ticket_project(&mut tx, ticket_id).await?;
    let ticket=sqlx::query("SELECT t.workspace_id,t.project_id,t.channel_id,(p.archived_at IS NULL AND p.trashed_at IS NULL) AS project_open FROM penfii.tickets t JOIN penfii.projects p ON p.id=t.project_id WHERE t.id=$1 AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL").bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    let workspace: Uuid = ticket.try_get("workspace_id")?;
    let project: Uuid = ticket.try_get("project_id")?;
    let channel: Option<Uuid> = ticket.try_get("channel_id")?;
    let _ = require_project_role(&mut tx, project, actor_id, false).await?;
    if !channel_allowed(&mut tx, channel, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    let request = json!({"ticketId": ticket_id, "body": body, "fileIds": file_ids});
    crate::platform::step_guard(&mut tx).await?;
    if let Some(key) = idempotency_key
        && let Some(made) = crate::platform::replay::<Value>(
            &mut tx,
            workspace,
            actor_id,
            key,
            TICKET_COMMENT,
            &request,
        )
        .await?
    {
        let made_id = made
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(|| CoreError::Internal("ticket.comment receipt without an id".into()))?;
        let row = sqlx::query("SELECT id,ticket_id,author_id,(SELECT display_name FROM penfii.users WHERE id=author_id) AS author_name,body_md,created_at,edited_at,version FROM penfii.ticket_comments WHERE id=$1 AND ticket_id=$2")
            .bind(made_id)
            .bind(ticket_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
        let open = ticket.try_get("project_open")?;
        let mut comment = comment_value(&mut tx, &row, Vec::new(), actor_id, open, false).await?;
        comment.attachments =
            crate::work::ticket_files::for_comments(&mut tx, ticket_id, &[made_id])
                .await?
                .remove(&made_id)
                .unwrap_or_default();
        tx.commit().await?;
        return Ok((comment, None));
    }
    let body = restricted::restore(&mut tx, actor_id, None, &body).await?;
    // A comment may be only files (as before).
    let body = check_markdown(&body, !file_ids.is_empty())?;
    let links = crate::mdderive::derive(&body).file_links;
    crate::files::validate_markdown_uploads(&mut tx, actor_id, workspace, &links, file_ids).await?;
    let id = Uuid::new_v4();
    let mentioned = notified_mentions(&mut tx, workspace, &body).await?;
    // Inside an automation run the comment is authored by the logical "Penfii Automation" actor.
    let (_, author_id, _) = crate::origin::recorded_actor(actor_id);
    let value=sqlx::query("INSERT INTO penfii.ticket_comments(id,ticket_id,author_id,body_md) VALUES($1,$2,$3,$4) RETURNING id,ticket_id,author_id,(SELECT display_name FROM penfii.users WHERE id=$3) AS author_name,body_md,created_at,edited_at,version").bind(id).bind(ticket_id).bind(author_id).bind(body).fetch_one(&mut *tx).await?;
    crate::docs::backrefs::refresh_source(&mut tx, "TICKET", ticket_id).await?;
    crate::work::ticket_files::attach_to_comment(
        &mut tx, actor_id, workspace, ticket_id, id, file_ids,
    )
    .await?;
    let mut comment = comment_value(&mut tx, &value, Vec::new(), actor_id, true, false).await?;
    comment.attachments = crate::work::ticket_files::for_comments(&mut tx, ticket_id, &[id])
        .await?
        .remove(&id)
        .unwrap_or_default();
    // A comment is a work event for Activity, but it is not a Ticket revision.
    let (actor_kind, recorded_actor, _) = crate::origin::recorded_actor(actor_id);
    sqlx::query(
        "INSERT INTO penfii.activity_entries(id,workspace_id,origin_project_id,origin_channel_id,ticket_id,actor_kind,actor_user_id,command_id,activity_kind,data,security_context,via)
         VALUES($1,$2,$3,$4,$5,$9,$6,$7,'ticket.commented',$8,jsonb_build_object('projectId',$3::text,'channelId',$4::text),$10)",
    ).bind(Uuid::new_v4()).bind(workspace).bind(project).bind(channel).bind(ticket_id).bind(recorded_actor).bind(crate::origin::command_id(Uuid::new_v4())).bind(crate::origin::event_facts(json!({"commentId":id}))).bind(actor_kind).bind(crate::origin::via())
     .execute(&mut *tx).await?;
    crate::events::emit(&mut tx, crate::events::NewEvent {
        workspace_id: workspace, target_kind: "TICKET", target_id: ticket_id, target_version: None,
        kind: "ticket.commented", actor_user_id: Some(actor_id), command_id: Uuid::new_v4(),
        facts: json!({"commentId": id, "projectId": project, "channelId": channel, "mentionedUserIds": mentioned}),
        security_context: json!({"projectId": project.to_string(), "channelId": channel.map(|c| c.to_string())}),
    }).await?;
    let notice = comment_change(&mut tx, project, ticket_id, "ticket.commented").await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace, actor_id, key, 201, &json!({"id": id})).await?;
    }
    tx.commit().await?;
    Ok((comment, Some(notice)))
}

/// Loads a live Ticket's comment for a change: the actor must be able to open the Ticket, and
/// archived or trashed Tickets take no writes (the same limit as creating a comment).
async fn writable_comment(
    tx: &mut PgConnection,
    actor_id: Uuid,
    ticket_id: Uuid,
    comment_id: Uuid,
) -> Result<(Uuid, Uuid, Uuid, Option<Uuid>, String), CoreError> {
    crate::planning::lock_ticket_project(&mut *tx, ticket_id).await?;
    let ticket=sqlx::query("SELECT workspace_id,project_id,channel_id FROM penfii.tickets WHERE id=$1 AND archived_at IS NULL AND trashed_at IS NULL AND purged_at IS NULL").bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    let workspace: Uuid = ticket.try_get("workspace_id")?;
    let project: Uuid = ticket.try_get("project_id")?;
    let channel: Option<Uuid> = ticket.try_get("channel_id")?;
    let (_, role) = require_project_role(tx, project, actor_id, false).await?;
    if !channel_allowed(tx, channel, actor_id).await? {
        return Err(CoreError::NotFound);
    }
    let author: Uuid = sqlx::query_scalar("SELECT author_id FROM penfii.ticket_comments WHERE id=$1 AND ticket_id=$2 AND deleted_at IS NULL FOR UPDATE").bind(comment_id).bind(ticket_id).fetch_optional(&mut *tx).await?.ok_or(CoreError::NotFound)?;
    Ok((workspace, project, author, channel, role))
}

/// Only the author edits a comment. Editing is not a Ticket revision; the event refreshes search.
pub async fn edit_comment(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    comment_id: Uuid,
    body: String,
) -> Result<(TicketComment, ChangeNotice), CoreError> {
    edit_comment_versioned(pool, actor_id, ticket_id, comment_id, body, None, &[]).await
}

pub async fn edit_comment_versioned(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    comment_id: Uuid,
    body: String,
    expected_version: Option<i64>,
    file_ids: &[Uuid],
) -> Result<(TicketComment, ChangeNotice), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, project, author, channel, _) =
        writable_comment(&mut tx, actor_id, ticket_id, comment_id).await?;
    if author != actor_id {
        return Err(CoreError::forbidden("only the author can edit a comment"));
    }
    let (previous_body, version): (String, i64) =
        sqlx::query_as("SELECT body_md, version FROM penfii.ticket_comments WHERE id=$1")
            .bind(comment_id)
            .fetch_one(&mut *tx)
            .await?;
    let previous_body_id =
        restricted::expected_version("ticket_comment", comment_id, expected_version, version)?;
    let body = restricted::restore(
        &mut tx,
        actor_id,
        previous_body_id.map(|id| (id, previous_body.as_str())),
        &body,
    )
    .await?;
    // The comment's own files stay usable; `file_ids` may add the editor's own finished uploads that nothing holds yet
    // (the same rule as a new comment). Naming one of the comment's own files again is allowed and changes nothing.
    let attached: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id=$1 AND comment_id=$2",
    )
    .bind(ticket_id)
    .bind(comment_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut added: Vec<Uuid> = Vec::new();
    for id in file_ids {
        if !attached.contains(id) && !added.contains(id) {
            added.push(*id);
        }
    }
    // A comment may be only files, as when it is made.
    let body = check_markdown(&body, !attached.is_empty() || !added.is_empty())?;
    let links = crate::mdderive::derive(&body).file_links;
    let new_links: Vec<(u32, Uuid)> = links
        .into_iter()
        .filter(|(_, id)| !attached.contains(id))
        .collect();
    crate::files::validate_markdown_uploads(&mut tx, actor_id, workspace, &new_links, &added)
        .await?;
    crate::work::ticket_files::attach_to_comment(
        &mut tx, actor_id, workspace, ticket_id, comment_id, &added,
    )
    .await?;
    // Only the people this edit adds are notified.
    let before: Vec<Uuid> = crate::mdderive::derive(&previous_body)
        .mentions
        .into_iter()
        .map(|m| m.user_id)
        .collect();
    let mut added_mentions = notified_mentions(&mut tx, workspace, &body).await?;
    added_mentions.retain(|user| !before.contains(user));
    sqlx::query(
        "UPDATE penfii.ticket_comments SET body_md=$2, version=version+1, edited_at=now() WHERE id=$1",
    )
    .bind(comment_id)
    .bind(&body)
    .execute(&mut *tx)
    .await?;
    crate::docs::backrefs::refresh_source(&mut tx, "TICKET", ticket_id).await?;
    crate::events::emit(&mut tx, crate::events::NewEvent {
        workspace_id: workspace, target_kind: "TICKET", target_id: ticket_id, target_version: None,
        kind: "ticket.comment_edited", actor_user_id: Some(actor_id), command_id: Uuid::new_v4(),
        facts: json!({"commentId": comment_id, "projectId": project, "channelId": channel, "addedMentionIds": added_mentions}),
        security_context: json!({"projectId": project.to_string(), "channelId": channel.map(|c| c.to_string())}),
    }).await?;
    let r=sqlx::query("SELECT c.id,c.ticket_id,c.author_id,u.display_name AS author_name,c.body_md,c.created_at,c.edited_at,c.version FROM penfii.ticket_comments c LEFT JOIN penfii.users u ON u.id=c.author_id WHERE c.id=$1").bind(comment_id).fetch_one(&mut *tx).await?;
    let attachments = crate::work::ticket_files::for_comments(&mut tx, ticket_id, &[comment_id])
        .await?
        .remove(&comment_id)
        .unwrap_or_default();
    let comment = comment_value(&mut tx, &r, attachments, actor_id, true, false).await?;
    let notice = comment_change(&mut tx, project, ticket_id, "ticket.comment_edited").await?;
    tx.commit().await?;
    Ok((comment, notice))
}

/// A comment row with the requester's rights. `live` is false while the Ticket is archived or
/// trashed, or its Project is, which takes every write.
async fn comment_value(
    conn: &mut PgConnection,
    r: &sqlx::postgres::PgRow,
    attachments: Vec<TicketAttachment>,
    actor_id: Uuid,
    live: bool,
    moderator: bool,
) -> Result<TicketComment, CoreError> {
    let id = r.try_get("id")?;
    let version = r.try_get("version")?;
    let body_md = restricted::viewer_text(
        conn,
        actor_id,
        Body::new("ticket_comment", id, version),
        &r.try_get::<String, _>("body_md")?,
    )
    .await?;
    let author: Uuid = r.try_get("author_id")?;
    Ok(TicketComment {
        id,
        ticket_id: r.try_get("ticket_id")?,
        author_id: author,
        author_name: r.try_get("author_name")?,
        body_md,
        version,
        created_at: r.try_get("created_at")?,
        edited_at: r.try_get("edited_at")?,
        attachments,
        can_edit: live && author == actor_id,
        can_delete: live && (author == actor_id || moderator),
    })
}

/// Who may remove other people's comments: a Project admin or a MANAGER of the Ticket's channel.
async fn can_moderate_comments(
    conn: &mut PgConnection,
    role: &str,
    channel: Option<Uuid>,
    actor_id: Uuid,
) -> Result<bool, CoreError> {
    if can_manage(role) {
        return Ok(true);
    }
    let Some(channel) = channel else {
        return Ok(false);
    };
    // The role with effect: a Manager row of someone who no longer takes part in the Project does not count.
    Ok(sqlx::query_scalar(&format!(
        "SELECT COALESCE((SELECT {role} = 'MANAGER'
                          FROM penfii.channels ch
                          LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
                          WHERE ch.id = $1), false)",
        role = crate::access::CHANNEL_ROLE
    ))
    .bind(channel)
    .bind(actor_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// The author deletes their own comment; a Project admin or a MANAGER of the Ticket's channel may
/// remove anyone's. The attachments go with it.
pub async fn delete_comment(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    comment_id: Uuid,
) -> Result<ChangeNotice, CoreError> {
    let (notice, _) = delete_comment_reporting(pool, actor_id, ticket_id, comment_id).await?;
    Ok(notice)
}

/// [`delete_comment`], also telling how many attachments went with the comment.
pub async fn delete_comment_reporting(
    pool: &PgPool,
    actor_id: Uuid,
    ticket_id: Uuid,
    comment_id: Uuid,
) -> Result<(ChangeNotice, usize), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, project, author, channel, role) =
        writable_comment(&mut tx, actor_id, ticket_id, comment_id).await?;
    if author != actor_id && !can_moderate_comments(&mut tx, &role, channel, actor_id).await? {
        return Err(CoreError::forbidden(
            "only the author, a project admin or a channel manager can delete a comment",
        ));
    }
    sqlx::query("UPDATE penfii.ticket_comments SET body_md='', deleted_at=now() WHERE id=$1")
        .bind(comment_id)
        .execute(&mut *tx)
        .await?;
    crate::docs::backrefs::refresh_source(&mut tx, "TICKET", ticket_id).await?;
    let files =
        crate::work::ticket_files::retire_comment(&mut tx, comment_id, workspace, Some(actor_id))
            .await?;
    crate::events::emit(&mut tx, crate::events::NewEvent {
        workspace_id: workspace, target_kind: "TICKET", target_id: ticket_id, target_version: None,
        kind: "ticket.comment_deleted", actor_user_id: Some(actor_id), command_id: Uuid::new_v4(),
        facts: json!({"commentId": comment_id, "projectId": project, "channelId": channel}),
        security_context: json!({"projectId": project.to_string(), "channelId": channel.map(|c| c.to_string())}),
    }).await?;
    let notice = comment_change(&mut tx, project, ticket_id, "ticket.comment_deleted").await?;
    tx.commit().await?;
    Ok((notice, files))
}

/// The comment a transition asked for, written in the transition's own transaction: the row, its
/// activity entry and its event, like [`create_comment`] without attachments. `markdown` is Markdown
/// (the web app writes it in the shared editor; MCP and Automation convert a plain text first) and goes
/// through the rules of any comment: restricted references restored, size and NUL checked, file links
/// checked, back-references refreshed. Inside an automation run it is authored by "Penfii Automation".
pub(super) async fn insert_transition_comment(
    tx: &mut PgConnection,
    actor_id: Uuid,
    ticket: &penfii_contracts::Ticket,
    markdown: &str,
) -> Result<Uuid, CoreError> {
    let body = restricted::restore(&mut *tx, actor_id, None, markdown).await?;
    let body = check_markdown(&body, false)?;
    let links = crate::mdderive::derive(&body).file_links;
    crate::files::validate_markdown_uploads(&mut *tx, actor_id, ticket.workspace_id, &links, &[])
        .await?;
    let mentioned = notified_mentions(&mut *tx, ticket.workspace_id, &body).await?;
    let (actor_kind, author_id, _) = crate::origin::recorded_actor(actor_id);
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.ticket_comments(id,ticket_id,author_id,body_md) VALUES($1,$2,$3,$4)",
    )
    .bind(id)
    .bind(ticket.id)
    .bind(author_id)
    .bind(body)
    .execute(&mut *tx)
    .await?;
    crate::docs::backrefs::refresh_source(&mut *tx, "TICKET", ticket.id).await?;
    sqlx::query(
        "INSERT INTO penfii.activity_entries(id,workspace_id,origin_project_id,origin_channel_id,ticket_id,actor_kind,actor_user_id,command_id,activity_kind,data,security_context,via)
         VALUES($1,$2,$3,$4,$5,$9,$6,$7,'ticket.commented',$8,jsonb_build_object('projectId',$3::text,'channelId',$4::text),$10)",
    ).bind(Uuid::new_v4()).bind(ticket.workspace_id).bind(ticket.project_id).bind(ticket.channel_id).bind(ticket.id).bind(author_id).bind(crate::origin::command_id(Uuid::new_v4())).bind(crate::origin::event_facts(json!({"commentId":id}))).bind(actor_kind).bind(crate::origin::via())
     .execute(&mut *tx).await?;
    crate::events::emit(&mut *tx, crate::events::NewEvent {
        workspace_id: ticket.workspace_id, target_kind: "TICKET", target_id: ticket.id, target_version: None,
        kind: "ticket.commented", actor_user_id: Some(actor_id), command_id: Uuid::new_v4(),
        facts: json!({"commentId": id, "projectId": ticket.project_id, "channelId": ticket.channel_id, "mentionedUserIds": mentioned}),
        security_context: json!({"projectId": ticket.project_id.to_string(), "channelId": ticket.channel_id.map(|c| c.to_string())}),
    }).await?;
    Ok(id)
}
