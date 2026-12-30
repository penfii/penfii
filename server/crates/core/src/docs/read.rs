use super::{rights_of, trash};
use crate::access;
use crate::error::CoreError;
use crate::restricted::{self, Body};
use crate::visibility::{self, DocRights};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

pub(super) fn time(value: DateTime<Utc>) -> Value {
    json!(value.to_rfc3339())
}

pub(super) struct PageRow {
    pub(super) id: Uuid,
    pub(super) workspace_id: Uuid,
    pub(super) project_id: Option<Uuid>,
    pub(super) parent_id: Option<Uuid>,
    pub(super) title: String,
    pub(super) visibility: String,
    pub(super) scope_project_id: Option<Uuid>,
    pub(super) scope_team_id: Option<Uuid>,
    pub(super) position: i32,
    pub(super) content_md: String,
    pub(super) revision_no: i64,
    pub(super) materialized_at: DateTime<Utc>,
    pub(super) updated_by: Option<Uuid>,
    pub(super) updated_at: DateTime<Utc>,
    pub(super) created_by: Uuid,
    pub(super) full_width: bool,
}

pub(super) async fn load_page(
    conn: &mut PgConnection,
    page_id: Uuid,
) -> Result<PageRow, CoreError> {
    load_page_in(conn, page_id, false).await
}

/// The page row of a live page, or (`trashed`) of a page in the trash that was not erased.
pub(super) async fn load_page_in(
    conn: &mut PgConnection,
    page_id: Uuid,
    trashed: bool,
) -> Result<PageRow, CoreError> {
    let state = if trashed {
        "deleted_at IS NOT NULL AND purged_at IS NULL"
    } else {
        "deleted_at IS NULL"
    };
    let row = sqlx::query(&format!(
        "SELECT id,workspace_id,project_id,parent_id,title,visibility,scope_project_id,scope_team_id,position,content_md,revision_no,
                materialized_at,updated_by,updated_at,created_by,full_width
         FROM penfii.doc_pages WHERE id=$1 AND {state}"
    ))
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    Ok(PageRow {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        project_id: row.try_get("project_id")?,
        parent_id: row.try_get("parent_id")?,
        title: row.try_get("title")?,
        visibility: row.try_get("visibility")?,
        scope_project_id: row.try_get("scope_project_id")?,
        scope_team_id: row.try_get("scope_team_id")?,
        position: row.try_get("position")?,
        content_md: row.try_get("content_md")?,
        revision_no: row.try_get("revision_no")?,
        materialized_at: row.try_get("materialized_at")?,
        updated_by: row.try_get("updated_by")?,
        updated_at: row.try_get("updated_at")?,
        created_by: row.try_get("created_by")?,
        full_width: row.try_get("full_width")?,
    })
}

pub(super) async fn page_json(
    conn: &mut PgConnection,
    actor: Uuid,
    page: PageRow,
) -> Result<Value, CoreError> {
    let rights = rights_of(conn, actor, page.id).await?;
    page_json_with(conn, actor, page, rights).await
}

