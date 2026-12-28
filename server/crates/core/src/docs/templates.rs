use super::rights_of;
use crate::access;
use crate::error::CoreError;
use crate::knowledge::KnowledgeConfig;
use crate::restricted::{self, Body};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

const MAX_TEMPLATE_NAME_CHARS: usize = 100;

pub async fn list_templates(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT id, name, created_by, version FROM penfii.doc_templates
         WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY created_at, id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *tx)
    .await?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "id": r.try_get::<Uuid, _>("id")?,
                "name": r.try_get::<String, _>("name")?,
                "createdBy": r.try_get::<Uuid, _>("created_by")?,
                "version": r.try_get::<i64, _>("version")?,
            }))
        })
        .collect::<Result<_, sqlx::Error>>()?;
    tx.commit().await?;
    Ok(Value::Array(items))
}

/// A template is a copy of the page's materialized content at this moment. Files are not copied:
/// they belong to the page they were attached to, so a template carries none.
/// A template as a preview: its name and content, for anyone in the Workspace (a template is visible to all of it).
pub async fn get_template(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    template_id: Uuid,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    let row = sqlx::query(
        "SELECT id, name, content_md, created_by, version FROM penfii.doc_templates
         WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
    )
    .bind(template_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let template = template_json(&mut tx, actor, &row).await?;
    tx.commit().await?;
    Ok(template)
}

/// A template as its reader sees it: references they cannot read are hidden with tokens of this version.
async fn template_json(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    row: &sqlx::postgres::PgRow,
) -> Result<Value, CoreError> {
    let id: Uuid = row.try_get("id")?;
    let version: i64 = row.try_get("version")?;
    let content = restricted::viewer_text(
        conn,
        actor,
        Body::new("doc_template", id, version),
        &row.try_get::<String, _>("content_md")?,
    )
    .await?;
    Ok(json!({
        "id": id,
        "name": row.try_get::<String, _>("name")?,
        "createdBy": row.try_get::<Uuid, _>("created_by")?,
        "version": version,
        "contentMd": content,
    }))
}

fn template_name(name: &str) -> Result<&str, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_TEMPLATE_NAME_CHARS {
        return Err(CoreError::validation(
            "template name is 1 to 100 characters",
        ));
    }
    Ok(name)
}

/// Who may change or delete a template: the person who made it, or an owner or admin of the Workspace.
fn may_change_template(actor: Uuid, creator: Uuid, role: &str) -> Result<(), CoreError> {
    if creator != actor && !matches!(role, "OWNER" | "ADMIN") {
        return Err(CoreError::forbidden(
            "only the creator or an admin can change a template",
        ));
    }
    Ok(())
}

/// Renames a template and/or replaces its content (M33). The edit names the version it was made from; a template
/// changed meanwhile is a conflict with the current version, and nothing is written. The content follows the rules
/// of a created template: references the editor cannot read are refused (hidden ones they were shown come back as
/// stored), and a template carries no files, so file links become their labels.
#[allow(clippy::too_many_arguments)]
pub async fn update_template(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    workspace_id: Uuid,
    template_id: Uuid,
    name: Option<&str>,
    content_md: Option<&str>,
    expected_version: i64,
) -> Result<Value, CoreError> {
    if name.is_none() && content_md.is_none() {
        return Err(CoreError::validation("give a name or content to change"));
    }
    let name = name.map(template_name).transpose()?;
    let mut tx = pool.begin().await?;
    let role = access::require_member(&mut tx, workspace_id, actor).await?;
    let row = sqlx::query(
        "SELECT created_by, content_md, version FROM penfii.doc_templates
         WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(template_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    may_change_template(actor, row.try_get("created_by")?, role.as_str())?;
    let version: i64 = row.try_get("version")?;
    if version != expected_version {
        return Err(CoreError::conflict_extra(
            "version_conflict",
            "the template changed since you opened it",
            serde_json::Map::from_iter([("currentVersion".into(), version.into())]),
        ));
    }
    let content = match content_md {
        None => None,
        Some(candidate) => {
            let stored: String = row.try_get("content_md")?;
            let restored = restricted::restore(
                &mut tx,
                actor,
                Some((
                    Body::new("doc_template", template_id, version),
                    stored.as_str(),
                )),
                candidate,
            )
            .await?;
            let stripped = crate::mdfiles::strip_file_links(&restored);
            let max = usize::try_from(config.doc_max_content_bytes).unwrap_or(usize::MAX);
            Some(
                crate::mdbody::check(
                    &stripped,
                    crate::mdbody::Rules {
                        max_bytes: max,
                        allow_blank: true,
                    },
                )?
                .text,
            )
        }
    };
    let row = sqlx::query(
        "UPDATE penfii.doc_templates
         SET name=COALESCE($2, name), content_md=COALESCE($3, content_md), version=version+1, updated_at=now()
         WHERE id=$1
         RETURNING id, name, content_md, created_by, version",
    )
    .bind(template_id)
    .bind(name)
    .bind(content)
    .fetch_one(&mut *tx)
    .await?;
    let value = template_json(&mut tx, actor, &row).await?;
    tx.commit().await?;
    Ok(value)
}

pub async fn create_template(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    workspace_id: Uuid,
    name: &str,
    from_doc_id: Uuid,
) -> Result<Value, CoreError> {
    let name = template_name(name)?;
    let mut tx = pool.begin().await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    let rights = rights_of(&mut tx, actor, from_doc_id).await?;
    let source = sqlx::query(
        "SELECT workspace_id, content_md FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(from_doc_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(source) = source else {
        return Err(CoreError::NotFound);
    };
    if !rights.read || source.try_get::<Uuid, _>("workspace_id")? != workspace_id {
        return Err(CoreError::NotFound);
    }
    // A template is not file sharing: file links and images become their labels.
    let source_content = restricted::remove_hidden_files(
        &mut tx,
        actor,
        &source.try_get::<String, _>("content_md")?,
    )
    .await?;
    let stripped = crate::mdfiles::strip_file_links(&source_content);
    let max = usize::try_from(config.doc_max_content_bytes).unwrap_or(usize::MAX);
    let clean = crate::mdbody::check(
        &stripped,
        crate::mdbody::Rules {
            max_bytes: max,
            allow_blank: true,
        },
    )?
    .text;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.doc_templates(id,workspace_id,name,content_md,created_by) VALUES($1,$2,$3,$4,$5)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(name)
    .bind(&clean)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(json!({"id": id, "name": name, "createdBy": actor, "version": 1}))
}

pub async fn delete_template(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    template_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let role = access::require_member(&mut tx, workspace_id, actor).await?;
    let creator: Uuid = sqlx::query_scalar(
        "SELECT created_by FROM penfii.doc_templates WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(template_id)
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    may_change_template(actor, creator, role.as_str())?;
    sqlx::query("UPDATE penfii.doc_templates SET content_md='', deleted_at=now() WHERE id=$1")
        .bind(template_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
