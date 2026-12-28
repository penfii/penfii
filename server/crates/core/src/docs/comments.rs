use super::{
    active_members, backrefs, emit_doc, lock_readable, require_project_open, rights_of, time,
};
use crate::error::CoreError;
use crate::events;
use crate::restricted::{self, Body};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashSet;
use uuid::Uuid;

const MAX_COMMENT_BYTES: usize = 65_536;

async fn comment_json(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &sqlx::postgres::PgRow,
) -> Result<Value, CoreError> {
    let id: Uuid = row.try_get("id")?;
    let version: i64 = row.try_get("version")?;
    let body = restricted::viewer_text(
        conn,
        actor,
        Body::new("doc_comment", id, version),
        &row.try_get::<String, _>("body_md")?,
    )
    .await?;
    Ok(json!({
        "id": row.try_get::<Uuid, _>("id")?,
        "pageId": row.try_get::<Uuid, _>("page_id")?,
        "authorId": row.try_get::<Uuid, _>("author_id")?,
        "authorName": row.try_get::<String, _>("author_name")?,
        "bodyMd": body,
        "version": version,
        "createdAt": time(row.try_get("created_at")?),
        "editedAt": row.try_get::<Option<DateTime<Utc>>, _>("edited_at")?.map(time),
    }))
}

const COMMENT_SELECT: &str = "SELECT c.id,c.page_id,c.author_id,u.display_name AS author_name,c.body_md,c.created_at,c.edited_at,c.version
    FROM penfii.doc_comments c JOIN penfii.users u ON u.id=c.author_id";

pub async fn list_comments(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    cursor: Option<String>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let limit = crate::paging::require_limit(limit, 50, 100, "limit is 1 to 100")?;
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    // One state for the rights and the comments: one written after the person lost the page is not among them.
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    if !rights_of(&mut tx, actor, page_id).await?.read {
        return Err(CoreError::NotFound);
    }
    let after: Option<(DateTime<Utc>, Uuid)> = cursor
        .as_deref()
        .map(crate::paging::decode_cursor_hex)
        .transpose()?;
    let rows = sqlx::query(&format!(
        "{COMMENT_SELECT} WHERE c.page_id=$1 AND c.deleted_at IS NULL
           AND ($2::timestamptz IS NULL OR (c.created_at, c.id) > ($2, $3))
         ORDER BY c.created_at, c.id LIMIT $4"
    ))
    .bind(page_id)
    .bind(after.map(|a| a.0))
    .bind(after.map(|a| a.1).unwrap_or(Uuid::nil()))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let more = rows.len() as i64 > limit;
    let mut items = Vec::new();
    let mut last: Option<(DateTime<Utc>, Uuid)> = None;
    let ids: Vec<Uuid> = rows
        .iter()
        .take(limit as usize)
        .map(|row| row.try_get("id"))
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let mut attachments = comment_attachments(&mut tx, &ids).await?;
    for row in rows.iter().take(limit as usize) {
        last = Some((row.try_get("created_at")?, row.try_get("id")?));
        let mut item = comment_json(&mut tx, actor, row).await?;
        item["attachments"] = json!(
            attachments
                .remove(&row.try_get::<Uuid, _>("id")?)
                .unwrap_or_default()
        );
        items.push(item);
    }
    let next = if more {
        last.map(|(at, id)| crate::paging::encode_cursor_hex(at, id))
    } else {
        None
    };
    tx.commit().await?;
    Ok(json!({"items": items, "nextCursor": next}))
}

/// The people a comment body mentions, each once, and which of them are active members of the Workspace.
pub(crate) async fn mentioned_in(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    body: &str,
) -> Result<(Vec<Uuid>, HashSet<Uuid>), CoreError> {
    let derived = crate::mdderive::derive(body);
    let mut users: Vec<Uuid> = derived.mentions.iter().map(|m| m.user_id).collect();
    users.sort();
    users.dedup();
    let members = active_members(conn, workspace_id, &users).await?;
    Ok((users, members))
}