pub(super) async fn page_json_with(
    conn: &mut PgConnection,
    actor: Uuid,
    page: PageRow,
    rights: DocRights,
) -> Result<Value, CoreError> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT access_role FROM penfii.doc_page_participants WHERE page_id=$1 AND user_id=$2",
    )
    .bind(page.id)
    .bind(actor)
    .fetch_optional(&mut *conn)
    .await?;
    let in_projects: Vec<Uuid> = page
        .project_id
        .into_iter()
        .chain(page.scope_project_id)
        .collect();
    let projects: Vec<Value> = super::project::project_states(conn, actor, &in_projects)
        .await?
        .into_iter()
        .map(|(id, state, name)| json!({"id": id, "state": state, "name": name}))
        .collect();
    // The latest Version and whether the saved page has moved on from it.
    let latest = sqlx::query(
        "SELECT v.version_no, (v.content_hash = p.content_hash AND v.title = p.title) AS same
         FROM penfii.doc_versions v JOIN penfii.doc_pages p ON p.id = v.page_id
         WHERE v.page_id=$1 ORDER BY v.version_no DESC LIMIT 1",
    )
    .bind(page.id)
    .fetch_optional(&mut *conn)
    .await?;
    let latest_version_no = latest
        .as_ref()
        .map(|r| r.try_get::<i32, _>("version_no"))
        .transpose()?;
    let has_unversioned_changes = match &latest {
        Some(r) => !r.try_get::<bool, _>("same")?,
        None => true,
    };
    let content = restricted::viewer_text(
        conn,
        actor,
        Body::new("doc", page.id, page.revision_no),
        &page.content_md,
    )
    .await?;
    Ok(json!({
        "id": page.id,
        "latestVersionNo": latest_version_no,
        "hasUnversionedChanges": has_unversioned_changes,
        "workspaceId": page.workspace_id,
        "projectId": page.project_id,
        "parentId": page.parent_id,
        "title": page.title,
        "visibility": page.visibility,
        "scopeProjectId": page.scope_project_id,
        "scopeTeamId": page.scope_team_id,
        "position": page.position,
        "contentMd": content,
        "revisionNo": page.revision_no,
        "fullWidth": page.full_width,
        "materializedAt": time(page.materialized_at),
        "updatedAt": time(page.updated_at),
        "updatedBy": page.updated_by,
        "createdBy": page.created_by,
        "myRole": role,
        "rights": {"edit": rights.edit, "manage": rights.manage},
        "projects": projects,
    }))
}

pub async fn get(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let rights = rights_of(&mut tx, actor, page_id).await?;
    if !rights.read {
        // A page in the trash is read-only for whoever could read it, with a `trash` block that says so; for anyone
        // else it is as missing as a page that never was.
        return trash::get_trashed(&mut tx, actor, page_id).await;
    }
    let page = load_page(&mut tx, page_id).await?;
    page_json(&mut tx, actor, page).await
}

pub async fn tree(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<Value, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    if let Some(project) = project_id {
        access::require_project_participant(&mut conn, project, actor).await?;
    }
    let rows = sqlx::query(
        "SELECT id,parent_id,title,position,visibility,project_id,updated_at
         FROM penfii.doc_pages
         WHERE workspace_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR project_id=$2)
         ORDER BY position, created_at, id",
    )
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get("id"))
        .collect::<Result<_, _>>()?;
    let in_projects: Vec<Uuid> = rows
        .iter()
        .filter_map(|r| r.try_get::<Option<Uuid>, _>("project_id").transpose())
        .collect::<Result<_, _>>()?;
    let trashed: std::collections::HashMap<Uuid, Option<String>> =
        super::project::project_states(&mut conn, actor, &in_projects)
            .await?
            .into_iter()
            .filter(|(_, state, _)| *state == "TRASHED")
            .map(|(id, _, name)| (id, name))
            .collect();
    let rights = visibility::doc_rights(&mut conn, actor, &ids).await?;
    let readable = |id: &Uuid| rights.get(id).is_some_and(|r| r.read);
    let mut nodes = Vec::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        if !readable(&id) {
            continue;
        }
        let parent: Option<Uuid> = row.try_get("parent_id")?;
        // A readable page under a page the person cannot read is shown at the top, with no hint.
        let parent = parent.filter(readable);
        let mine = rights[&id];
        let project: Option<Uuid> = row.try_get("project_id")?;
        let mut node = json!({
            "id": id,
            "parentId": parent,
            "title": row.try_get::<String, _>("title")?,
            "position": row.try_get::<i32, _>("position")?,
            "visibility": row.try_get::<String, _>("visibility")?,
            "projectId": project,
            "updatedAt": time(row.try_get("updated_at")?),
            "rights": {"edit": mine.edit, "manage": mine.manage},
        });
        // Listed to nobody while it is in the trash, so the tree could not name it otherwise.
        if let Some(name) = project.and_then(|project| trashed.get(&project)) {
            node["trashedProject"] = json!({ "name": name });
        }
        nodes.push(node);
    }
    Ok(json!({"nodes": nodes}))
}
