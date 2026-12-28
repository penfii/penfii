use crate::access;
use crate::error::CoreError;
use crate::visibility;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use uuid::Uuid;

/// What the editor shows for `reference` and `mention` nodes. A title is returned only for a
/// target the caller may read; anything else is `available:false` with no title and no hint of why.
pub async fn resolve_references(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    items: Vec<(String, Uuid)>,
) -> Result<Value, CoreError> {
    if items.len() > 100 {
        return Err(CoreError::validation("at most 100 items"));
    }
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    let ids_of = |kind: &str| -> Vec<Uuid> {
        items
            .iter()
            .filter(|(k, _)| k == kind)
            .map(|(_, id)| *id)
            .collect()
    };
    for (kind, _) in &items {
        if !matches!(kind.as_str(), "TICKET" | "DOC" | "RECORD" | "USER" | "FILE") {
            return Err(CoreError::validation(
                "kind is TICKET, DOC, RECORD, USER or FILE",
            ));
        }
    }
    let mut found: HashMap<(String, Uuid), Value> = HashMap::new();
    let tickets = ids_of("TICKET");
    let readable = visibility::tickets(&mut tx, actor, &tickets).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.iter().copied().collect();
        for row in sqlx::query(
            "SELECT t.id, t.public_key, t.title, t.project_id, p.name AS project_name, t.archived_at IS NOT NULL AS archived
             FROM penfii.tickets t JOIN penfii.projects p ON p.id=t.project_id
             WHERE t.id = ANY($1) AND t.workspace_id=$2 AND t.trashed_at IS NULL AND t.purged_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(
                ("TICKET".into(), id),
                json!({"title": format!("{} {}", row.try_get::<String, _>("public_key")?, row.try_get::<String, _>("title")?),
                       "context": row.try_get::<String, _>("project_name")?,
                       "projectId": row.try_get::<Uuid, _>("project_id")?,
                       "archived": row.try_get::<bool, _>("archived")?}),
            );
        }
    }
    let docs = ids_of("DOC");
    let readable = visibility::docs(&mut tx, actor, &docs).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.iter().copied().collect();
        for row in sqlx::query(
            "SELECT id, title FROM penfii.doc_pages WHERE id = ANY($1) AND workspace_id=$2 AND deleted_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(("DOC".into(), id), json!({"title": row.try_get::<String, _>("title")?}));
        }
    }
    // A page in the trash is named, and marked, only for a person who could read it; for anyone else it is as
    // unavailable as a page that never was.
    let trashed_readable: Vec<Uuid> = visibility::trashed_doc_rights(&mut tx, actor, &docs)
        .await?
        .into_iter()
        .filter(|(_, rights)| rights.read)
        .map(|(id, _)| id)
        .collect();
    if !trashed_readable.is_empty() {
        for row in sqlx::query(
            "SELECT id, title FROM penfii.doc_pages
             WHERE id = ANY($1) AND workspace_id=$2 AND deleted_at IS NOT NULL AND purged_at IS NULL",
        )
        .bind(&trashed_readable)
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(
                ("DOC".into(), id),
                json!({"title": row.try_get::<String, _>("title")?, "trashed": true}),
            );
        }
    }
    let users = ids_of("USER");
    if !users.is_empty() {
        for row in sqlx::query(
            "SELECT u.id, u.display_name FROM penfii.users u
             JOIN penfii.workspace_members wm ON wm.user_id=u.id AND wm.workspace_id=$2 AND wm.state='ACTIVE'
             WHERE u.id = ANY($1)",
        )
        .bind(&users)
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(("USER".into(), id), json!({"title": row.try_get::<String, _>("display_name")?}));
        }
    }
    let files = ids_of("FILE");
    let readable = visibility::files(&mut tx, actor, &files).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.into_iter().collect();
        for row in sqlx::query(
            "SELECT id, filename, byte_size, detected_mime FROM penfii.files
             WHERE id = ANY($1) AND workspace_id=$2 AND state='AVAILABLE' AND deleted_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *tx)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            let filename: String = row.try_get("filename")?;
            let mime: Option<String> = row.try_get("detected_mime")?;
            let file_kind = match mime.as_deref().and_then(|mime| mime.split_once('/')) {
                Some(("image", _)) => "image",
                Some(("video", _)) => "video",
                Some(("audio", _)) => "audio",
                _ => "file",
            };
            found.insert(
                ("FILE".into(), id),
                json!({
                    "title": filename, "filename": filename, "mime": mime, "fileKind": file_kind,
                    "byteSize": row.try_get::<i64, _>("byte_size")?
                }),
            );
        }
    }
    // A RECORD kind survives only so a page written before Databases were removed still resolves
    // (as unavailable) instead of failing the whole request.
    let out: Vec<Value> = items
        .into_iter()
        .map(|(kind, id)| match found.get(&(kind.clone(), id)) {
            Some(info) => {
                let mut value = json!({"kind": kind, "id": id, "available": true});
                value["title"] = info["title"].clone();
                // Only what the caller may know about a readable target: where it lives, so a chip can open it.
                for key in [
                    "context",
                    "projectId",
                    "archived",
                    "trashed",
                    "filename",
                    "mime",
                    "fileKind",
                    "byteSize",
                ] {
                    if let Some(extra) = info.get(key) {
                        value[key] = extra.clone();
                    }
                }
                value
            }
            None => json!({"kind": kind, "id": id, "available": false}),
        })
        .collect();
    Ok(json!({"items": out}))
}