/// The write contract of a comment body (`mdbody`) and the people it mentions, who must be active members.
async fn comment_mentions(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    body: &str,
    allow_blank: bool,
) -> Result<(String, Vec<Uuid>), CoreError> {
    let checked = crate::mdbody::check(
        body,
        crate::mdbody::Rules {
            max_bytes: MAX_COMMENT_BYTES,
            allow_blank,
        },
    )?;
    let (users, members) = mentioned_in(conn, workspace_id, &checked.text).await?;
    if users.iter().any(|u| !members.contains(u)) {
        return Err(CoreError::validation(
            "mentioned people must be active members of the Workspace",
        ));
    }
    Ok((checked.text, users))
}

/// Comments are not a capability of their own: whoever can read the page (`read`) comments, edits their own
/// and deletes their own; a MANAGER participant also deletes others'. Editing the body is `edit`.
///
/// With an `idempotency_key`, the same request again (same page, body and files) makes no second comment: it answers
/// the comment that was made, read again with the person's current rights. The same key with another request is
/// `idempotency_conflict`. The receipt holds the id of the comment only, never its text.
pub async fn create_comment(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    body: String,
    file_ids: &[Uuid],
    idempotency_key: Option<&str>,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, _) = lock_readable(&mut tx, actor, page_id).await?;
    require_project_open(&mut tx, page_id).await?;
    let request = json!({"pageId": page_id, "body": body, "fileIds": file_ids});
    if let Some(key) = idempotency_key
        && let Some(made) = crate::platform::replay::<Value>(
            &mut tx,
            workspace,
            actor,
            key,
            "doc.comment",
            &request,
        )
        .await?
    {
        let made_id = made
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(|| CoreError::Internal("doc.comment receipt without an id".into()))?;
        let row = sqlx::query(&format!(
            "{COMMENT_SELECT} WHERE c.id=$1 AND c.page_id=$2 AND c.deleted_at IS NULL"
        ))
        .bind(made_id)
        .bind(page_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(CoreError::NotFound)?;
        let mut value = comment_json(&mut tx, actor, &row).await?;
        value["attachments"] = json!(
            comment_attachments(&mut tx, &[made_id])
                .await?
                .remove(&made_id)
                .unwrap_or_default()
        );
        tx.commit().await?;
        return Ok(value);
    }
    // A comment may be only files.
    let body = restricted::restore(&mut tx, actor, None, &body).await?;
    let (body, mentioned) =
        comment_mentions(&mut tx, workspace, &body, !file_ids.is_empty()).await?;
    let links = crate::mdderive::derive(&body).file_links;
    crate::files::validate_markdown_uploads(&mut tx, actor, workspace, &links, file_ids).await?;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.doc_comments(id,page_id,author_id,body_md) VALUES($1,$2,$3,$4)",
    )
    .bind(id)
    .bind(page_id)
    .bind(actor)
    .bind(&body)
    .execute(&mut *tx)
    .await?;
    backrefs::refresh_source(&mut tx, "DOC", page_id).await?;
    events::emit(
        &mut tx,
        emit_doc(
            workspace,
            page_id,
            None,
            "doc.comment_created",
            actor,
            json!({"commentId": id, "mentionedUserIds": mentioned}),
        ),
    )
    .await?;
    let row = sqlx::query(&format!("{COMMENT_SELECT} WHERE c.id=$1"))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    bind_comment_files(&mut tx, actor, workspace, id, file_ids).await?;
    let mut value = comment_json(&mut tx, actor, &row).await?;
    value["attachments"] = json!(
        comment_attachments(&mut tx, &[id])
            .await?
            .remove(&id)
            .unwrap_or_default()
    );
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace, actor, key, 201, &json!({"id": id})).await?;
    }
    tx.commit().await?;
    Ok(value)
}

/// Resolves a Doc comment's file for someone who can read the page. `None` when the id is not one.
pub(crate) async fn locate_comment_file(
    conn: &mut PgConnection,
    actor: Uuid,
    attachment_id: Uuid,
) -> Result<Option<crate::files::FileSource>, CoreError> {
    let Some(row) = sqlx::query(
        "SELECT c.page_id, c.deleted_at AS comment_deleted_at, f.filename, f.detected_mime, f.state,
                f.storage_key, f.deleted_at
         FROM penfii.doc_comment_files cf
         JOIN penfii.doc_comments c ON c.id = cf.comment_id
         JOIN penfii.files f ON f.id = cf.file_id
         WHERE cf.id = $1",
    )
    .bind(attachment_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let page: Uuid = row.try_get("page_id")?;
    if !rights_of(conn, actor, page).await?.read {
        return Err(CoreError::NotFound);
    }
    if row
        .try_get::<Option<DateTime<Utc>>, _>("comment_deleted_at")?
        .is_some()
        || row
            .try_get::<Option<DateTime<Utc>>, _>("deleted_at")?
            .is_some()
        || row.try_get::<String, _>("state")? != "AVAILABLE"
    {
        return Err(CoreError::NotFound);
    }
    Ok(Some(crate::files::FileSource {
        filename: row.try_get("filename")?,
        mime: row.try_get("detected_mime")?,
        storage_key: row.try_get("storage_key")?,
    }))
}

/// Binds finished uploads to a new comment.
async fn bind_comment_files(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    comment_id: Uuid,
    file_ids: &[Uuid],
) -> Result<(), CoreError> {
    let mut seen = Vec::new();
    for file_id in file_ids {
        if seen.contains(file_id) {
            continue;
        }
        seen.push(*file_id);
        crate::files::claim_unbound(conn, actor, workspace, *file_id).await?;
        sqlx::query("INSERT INTO penfii.doc_comment_files(id,comment_id,file_id) VALUES($1,$2,$3)")
            .bind(Uuid::new_v4())
            .bind(comment_id)
            .bind(file_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// The files of the given comments, in the order they were attached.
async fn comment_attachments(
    conn: &mut PgConnection,
    comment_ids: &[Uuid],
) -> Result<std::collections::HashMap<Uuid, Vec<penfii_contracts::MessageAttachment>>, CoreError> {
    let rows = sqlx::query(
        "SELECT cf.comment_id, cf.id, cf.file_id, f.filename, f.byte_size, f.detected_mime, f.state
         FROM penfii.doc_comment_files cf JOIN penfii.files f ON f.id = cf.file_id
         WHERE cf.comment_id = ANY($1) AND f.deleted_at IS NULL
         ORDER BY cf.attached_at, cf.id",
    )
    .bind(comment_ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut grouped: std::collections::HashMap<Uuid, Vec<penfii_contracts::MessageAttachment>> =
        std::collections::HashMap::new();
    for row in rows {
        grouped.entry(row.try_get("comment_id")?).or_default().push(
            penfii_contracts::MessageAttachment {
                id: row.try_get("id")?,
                file_id: row.try_get("file_id")?,
                filename: row.try_get("filename")?,
                byte_size: row.try_get("byte_size")?,
                mime: row.try_get("detected_mime")?,
                state: row.try_get("state")?,
            },
        );
    }
    Ok(grouped)
}

pub async fn edit_comment(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    comment_id: Uuid,
    body: String,
) -> Result<Value, CoreError> {
    edit_comment_versioned(pool, actor, page_id, comment_id, body, None, &[]).await
}

pub async fn edit_comment_versioned(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    comment_id: Uuid,
    body: String,
    expected_version: Option<i64>,
    file_ids: &[Uuid],
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, _) = lock_readable(&mut tx, actor, page_id).await?;
    require_project_open(&mut tx, page_id).await?;
    let old = sqlx::query(
        "SELECT author_id, body_md, version FROM penfii.doc_comments WHERE id=$1 AND page_id=$2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(comment_id)
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    if old.try_get::<Uuid, _>("author_id")? != actor {
        return Err(CoreError::forbidden("only the author can edit a comment"));
    }
    let version: i64 = old.try_get("version")?;
    let previous_body: String = old.try_get("body_md")?;
    let previous_body_id =
        restricted::expected_version("doc_comment", comment_id, expected_version, version)?;
    let body = restricted::restore(
        &mut tx,
        actor,
        previous_body_id.map(|id| (id, previous_body.as_str())),
        &body,
    )
    .await?;
    // As a Ticket comment's edit: the comment's own files stay usable, and `file_ids` may add the editor's own finished
    // uploads that nothing holds yet (the rule of a new comment). Naming one of the comment's own files again changes nothing.
    let attached: Vec<Uuid> =
        sqlx::query_scalar("SELECT file_id FROM penfii.doc_comment_files WHERE comment_id=$1")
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
    let (body, mentioned) = comment_mentions(
        &mut tx,
        workspace,
        &body,
        !attached.is_empty() || !added.is_empty(),
    )
    .await?;
    let new_links: Vec<(u32, Uuid)> = crate::mdderive::derive(&body)
        .file_links
        .into_iter()
        .filter(|(_, id)| !attached.contains(id))
        .collect();
    crate::files::validate_markdown_uploads(&mut tx, actor, workspace, &new_links, &added).await?;
    bind_comment_files(&mut tx, actor, workspace, comment_id, &added).await?;
    let previous: HashSet<Uuid> = crate::mdderive::derive(&old.try_get::<String, _>("body_md")?)
        .mentions
        .into_iter()
        .map(|m| m.user_id)
        .collect();
    let added: Vec<Uuid> = mentioned
        .iter()
        .filter(|u| !previous.contains(u))
        .copied()
        .collect();
    sqlx::query(
        "UPDATE penfii.doc_comments SET body_md=$2, version=version+1, edited_at=now(), updated_at=now() WHERE id=$1",
    )
    .bind(comment_id)
    .bind(&body)
    .execute(&mut *tx)
    .await?;
    backrefs::refresh_source(&mut tx, "DOC", page_id).await?;
    events::emit(
        &mut tx,
        emit_doc(
            workspace,
            page_id,
            None,
            "doc.comment_edited",
            actor,
            json!({"commentId": comment_id, "addedMentionIds": added}),
        ),
    )
    .await?;
    let row = sqlx::query(&format!("{COMMENT_SELECT} WHERE c.id=$1"))
        .bind(comment_id)
        .fetch_one(&mut *tx)
        .await?;
    let mut value = comment_json(&mut tx, actor, &row).await?;
    value["attachments"] = json!(
        comment_attachments(&mut tx, &[comment_id])
            .await?
            .remove(&comment_id)
            .unwrap_or_default()
    );
    tx.commit().await?;
    Ok(value)
}

pub async fn delete_comment(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    comment_id: Uuid,
) -> Result<usize, CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, _) = lock_readable(&mut tx, actor, page_id).await?;
    require_project_open(&mut tx, page_id).await?;
    let author: Uuid = sqlx::query_scalar(
        "SELECT author_id FROM penfii.doc_comments WHERE id=$1 AND page_id=$2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(comment_id)
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    // The author, or a MANAGER participant of the page (a Workspace admin who is not one has no say).
    let manager = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM penfii.doc_page_participants WHERE page_id=$1 AND user_id=$2 AND access_role='MANAGER')",
    )
    .bind(page_id)
    .bind(actor)
    .fetch_one(&mut *tx)
    .await?;
    if author != actor && !manager {
        return Err(CoreError::forbidden(
            "only the author or a manager can delete a comment",
        ));
    }
    sqlx::query(
        "UPDATE penfii.doc_comments SET body_md='', deleted_at=now(), updated_at=now() WHERE id=$1",
    )
    .bind(comment_id)
    .execute(&mut *tx)
    .await?;
    backrefs::refresh_source(&mut tx, "DOC", page_id).await?;
    // The comment's files go with it: nobody can open them any more, so they are not kept.
    let files: Vec<Uuid> = sqlx::query_scalar(
        "DELETE FROM penfii.doc_comment_files WHERE comment_id=$1 RETURNING file_id",
    )
    .bind(comment_id)
    .fetch_all(&mut *tx)
    .await?;
    crate::files::retire(&mut tx, &files).await?;
    events::emit(
        &mut tx,
        emit_doc(
            workspace,
            page_id,
            None,
            "doc.comment_deleted",
            actor,
            json!({"commentId": comment_id}),
        ),
    )
    .await?;
    tx.commit().await?;
    Ok(files.len())
}
