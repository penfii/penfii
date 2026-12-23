//! Docs: pages in a tree, participants, templates, comments, references and attachments.
//!
//! PostgreSQL holds every fact here. `doc_pages.content_md` is written only by page creation and by Save
//! (`history.rs`), which compares `revision_no`. Versions
//! (`doc_versions`) are written only by Create Version.
//! Commands begin and commit their own transaction, write their events in it, and take a row lock
//! on the page first so that, per page, event order equals commit order (section E).

pub mod backrefs;
pub mod history;
pub mod home;
pub mod live;
pub mod project_conflicts;
pub mod recovery;
pub mod ticket_source;
pub mod trash;
mod write;

use std::collections::{BTreeSet, HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::events::{self, NewEvent};
use crate::knowledge::KnowledgeConfig;
use crate::restricted::{self, Body};
use crate::visibility::{self, DocRights, Share};

const MAX_TITLE_CHARS: usize = 200;
const MAX_TEMPLATE_NAME_CHARS: usize = 100;
const MAX_PARTICIPANTS: usize = 500;

pub struct NewPage {
    pub title: String,
    pub parent_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub visibility: String,
    /// With visibility PROJECT: the Project whose people may read it, and optionally a Team that narrows them.
    pub scope_project_id: Option<Uuid>,
    pub scope_team_id: Option<Uuid>,
    pub participants: Vec<(Uuid, String)>,
    pub template_id: Option<Uuid>,
    /// Markdown.
    pub content: Option<String>,
}

fn time(value: DateTime<Utc>) -> Value {
    json!(value.to_rfc3339())
}

fn clean_title(title: &str) -> Result<String, CoreError> {
    let title = title.trim();
    if title.is_empty() {
        return Err(CoreError::validation("title is required"));
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return Err(CoreError::validation("title is too long"));
    }
    Ok(title.to_owned())
}

fn check_visibility(value: &str) -> Result<(), CoreError> {
    match value {
        "WORKSPACE" | "RESTRICTED" | "PROJECT" => Ok(()),
        _ => Err(CoreError::validation(
            "visibility is WORKSPACE, PROJECT or RESTRICTED",
        )),
    }
}

async fn rights_of(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<DocRights, CoreError> {
    Ok(visibility::doc_rights(conn, actor, &[page_id])
        .await?
        .get(&page_id)
        .copied()
        .unwrap_or_default())
}

/// Whether the person can read the page now: live, or in the trash where it is read-only (the page then answers with its
/// `trash` block). An erased page, or one they have lost, is not readable. Used by the live socket of an open page, which
/// only tells the page to be read again and does not lock anything.
pub async fn readable(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<bool, CoreError> {
    let mut conn = pool.acquire().await?;
    if rights_of(&mut conn, actor, page_id).await?.read {
        return Ok(true);
    }
    Ok(visibility::trashed_doc_rights(&mut conn, actor, &[page_id])
        .await?
        .get(&page_id)
        .is_some_and(|rights| rights.read))
}

/// Locks the page row and returns its Workspace. A page the person cannot read is not found.
pub(super) async fn lock_readable(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<(Uuid, DocRights), CoreError> {
    let Some(workspace) = sqlx::query_scalar::<_, Uuid>(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Err(trash::write_refusal(conn, actor, page_id).await?);
    };
    let rights = rights_of(conn, actor, page_id).await?;
    if !rights.read {
        return Err(CoreError::NotFound);
    }
    Ok((workspace, rights))
}

/// Share-locked, so a removal (which revokes participant rows) is ordered before or after this write.
async fn active_members(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    users: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if users.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM penfii.workspace_members WHERE workspace_id=$1 AND user_id = ANY($2) AND state='ACTIVE' FOR SHARE",
    )
    .bind(workspace_id)
    .bind(users)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// The stronger of two roles given to one person wins.
fn participant_rank(role: &str) -> u8 {
    match role {
        "MANAGER" => 2,
        "EDITOR" => 1,
        _ => 0,
    }
}

/// The shape of a full participant set: known roles, not too many, no repeats.
fn merge_participants(participants: &[(Uuid, String)]) -> Result<Vec<(Uuid, String)>, CoreError> {
    if participants.len() > MAX_PARTICIPANTS {
        return Err(CoreError::validation("too many participants"));
    }
    let mut merged: Vec<(Uuid, String)> = Vec::new();
    for (user, role) in participants {
        if !matches!(role.as_str(), "MANAGER" | "EDITOR" | "VIEWER") {
            return Err(CoreError::validation(
                "participant role is MANAGER, EDITOR or VIEWER",
            ));
        }
        match merged.iter_mut().find(|(u, _)| u == user) {
            Some(existing) => {
                if participant_rank(role) > participant_rank(&existing.1) {
                    existing.1 = role.clone();
                }
            }
            None => merged.push((*user, role.clone())),
        }
    }
    Ok(merged)
}

/// Every participant must be an active member of the Workspace.
async fn require_members(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    participants: &[(Uuid, String)],
) -> Result<(), CoreError> {
    let ids: Vec<Uuid> = participants.iter().map(|(u, _)| *u).collect();
    let members = active_members(conn, workspace_id, &ids).await?;
    if ids.iter().any(|u| !members.contains(u)) {
        return Err(CoreError::validation(
            "participants must be active members of the Workspace",
        ));
    }
    Ok(())
}

/// Validates a full participant set: known roles, active Workspace members, no repeats.
async fn clean_participants(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    participants: &[(Uuid, String)],
) -> Result<Vec<(Uuid, String)>, CoreError> {
    let merged = merge_participants(participants)?;
    require_members(conn, workspace_id, &merged).await?;
    Ok(merged)
}

fn emit_doc(
    workspace_id: Uuid,
    page_id: Uuid,
    version: Option<i64>,
    kind: &'static str,
    actor: Uuid,
    facts: Value,
) -> NewEvent<'static> {
    NewEvent {
        workspace_id,
        target_kind: "DOC",
        target_id: page_id,
        target_version: version,
        kind,
        actor_user_id: Some(actor),
        command_id: Uuid::new_v4(),
        facts,
        // Access to a Doc is decided from PostgreSQL when each consumer acts; the event says nothing
        // about who may see it.
        security_context: json!({}),
    }
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

struct PageRow {
    id: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    parent_id: Option<Uuid>,
    title: String,
    visibility: String,
    scope_project_id: Option<Uuid>,
    scope_team_id: Option<Uuid>,
    position: i32,
    content_md: String,
    revision_no: i64,
    materialized_at: DateTime<Utc>,
    updated_by: Option<Uuid>,
    updated_at: DateTime<Utc>,
    created_by: Uuid,
    full_width: bool,
}

async fn load_page(conn: &mut PgConnection, page_id: Uuid) -> Result<PageRow, CoreError> {
    load_page_in(conn, page_id, false).await
}

/// The page row of a live page, or (`trashed`) of a page in the trash that was not erased.
async fn load_page_in(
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

async fn page_json(
    conn: &mut PgConnection,
    actor: Uuid,
    page: PageRow,
) -> Result<Value, CoreError> {
    let rights = rights_of(conn, actor, page.id).await?;
    page_json_with(conn, actor, page, rights).await
}

async fn page_json_with(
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
    }))
}

pub async fn get(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    let rights = rights_of(&mut conn, actor, page_id).await?;
    if !rights.read {
        // A page in the trash is read-only for whoever could read it, with a `trash` block that says so; for anyone
        // else it is as missing as a page that never was.
        return trash::get_trashed(&mut conn, actor, page_id).await;
    }
    let page = load_page(&mut conn, page_id).await?;
    page_json(&mut conn, actor, page).await
}

pub async fn tree(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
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
        nodes.push(json!({
            "id": id,
            "parentId": parent,
            "title": row.try_get::<String, _>("title")?,
            "position": row.try_get::<i32, _>("position")?,
            "visibility": row.try_get::<String, _>("visibility")?,
            "projectId": row.try_get::<Option<Uuid>, _>("project_id")?,
            "updatedAt": time(row.try_get("updated_at")?),
            "rights": {"edit": mine.edit, "manage": mine.manage},
        }));
    }
    Ok(json!({"nodes": nodes}))
}

// ---------------------------------------------------------------------------------------------
// Creating, renaming, moving
// ---------------------------------------------------------------------------------------------

async fn next_position(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    parent_id: Option<Uuid>,
) -> Result<i32, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(max(position),0)+1 FROM penfii.doc_pages
         WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(parent_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// A key doc is pinned to the Project the page is in. When a page is deleted or leaves that Project its pin goes
/// with it, in the same transaction; the list of pins checks again when it is read.
pub(super) async fn drop_stale_doc_pins(
    conn: &mut PgConnection,
    ids: &[Uuid],
) -> Result<(), CoreError> {
    sqlx::query(
        "DELETE FROM penfii.project_pins pp USING penfii.doc_pages d
         WHERE pp.doc_id = d.id AND d.id = ANY($1)
           AND (d.deleted_at IS NOT NULL OR d.project_id IS DISTINCT FROM pp.project_id)",
    )
    .bind(ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

fn project_mismatch() -> CoreError {
    CoreError::rule(
        "doc_project_mismatch",
        "a page and its parent page belong to the same Project, or to none; link a page of another Project instead",
    )
}

/// A page in an archived Project takes no comment, edit or removal of one: the page and its comments are read-only
/// until the Project is unarchived (the page's own rights already forbid editing it, see `visibility::doc_rights`).
async fn require_project_open(conn: &mut PgConnection, page_id: Uuid) -> Result<(), CoreError> {
    let closed: Option<bool> = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM penfii.projects pr WHERE pr.id IN (p.project_id, p.scope_project_id)
                        AND (pr.archived_at IS NOT NULL OR pr.trashed_at IS NOT NULL))
         FROM penfii.doc_pages p WHERE p.id = $1",
    )
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?;
    if closed == Some(true) {
        return Err(CoreError::conflict(
            "project_archived",
            "the Project is archived and takes no changes",
        ));
    }
    Ok(())
}

async fn check_project(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<(), CoreError> {
    if let Some(project) = project_id {
        let found: Option<bool> = sqlx::query_scalar(
            "SELECT archived_at IS NOT NULL FROM penfii.projects
             WHERE id=$1 AND workspace_id=$2 AND trashed_at IS NULL",
        )
        .bind(project)
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?;
        match found {
            None => return Err(CoreError::validation("unknown Project")),
            // A page is not made in, or moved into, an archived Project.
            Some(true) => {
                return Err(CoreError::conflict(
                    "project_archived",
                    "the Project is archived and takes no changes",
                ));
            }
            Some(false) => {}
        }
    }
    Ok(())
}

pub async fn create(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    workspace_id: Uuid,
    input: NewPage,
) -> Result<Value, CoreError> {
    create_once(pool, config, actor, workspace_id, input, None, &[]).await
}

/// Whether the files a Markdown text names as pictures can go in a page: each exists and the person can read
/// it, and for a page that exists each is attached to it (`doc_file_attach` first). A file that is missing,
/// that the person cannot read, or that is not attached all answer the same, so the answer does not say which
/// files exist.
pub async fn check_content_files(
    pool: &PgPool,
    actor: Uuid,
    page_id: Option<Uuid>,
    files: &[Uuid],
) -> Result<(), CoreError> {
    if files.is_empty() {
        return Ok(());
    }
    let mut conn = pool.acquire().await?;
    check_content_files_in(&mut conn, actor, page_id, files).await
}

async fn check_content_files_in(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Option<Uuid>,
    files: &[Uuid],
) -> Result<(), CoreError> {
    if files.is_empty() {
        return Ok(());
    }
    // The one code of every write that names a file (CONTRACT 3); `index` is the place of the file in the list.
    let unusable = |at: usize| crate::mdbody::file_unusable(at as u32);
    let readable = visibility::files(conn, actor, files).await?;
    if let Some(at) = files.iter().position(|file| !readable.contains(file)) {
        return Err(unusable(at));
    }
    if let Some(page) = page_id {
        let attached: std::collections::HashSet<Uuid> = sqlx::query_scalar(
            "SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1
             UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1",
        )
        .bind(page)
        .fetch_all(conn)
        .await?
        .into_iter()
        .collect();
        if let Some(at) = files.iter().position(|file| !attached.contains(file)) {
            return Err(unusable(at));
        }
    }
    Ok(())
}

/// The command kind a Doc creation is recorded under for its idempotency key.
const DOC_CREATE: &str = "doc.create";

/// [`create`] that runs at most once per `idempotency_key` of this person in this Workspace. The same key with the
/// same request again creates nothing: it answers the page that was made, read again now with the person's current
/// rights (not found when they can no longer read it or it is gone), so another person's later edits are what it
/// shows. With a key the answer, first or repeated, carries `createdRevisionNo`, the revision the page was created
/// at: a caller can tell from `revisionNo` whether the page changed since. The same key with a different request is
/// `idempotency_conflict`. Keys are kept with the person's other command receipts and do not expire.
/// Markdown file references are validated for a fresh creation, after checking the receipt.
pub async fn create_once(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    workspace_id: Uuid,
    input: NewPage,
    idempotency_key: Option<&str>,
    markdown_files: &[Uuid],
) -> Result<Value, CoreError> {
    let title = clean_title(&input.title)?;
    check_visibility(&input.visibility)?;
    if input.template_id.is_some() && input.content.is_some() {
        return Err(CoreError::validation("use a template or content, not both"));
    }
    let mut tx = pool.begin().await?;
    access::require_member(&mut tx, workspace_id, actor).await?;
    if let Some(key) = idempotency_key {
        let request = json!({
            "title": input.title,
            "parentId": input.parent_id,
            "projectId": input.project_id,
            "visibility": input.visibility,
            "scopeProjectId": input.scope_project_id,
            "scopeTeamId": input.scope_team_id,
            "participants": input.participants,
            "templateId": input.template_id,
            "content": input.content,
        });
        if let Some(made) = crate::platform::replay::<Value>(
            &mut tx,
            workspace_id,
            actor,
            key,
            DOC_CREATE,
            &request,
        )
        .await?
        {
            tx.commit().await?;
            let id = made
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or_else(|| CoreError::Internal("doc.create receipt without an id".into()))?;
            let mut page = get(pool, actor, id).await?;
            // A page that was moved to the trash since is not the page the retry made: the retry neither shows it nor
            // makes it again (it is restored or erased from the trash, not re-created).
            if page.get("trash").is_some() {
                return Err(CoreError::NotFound);
            }
            page["createdRevisionNo"] = made.get("revisionNo").cloned().unwrap_or(json!(1));
            return Ok(page);
        }
    }
    check_content_files_in(&mut tx, actor, None, markdown_files).await?;
    // One tree has one Project (or none): a sub-page takes its parent's. A different Project is refused.
    let mut project_id = input.project_id;
    if let Some(parent) = input.parent_id {
        let found: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
            "SELECT workspace_id, project_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL FOR SHARE",
        )
        .bind(parent)
        .fetch_optional(&mut *tx)
        .await?;
        let parent_workspace = found.map(|f| f.0);
        let parent_project = found.and_then(|f| f.1);
        let rights = rights_of(&mut tx, actor, parent).await?;
        if parent_workspace != Some(workspace_id) || !rights.read {
            return Err(CoreError::rule(
                "doc_parent_invalid",
                "the parent page is not available",
            ));
        }
        if !rights.edit {
            return Err(CoreError::rule(
                "doc_parent_invalid",
                "you cannot add pages under that page",
            ));
        }
        if project_id.is_some() && project_id != parent_project {
            return Err(project_mismatch());
        }
        project_id = parent_project;
    }
    check_project(&mut tx, workspace_id, project_id).await?;
    if let Some(project) = project_id {
        access::require_project_participant(&mut tx, project, actor).await?;
    }
    let raw_content = match (&input.template_id, input.content) {
        (Some(template), _) => sqlx::query_scalar::<_, String>(
            "SELECT content_md FROM penfii.doc_templates WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
        )
        .bind(template)
        .bind(workspace_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| CoreError::validation("unknown template"))?,
        (None, Some(content)) => content,
        (None, None) => String::new(),
    };
    // A template's text goes through the same check as written text: a page cannot name what its creator cannot
    // read, and no backreference is made to it.
    let raw_content = restricted::restore(&mut tx, actor, None, &raw_content).await?;
    let max = usize::try_from(config.doc_max_content_bytes).unwrap_or(usize::MAX);
    let checked = crate::mdbody::check(
        &raw_content,
        crate::mdbody::Rules {
            max_bytes: max,
            allow_blank: true,
        },
    )?;
    let found = extracted_of(&checked.derived);
    let mut participants = clean_participants(&mut tx, workspace_id, &input.participants).await?;
    // The creator manages the page, whatever the list says.
    match participants.iter_mut().find(|(u, _)| *u == actor) {
        Some(me) => me.1 = "MANAGER".into(),
        None => participants.push((actor, "MANAGER".into())),
    }
    let scope = visibility::check_share_scope(
        &mut tx,
        actor,
        workspace_id,
        &input.visibility,
        input.scope_project_id,
        input.scope_team_id,
    )
    .await?;
    let id = Uuid::new_v4();
    let position = next_position(&mut tx, workspace_id, input.parent_id).await?;
    sqlx::query(
        "INSERT INTO penfii.doc_pages(id,workspace_id,project_id,parent_id,title,visibility,scope_project_id,scope_team_id,position,content_md,content_hash,updated_by,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$11,$12,$7,$8,$9,$10,$10)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(project_id)
    .bind(input.parent_id)
    .bind(&title)
    .bind(&input.visibility)
    .bind(position)
    .bind(&checked.text)
    .bind(crate::markdown_migration::sha256_hex(&checked.text))
    .bind(actor)
    .bind(scope.0)
    .bind(scope.1)
    .execute(&mut *tx)
    .await?;
    for (user, role) in &participants {
        sqlx::query("INSERT INTO penfii.doc_page_participants(page_id,user_id,access_role) VALUES($1,$2,$3)")
            .bind(id)
            .bind(user)
            .bind(role)
            .execute(&mut *tx)
            .await?;
    }
    // Files named by explicit content must be ones the author may already read.
    if !found.files.is_empty() {
        let wanted: Vec<Uuid> = found.files.iter().copied().collect();
        let readable = visibility::files(&mut tx, actor, &wanted).await?;
        if wanted.iter().any(|f| !readable.contains(f)) {
            let index = checked
                .derived
                .file_links
                .iter()
                .find(|(_, id)| !readable.contains(id))
                .map_or(0, |(index, _)| *index);
            return Err(crate::mdbody::file_unusable(index));
        }
    }
    replace_references(&mut tx, id, &found, None).await?;
    events::emit(
        &mut tx,
        emit_doc(
            workspace_id,
            id,
            Some(1),
            "doc.created",
            actor,
            json!({"parentId": input.parent_id, "templateId": input.template_id}),
        ),
    )
    .await?;
    let page = load_page(&mut tx, id).await?;
    let created_revision = page.revision_no;
    let mut value = page_json(&mut tx, actor, page).await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(
            &mut tx,
            workspace_id,
            actor,
            key,
            201,
            &json!({"id": id, "revisionNo": created_revision}),
        )
        .await?;
        value["createdRevisionNo"] = json!(created_revision);
    }
    tx.commit().await?;
    Ok(value)
}

/// What a Markdown body names, as the derived rows of a page keep it (`doc_page_targets` kinds and `doc_page_files`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Extracted {
    /// `(kind, id)` with the `doc_page_targets` kind names `TICKET`, `DOC`, `DATABASE_RECORD`, `USER`.
    pub targets: BTreeSet<(String, Uuid)>,
    /// Files named by file and image links.
    pub files: BTreeSet<Uuid>,
}

/// The derived rows of a page's Markdown, in the shape `replace_references` stores.
pub(crate) fn extracted_of(derived: &crate::mdderive::Derived) -> Extracted {
    let mut found = Extracted::default();
    for reference in &derived.refs {
        let kind = match reference.kind {
            crate::mdderive::RefKind::Ticket => "TICKET",
            crate::mdderive::RefKind::Doc => "DOC",
            crate::mdderive::RefKind::Record => "DATABASE_RECORD",
        };
        found.targets.insert((kind.to_string(), reference.id));
    }
    for mention in &derived.mentions {
        found.targets.insert(("USER".to_string(), mention.user_id));
    }
    found.files = derived.files.clone();
    found
}

/// Replaces the derived reference rows and the file attachments of a page from freshly extracted
/// content. Returns whether the reference rows differ from before.
pub(crate) async fn replace_references(
    conn: &mut PgConnection,
    page_id: Uuid,
    found: &Extracted,
    attached_by: Option<Uuid>,
) -> Result<bool, CoreError> {
    let before: BTreeSet<(String, Uuid)> =
        sqlx::query("SELECT target_kind,target_id FROM penfii.doc_page_targets WHERE page_id=$1")
            .bind(page_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|r| Ok((r.try_get("target_kind")?, r.try_get("target_id")?)))
            .collect::<Result<_, sqlx::Error>>()?;
    let changed = before != found.targets;
    if changed {
        sqlx::query("DELETE FROM penfii.doc_page_targets WHERE page_id=$1")
            .bind(page_id)
            .execute(&mut *conn)
            .await?;
        for (kind, id) in &found.targets {
            sqlx::query("INSERT INTO penfii.doc_page_targets(page_id,target_kind,target_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(page_id)
                .bind(kind)
                .bind(id)
                .execute(&mut *conn)
                .await?;
        }
    }
    // Links to a Doc inside the app are not reference rows; the backreference index reads the stored text itself.
    backrefs::refresh_source(&mut *conn, "DOC", page_id).await?;
    let files: Vec<Uuid> = found.files.iter().copied().collect();
    for file in &files {
        sqlx::query(
            "INSERT INTO penfii.doc_page_files(page_id,file_id,attached_by) VALUES($1,$2,$3)
             ON CONFLICT (page_id,file_id) DO UPDATE SET unreferenced_since = NULL",
        )
        .bind(page_id)
        .bind(file)
        .bind(attached_by)
        .execute(&mut *conn)
        .await?;
    }
    Ok(changed)
}

/// Sets the Project of the tree that starts at `page_id`. Only the root of a tree can change Project, and it takes
/// every page below it along, so a tree never mixes Projects. A page under a parent can only be given the Project
/// its parent has (nothing changes); to put it elsewhere, move it to the top level first or move the whole tree.
/// A tree that already mixes Projects (from before this rule) is left as it is: it is repaired with
/// [`recovery::repair_project_conflict`], never overwritten here. The person must manage every page of the tree, so
/// a page they cannot manage or cannot read stops the change, and the answer does not say which. Returns the ids
/// of the pages below the root that changed.
async fn set_tree_project(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    page_id: Uuid,
    project: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    let row = sqlx::query("SELECT parent_id, project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *conn)
        .await?;
    let parent: Option<Uuid> = row.try_get("parent_id")?;
    let current: Option<Uuid> = row.try_get("project_id")?;
    if let Some(parent) = parent {
        let parent_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
                .bind(parent)
                .fetch_one(&mut *conn)
                .await?;
        if parent_project != project {
            return Err(project_mismatch());
        }
        return Ok(Vec::new());
    }
    if current == project {
        return Ok(Vec::new());
    }
    retarget_subtree(conn, actor, workspace, page_id, current, project).await
}

/// The part of a Project change that takes a root's whole tree along (see [`set_tree_project`]): the lock, the
/// check that the tree does not already mix Projects, the rights on every page of it and the update.
async fn retarget_subtree(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    page_id: Uuid,
    current: Option<Uuid>,
    project: Option<Uuid>,
) -> Result<Vec<Uuid>, CoreError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
        .bind(workspace)
        .execute(&mut *conn)
        .await?;
    let below: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE down AS (
           SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
           UNION ALL
           SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
         ) SELECT d.id FROM down d JOIN penfii.doc_pages p ON p.id = d.id
           WHERE p.project_id IS DISTINCT FROM $2",
    )
    .bind(page_id)
    .bind(current)
    .fetch_all(&mut *conn)
    .await?;
    if !below.is_empty() {
        return Err(CoreError::rule(
            "doc_project_tree_mixed",
            "pages below this page belong to another Project; repair the tree first",
        ));
    }
    let all: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE down AS (
           SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
           UNION ALL
           SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
         ) SELECT id FROM down",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    let rights = visibility::doc_rights(conn, actor, &all).await?;
    if all
        .iter()
        .any(|id| !rights.get(id).is_some_and(|r| r.manage))
    {
        return Err(CoreError::forbidden(
            "you cannot move every page below this page to a Project",
        ));
    }
    sqlx::query(
        "UPDATE penfii.doc_pages SET project_id=$2, updated_at=now() WHERE id=$1 OR id = ANY($3)",
    )
    .bind(page_id)
    .bind(project)
    .bind(&all)
    .execute(&mut *conn)
    .await?;
    let mut changed = all.clone();
    changed.push(page_id);
    drop_stale_doc_pins(conn, &changed).await?;
    Ok(all)
}

pub async fn patch(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    title: Option<String>,
    project_id: Option<Option<Uuid>>,
    full_width: Option<bool>,
) -> Result<Value, CoreError> {
    let title = title.map(|t| clean_title(&t)).transpose()?;
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    if title.is_some() && !rights.edit {
        return Err(CoreError::forbidden("you cannot rename this page"));
    }
    if full_width.is_some() && !rights.edit {
        return Err(CoreError::forbidden(
            "you cannot change the layout of this page",
        ));
    }
    // The layout is a setting of the page, not part of what is saved: it moves neither `revision_no`
    // nor `updated_at` and writes no Version, so a draft that is being saved against the current
    // revision is not turned into a conflict by it, and "last edited" stays true. Its event only
    // tells open pages to read it again (`docs::live`); search ignores it.
    if let Some(full_width) = full_width {
        let changed = sqlx::query(
            "UPDATE penfii.doc_pages SET full_width = $2 WHERE id = $1 AND full_width IS DISTINCT FROM $2",
        )
        .bind(page_id)
        .bind(full_width)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed > 0 {
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    page_id,
                    None,
                    "doc.layout_changed",
                    actor,
                    json!({"fullWidth": full_width}),
                ),
            )
            .await?;
        }
    }
    if project_id.is_some() && !rights.manage {
        return Err(CoreError::forbidden(
            "you cannot move this page to a Project",
        ));
    }
    let mut moved_with: Vec<Uuid> = Vec::new();
    if let Some(project) = project_id {
        check_project(&mut tx, workspace, project).await?;
        if let Some(project) = project {
            access::require_project_participant(&mut tx, project, actor).await?;
        }
        moved_with = set_tree_project(&mut tx, actor, workspace, page_id, project).await?;
    }
    if let Some(title) = title {
        let version: i64 = sqlx::query_scalar(
            "UPDATE penfii.doc_pages SET title=$2, revision_no=revision_no+1, updated_by=$3, updated_at=now()
             WHERE id=$1 AND title IS DISTINCT FROM $2 RETURNING revision_no",
        )
        .bind(page_id)
        .bind(&title)
        .bind(actor)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(0);
        if version > 0 {
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    page_id,
                    Some(version),
                    "doc.updated",
                    actor,
                    json!({"source": "title", "editorIds": [actor]}),
                ),
            )
            .await?;
        }
    } else if project_id.is_some() {
        // A Project change moves the page between filters; the document's project field follows.
        for id in std::iter::once(page_id).chain(moved_with) {
            let version: i64 =
                sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            events::emit(
                &mut tx,
                emit_doc(
                    workspace,
                    id,
                    Some(version),
                    "doc.updated",
                    actor,
                    json!({"source": "project", "editorIds": [actor]}),
                ),
            )
            .await?;
        }
    }
    let page = load_page(&mut tx, page_id).await?;
    let value = page_json(&mut tx, actor, page).await?;
    tx.commit().await?;
    Ok(value)
}

/// Where a page is going: under `parent_id` (none: the top level) before `before_id`, and, when `project` is given
/// (`Some(None)` is "no Project"), in that Project. Leaving `project` out keeps the page's own.
#[derive(Debug, Clone, Copy, Default)]
pub struct Placement {
    pub parent_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    pub project: Option<Option<Uuid>>,
}

/// What a move did, or would do.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePlan {
    /// The page and everything below it.
    pub pages: i64,
    pub from_project_id: Option<Uuid>,
    pub to_project_id: Option<Uuid>,
    pub changes_project: bool,
    pub new_parent_id: Option<Uuid>,
}

pub async fn move_page(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    parent_id: Option<Uuid>,
    before_id: Option<Uuid>,
) -> Result<(), CoreError> {
    move_to(
        pool,
        actor,
        page_id,
        Placement {
            parent_id,
            before_id,
            project: None,
        },
    )
    .await
    .map(|_| ())
}

/// Moves a page, and with it the Project of its tree when `placement.project` says so, in one transaction: the
/// tree is whole before and after, and a failure changes nothing. The right to move (edit) and the right to change
/// the Project (manage on every page of the tree, and a part in the new Project) are both asked for, as before.
/// Sharing is not touched.
pub async fn move_to(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = move_in(&mut tx, actor, page_id, placement).await?;
    tx.commit().await?;
    Ok(plan)
}

/// The same move, run and rolled back: what [`move_to`] would do, or the rule that would stop it, with nothing
/// changed and no event written. The confirmation of the web app and the move itself cannot disagree.
pub async fn preview_move(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = move_in(&mut tx, actor, page_id, placement).await;
    tx.rollback().await?;
    plan
}

async fn move_in(
    tx: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    placement: Placement,
) -> Result<MovePlan, CoreError> {
    let Placement {
        parent_id,
        before_id,
        project,
    } = placement;
    let Some(workspace) = sqlx::query_scalar::<_, Uuid>(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        // A page in the trash is not moved: a reader is told so, anyone else gets not found.
        return Err(trash::write_refusal(tx, actor, page_id).await?);
    };
    // One tree edit at a time per Workspace: two moves that are fine alone could close a loop.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
        .bind(workspace)
        .execute(&mut *tx)
        .await?;
    let (_, rights) = lock_readable(&mut *tx, actor, page_id).await?;
    if !rights.edit {
        return Err(CoreError::forbidden("you cannot move this page"));
    }
    let row = sqlx::query("SELECT parent_id, project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    let old_parent: Option<Uuid> = row.try_get("parent_id")?;
    let current_project: Option<Uuid> = row.try_get("project_id")?;
    let target_project = project.unwrap_or(current_project);
    let changes_project = target_project != current_project;
    if changes_project {
        if !rights.manage {
            return Err(CoreError::forbidden(
                "you cannot move this page to a Project",
            ));
        }
        check_project(&mut *tx, workspace, target_project).await?;
        if let Some(target) = target_project {
            access::require_project_participant(&mut *tx, target, actor).await?;
        }
    }
    if let Some(target) = parent_id {
        let target_workspace: Option<Uuid> = sqlx::query_scalar(
            "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
        )
        .bind(target)
        .fetch_optional(&mut *tx)
        .await?;
        let target_rights = rights_of(&mut *tx, actor, target).await?;
        if target_workspace != Some(workspace) || !target_rights.read || !target_rights.edit {
            return Err(CoreError::rule(
                "doc_parent_invalid",
                "the new parent page is not available",
            ));
        }
        // The new parent has the Project the page will have.
        let parent_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
                .bind(target)
                .fetch_one(&mut *tx)
                .await?;
        if parent_project != target_project {
            return Err(project_mismatch());
        }
        // The new parent must not be the page itself or any page below it.
        let loops: bool = sqlx::query_scalar(
            "WITH RECURSIVE up AS (
               SELECT id, parent_id FROM penfii.doc_pages WHERE id=$1
               UNION ALL
               SELECT p.id, p.parent_id FROM penfii.doc_pages p JOIN up ON p.id = up.parent_id
             ) SELECT EXISTS(SELECT 1 FROM up WHERE id=$2)",
        )
        .bind(target)
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
        if loops {
            return Err(CoreError::rule(
                "doc_cycle",
                "a page cannot be moved into itself or its own subpage",
            ));
        }
    }
    let position = match before_id {
        Some(before) => {
            let row = sqlx::query(
                "SELECT position, parent_id FROM penfii.doc_pages WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
            )
            .bind(before)
            .bind(workspace)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| CoreError::validation("beforeId is not a page"))?;
            let sibling_parent: Option<Uuid> = row.try_get("parent_id")?;
            if sibling_parent != parent_id {
                return Err(CoreError::validation(
                    "beforeId is not under the new parent",
                ));
            }
            let position: i32 = row.try_get("position")?;
            sqlx::query(
                "UPDATE penfii.doc_pages SET position=position+1
                 WHERE workspace_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
                   AND position >= $3 AND id <> $4",
            )
            .bind(workspace)
            .bind(parent_id)
            .bind(position)
            .bind(page_id)
            .execute(&mut *tx)
            .await?;
            position
        }
        None => next_position(&mut *tx, workspace, parent_id).await?,
    };
    sqlx::query(
        "UPDATE penfii.doc_pages SET parent_id=$2, position=$3, updated_at=now() WHERE id=$1",
    )
    .bind(page_id)
    .bind(parent_id)
    .bind(position)
    .execute(&mut *tx)
    .await?;
    let below: Vec<Uuid> = if changes_project {
        // The page is in its new place; it and its tree take the new Project (every page below must be manageable and
        // none may already be in another Project).
        retarget_subtree(
            &mut *tx,
            actor,
            workspace,
            page_id,
            current_project,
            target_project,
        )
        .await?
    } else {
        sqlx::query_scalar(
            "WITH RECURSIVE down AS (
               SELECT id FROM penfii.doc_pages WHERE parent_id=$1 AND deleted_at IS NULL
               UNION ALL
               SELECT p.id FROM penfii.doc_pages p JOIN down ON p.parent_id = down.id WHERE p.deleted_at IS NULL
             ) SELECT id FROM down",
        )
        .bind(page_id)
        .fetch_all(&mut *tx)
        .await?
    };
    let mut facts = json!({"oldParentId": old_parent, "newParentId": parent_id});
    if changes_project {
        facts["oldProjectId"] = json!(current_project);
        facts["newProjectId"] = json!(target_project);
    }
    events::emit(
        &mut *tx,
        emit_doc(workspace, page_id, None, "doc.moved", actor, facts),
    )
    .await?;
    if changes_project {
        for id in std::iter::once(page_id).chain(below.iter().copied()) {
            let version: i64 =
                sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            events::emit(
                &mut *tx,
                emit_doc(
                    workspace,
                    id,
                    Some(version),
                    "doc.updated",
                    actor,
                    json!({"source": "project", "editorIds": [actor]}),
                ),
            )
            .await?;
        }
    }
    Ok(MovePlan {
        pages: 1 + below.len() as i64,
        from_project_id: current_project,
        to_project_id: target_project,
        changes_project,
        new_parent_id: parent_id,
    })
}

// ---------------------------------------------------------------------------------------------
// Visibility, participants, deletion
// ---------------------------------------------------------------------------------------------

async fn manager_count(conn: &mut PgConnection, page_id: Uuid) -> Result<i64, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_page_participants WHERE page_id=$1 AND access_role='MANAGER'",
    )
    .bind(page_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// A change of who may see a page: the share, the participant list, or both, each with what the caller read of it.
struct SharingChange {
    share: Option<(Share, Option<Share>)>,
    participants: Option<(Roles, Option<Roles>)>,
}

/// A participant list as a request carries it.
type Roles = Vec<(Uuid, String)>;

/// The one place the sharing of an existing page changes, for every caller.
///
/// A change that gives anyone more access (see [`visibility::share_gives_more`]) is made only when the caller says
/// what it read and that is still the current value: a list read before someone was taken off it would otherwise
/// put them back without anyone noticing. A change that only takes access away needs no read, so that revoking
/// always works; a request for what is already there does nothing, so that a retry after a lost answer succeeds.
///
/// The order is fixed: shape, page lock, the caller's rights, then the comparisons, and only then what depends on
/// the present state (members, Project, Team, a remaining manager), so that a stale request is a conflict and not
/// an error about its contents.
async fn change_sharing(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    change: SharingChange,
) -> Result<(), CoreError> {
    let share = match change.share {
        Some((wanted, expected)) => {
            check_visibility(&wanted.visibility)?;
            visibility::check_share_shape(
                &wanted.visibility,
                wanted.scope_project_id,
                wanted.scope_team_id,
            )?;
            Some((wanted, expected))
        }
        None => None,
    };
    let participants = match change.participants {
        Some((wanted, expected)) => Some((merge_participants(&wanted)?, expected)),
        None => None,
    };

    let (workspace, rights) = lock_readable(conn, actor, page_id).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(if share.is_some() {
            "you cannot change who can see this page"
        } else {
            "you cannot change the participants"
        }));
    }
    let row = sqlx::query(
        "SELECT visibility, scope_project_id, scope_team_id, created_by FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(page_id)
    .fetch_one(&mut *conn)
    .await?;
    let current = Share {
        visibility: row.try_get("visibility")?,
        scope_project_id: row.try_get("scope_project_id")?,
        scope_team_id: row.try_get("scope_team_id")?,
    };
    let creator: Uuid = row.try_get("created_by")?;
    let before: HashMap<Uuid, String> = sqlx::query(
        "SELECT user_id, access_role FROM penfii.doc_page_participants WHERE page_id=$1",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .map(|r| Ok((r.try_get("user_id")?, r.try_get("access_role")?)))
    .collect::<Result<_, sqlx::Error>>()?;

    let next = share
        .as_ref()
        .map_or_else(|| current.clone(), |(wanted, _)| wanted.clone());
    let after: HashMap<Uuid, String> = participants.as_ref().map_or_else(
        || before.clone(),
        |(wanted, _)| wanted.iter().cloned().collect(),
    );
    let share_changes = next != current;
    let list_changes = after != before;
    if !share_changes && !list_changes {
        return Ok(());
    }

    // The order of a list says nothing.
    let same_list = |read: &[(Uuid, String)]| {
        let read: BTreeSet<(Uuid, &str)> = read.iter().map(|(u, r)| (*u, r.as_str())).collect();
        read == before.iter().map(|(u, r)| (*u, r.as_str())).collect()
    };
    let expected_share = share.as_ref().and_then(|(_, expected)| expected.as_ref());
    let expected_list = participants
        .as_ref()
        .and_then(|(_, expected)| expected.as_deref());
    if expected_share.is_some_and(|read| *read != current)
        || expected_list.is_some_and(|read| !same_list(read))
    {
        return Err(CoreError::conflict(
            "version_conflict",
            "the sharing of this page changed since you read it; read it again before changing it",
        ));
    }
    // A request names what it read for the part it changes, so only a part without it is judged.
    let unread_share = share_changes && expected_share.is_none();
    let unread_list = list_changes && expected_list.is_none();
    if (unread_share && current.widens_to(&next))
        || ((unread_share || unread_list)
            && visibility::share_gives_more(
                conn,
                workspace,
                creator,
                (&current, &before),
                (&next, &after),
            )
            .await?)
    {
        return Err(CoreError::conflict(
            "version_conflict",
            if unread_share {
                "this change gives more people access: read the page (doc_get, GET /v1/docs/{id}) and send its visibility, scopeProjectId and scopeTeamId in `expected`"
            } else {
                "this change gives someone more access: read the participants of the page (doc_participants, GET /v1/docs/{id}/participants) and send them in `expectedParticipants`"
            },
        ));
    }

    if share_changes {
        visibility::check_share_scope(
            conn,
            actor,
            workspace,
            &next.visibility,
            next.scope_project_id,
            next.scope_team_id,
        )
        .await?;
    }
    if list_changes && let Some((wanted, _)) = &participants {
        require_members(conn, workspace, wanted).await?;
    }
    let has_manager = match &participants {
        Some(_) => after.values().any(|role| role == "MANAGER"),
        None => manager_count(conn, page_id).await? > 0,
    };
    if next.visibility != "WORKSPACE" && !has_manager {
        return Err(CoreError::rule(
            "doc_manager_required",
            "a page shared with a Project or with invited people needs at least one manager participant",
        ));
    }

    if share_changes {
        sqlx::query("UPDATE penfii.doc_pages SET visibility=$2, scope_project_id=$3, scope_team_id=$4, updated_at=now() WHERE id=$1")
            .bind(page_id)
            .bind(&next.visibility)
            .bind(next.scope_project_id)
            .bind(next.scope_team_id)
            .execute(&mut *conn)
            .await?;
        events::emit(
            conn,
            emit_doc(
                workspace,
                page_id,
                None,
                "doc.visibility_changed",
                actor,
                json!({"from": current.visibility, "to": next.visibility, "scopeProjectId": next.scope_project_id, "scopeTeamId": next.scope_team_id}),
            ),
        )
        .await?;
    }
    if list_changes && let Some((wanted, _)) = &participants {
        sqlx::query("DELETE FROM penfii.doc_page_participants WHERE page_id=$1")
            .bind(page_id)
            .execute(&mut *conn)
            .await?;
        for (user, role) in wanted {
            sqlx::query("INSERT INTO penfii.doc_page_participants(page_id,user_id,access_role) VALUES($1,$2,$3)")
                .bind(page_id)
                .bind(user)
                .bind(role)
                .execute(&mut *conn)
                .await?;
        }
        let added: Vec<Uuid> = after
            .keys()
            .filter(|u| !before.contains_key(u))
            .copied()
            .collect();
        let removed: Vec<Uuid> = before
            .keys()
            .filter(|u| !after.contains_key(u))
            .copied()
            .collect();
        events::emit(
            conn,
            emit_doc(
                workspace,
                page_id,
                None,
                "doc.participants_changed",
                actor,
                json!({"added": added, "removed": removed}),
            ),
        )
        .await?;
    }
    Ok(())
}

/// Changes the visibility and scope of a page. `expected` is what the caller read of them; see [`change_sharing`].
pub async fn set_visibility(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    share: Share,
    expected: Option<Share>,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let change = SharingChange {
        share: Some((share, expected)),
        participants: None,
    };
    change_sharing(&mut tx, actor, page_id, change).await?;
    // The person may have just closed the page to themselves; answer from the new state.
    let page = load_page(&mut tx, page_id).await?;
    let value = page_json(&mut tx, actor, page).await?;
    tx.commit().await?;
    Ok(value)
}

/// Changes visibility and participants together: both or neither, checked as the state they make together. The
/// caller says what it read of both. Nothing is answered, so a person who takes themselves off the page is told
/// nothing about it.
pub async fn set_access(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    share: Share,
    participants: Vec<(Uuid, String)>,
    expected_share: Share,
    expected_participants: Vec<(Uuid, String)>,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let change = SharingChange {
        share: Some((share, Some(expected_share))),
        participants: Some((participants, Some(expected_participants))),
    };
    change_sharing(&mut tx, actor, page_id, change).await?;
    tx.commit().await?;
    Ok(())
}

pub async fn participants(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    let rights = rights_of(&mut conn, actor, page_id).await?;
    if !rights.read {
        return Err(CoreError::NotFound);
    }
    list_participants(&mut conn, page_id).await
}

async fn list_participants(conn: &mut PgConnection, page_id: Uuid) -> Result<Value, CoreError> {
    let rows = sqlx::query(
        "SELECT pp.user_id, u.display_name, pp.access_role
         FROM penfii.doc_page_participants pp JOIN penfii.users u ON u.id = pp.user_id
         WHERE pp.page_id=$1 ORDER BY (pp.access_role='MANAGER') DESC, u.display_name, pp.user_id",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            Ok(json!({
                "userId": r.try_get::<Uuid, _>("user_id")?,
                "name": r.try_get::<String, _>("display_name")?,
                "role": r.try_get::<String, _>("access_role")?,
            }))
        })
        .collect::<Result<_, sqlx::Error>>()?;
    Ok(Value::Array(items))
}

/// Replaces the participant list. `expected` is the list the caller read; see [`change_sharing`].
pub async fn set_participants(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    participants: Vec<(Uuid, String)>,
    expected: Option<Vec<(Uuid, String)>>,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let change = SharingChange {
        share: None,
        participants: Some((participants, expected)),
    };
    change_sharing(&mut tx, actor, page_id, change).await?;
    let value = list_participants(&mut tx, page_id).await?;
    tx.commit().await?;
    Ok(value)
}

/// What moving a page to the trash does: the pages that go with it and the ones that stay. One rule for the confirmation
/// ([`trash_preview`]) and for the move itself ([`delete`]).
pub(super) struct TrashPlan {
    pub workspace: Uuid,
    /// The parent of the page: where a page that stays and hung below it goes up to.
    pub parent: Option<Uuid>,
    pub tree: Vec<(Uuid, Option<Uuid>)>,
    /// The page and every page below it that the person may manage, and that does not hang below one they may not.
    pub moving: Vec<Uuid>,
    /// Pages that stay: what the person may not manage and what hangs below it.
    pub kept: HashSet<Uuid>,
    pub rights: HashMap<Uuid, DocRights>,
}

impl TrashPlan {
    /// The pages that stay whose parent moves: they go up to the parent of the page.
    pub(super) fn lifted(&self) -> Vec<Uuid> {
        let moving: HashSet<Uuid> = self.moving.iter().copied().collect();
        self.tree
            .iter()
            .filter(|(id, parent_of)| {
                self.kept.contains(id) && parent_of.is_some_and(|p| moving.contains(&p))
            })
            .map(|(id, _)| *id)
            .collect()
    }
}

/// Works out what moving the page to the trash does. With `lock` it takes the Workspace's tree lock and the rows of the
/// subtree (the move itself); without it only reads (the confirmation).
pub(super) async fn plan_trash(
    tx: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    lock: bool,
) -> Result<TrashPlan, CoreError> {
    let workspace: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let rights = if lock {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
            .bind(workspace)
            .execute(&mut *tx)
            .await?;
        lock_readable(&mut *tx, actor, page_id).await?.1
    } else {
        let rights = rights_of(&mut *tx, actor, page_id).await?;
        if !rights.read {
            return Err(CoreError::NotFound);
        }
        rights
    };
    if !rights.manage {
        return Err(CoreError::forbidden("you cannot delete this page"));
    }
    let parent: Option<Uuid> =
        sqlx::query_scalar("SELECT parent_id FROM penfii.doc_pages WHERE id=$1")
            .bind(page_id)
            .fetch_one(&mut *tx)
            .await?;
    let mut tree: Vec<(Uuid, Option<Uuid>)> = sqlx::query(
        "WITH RECURSIVE sub AS (
           SELECT id, parent_id FROM penfii.doc_pages WHERE id=$1
           UNION ALL
           SELECT p.id, p.parent_id FROM penfii.doc_pages p JOIN sub ON p.parent_id = sub.id
           WHERE p.deleted_at IS NULL
         ) SELECT id, parent_id FROM sub",
    )
    .bind(page_id)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|r| Ok((r.try_get("id")?, r.try_get("parent_id")?)))
    .collect::<Result<_, sqlx::Error>>()?;
    let ids: Vec<Uuid> = tree.iter().map(|(id, _)| *id).collect();
    if lock {
        // Lock the whole subtree so a concurrent materialization or edit sees it settled.
        sqlx::query("SELECT id FROM penfii.doc_pages WHERE id = ANY($1) ORDER BY id FOR UPDATE")
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await?;
    }
    let rights_all = visibility::doc_rights(&mut *tx, actor, &ids).await?;
    // Keep what the person may not manage, together with what hangs below it.
    let mut kept: HashSet<Uuid> = HashSet::new();
    loop {
        let before = kept.len();
        for (id, parent_of) in &tree {
            if *id == page_id {
                continue;
            }
            let manageable = rights_all.get(id).is_some_and(|r| r.manage);
            let under_kept = parent_of.is_some_and(|p| kept.contains(&p));
            if !manageable || under_kept {
                kept.insert(*id);
            }
        }
        if kept.len() == before {
            break;
        }
    }
    tree.sort_by_key(|(id, _)| *id);
    let moving = tree
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| !kept.contains(id))
        .collect();
    Ok(TrashPlan {
        workspace,
        parent,
        tree,
        moving,
        kept,
        rights: rights_all,
    })
}

/// What the confirmation of "move to trash" shows, read without changing anything: how many pages below this one go
/// with it, and how many that the person can read stay and go up one level. Pages the person cannot read are not
/// counted and not named (they go up as well).
pub async fn trash_preview(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = plan_trash(&mut tx, actor, page_id, false).await?;
    tx.rollback().await?;
    let moves_up = plan
        .lifted()
        .iter()
        .filter(|id| plan.rights.get(id).is_some_and(|r| r.read))
        .count();
    Ok(json!({
        "descendants": plan.moving.len().saturating_sub(1),
        "movesUp": moves_up,
    }))
}

/// Moves a page and the pages below it that the person may manage to the trash, in one transaction. The pages are not
/// erased: they keep their text, Versions, comments, files and place, are hidden from the tree, search and links, and
/// can be restored (as one subtree) or erased by a manager. A page below it that the person may not manage (a
/// restricted page they were never given) does not go to the trash and is not revealed: it moves up to the page's parent.
/// Returns every page that went to the trash so rooms can be closed.
pub async fn delete(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Vec<Uuid>, CoreError> {
    let mut tx = pool.begin().await?;
    let plan = plan_trash(&mut tx, actor, page_id, true).await?;
    // Pages kept whose parent goes to the trash move up to the parent of the page.
    for id in plan.lifted() {
        sqlx::query("UPDATE penfii.doc_pages SET parent_id=$2, updated_at=now() WHERE id=$1")
            .bind(id)
            .bind(plan.parent)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET deleted_at=now(), updated_at=now(), trashed_by=$2, trash_batch_id=$3
         WHERE id = ANY($1)",
    )
    .bind(&plan.moving)
    .bind(actor)
    .bind(Uuid::new_v4())
    .execute(&mut *tx)
    .await?;
    drop_stale_doc_pins(&mut tx, &plan.moving).await?;
    for id in &plan.moving {
        events::emit(
            &mut tx,
            emit_doc(plan.workspace, *id, None, "doc.deleted", actor, json!({})),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(plan.moving)
}

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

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
    if !rights_of(&mut conn, actor, page_id).await?.read {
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
    .fetch_all(&mut *conn)
    .await?;
    let more = rows.len() as i64 > limit;
    let mut items = Vec::new();
    let mut last: Option<(DateTime<Utc>, Uuid)> = None;
    let ids: Vec<Uuid> = rows
        .iter()
        .take(limit as usize)
        .map(|row| row.try_get("id"))
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let mut attachments = comment_attachments(&mut conn, &ids).await?;
    for row in rows.iter().take(limit as usize) {
        last = Some((row.try_get("created_at")?, row.try_get("id")?));
        let mut item = comment_json(&mut conn, actor, row).await?;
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
    store: Option<&crate::files::ObjectStore>,
    actor: Uuid,
    page_id: Uuid,
    comment_id: Uuid,
) -> Result<(), CoreError> {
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
    sqlx::query("UPDATE penfii.doc_comments SET deleted_at=now(), updated_at=now() WHERE id=$1")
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
    let _keys = crate::files::retire(&mut tx, &files).await?;
    let _ = store;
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
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------------------

pub async fn list_templates(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let rows = sqlx::query(
        "SELECT id, name, created_by, version FROM penfii.doc_templates
         WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY created_at, id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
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
    access::require_member(&mut conn, workspace_id, actor).await?;
    let row = sqlx::query(
        "SELECT id, name, content_md, created_by, version FROM penfii.doc_templates
         WHERE id=$1 AND workspace_id=$2 AND deleted_at IS NULL",
    )
    .bind(template_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    template_json(&mut conn, actor, &row).await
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
    sqlx::query("UPDATE penfii.doc_templates SET deleted_at=now() WHERE id=$1")
        .bind(template_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------------------------

/// Called by the editor right after an upload so collaborators can fetch the file before the next
/// materialization lists it (T43). The file must be the author's own finished upload in this
/// Workspace and not attached to a message.
pub async fn attach_file(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    file_id: Uuid,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    if !rights.edit {
        return Err(CoreError::forbidden("you cannot edit this page"));
    }
    let file = sqlx::query(
        "SELECT workspace_id, created_by FROM penfii.files WHERE id=$1 AND state='AVAILABLE' AND deleted_at IS NULL",
    )
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    if file.try_get::<Uuid, _>("workspace_id")? != workspace
        || file.try_get::<Uuid, _>("created_by")? != actor
    {
        return Err(CoreError::NotFound);
    }
    let on_message = crate::files::bound_outside_docs(&mut tx, file_id).await?;
    if on_message {
        return Err(CoreError::NotFound);
    }
    // A file already on pages is read through them: one the uploader may no longer read (taken off a RESTRICTED Doc)
    // is not put on another page, where it would open again for them and that page's readers.
    let on_pages: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.doc_page_files WHERE file_id=$1)")
            .bind(file_id)
            .fetch_one(&mut *tx)
            .await?;
    if on_pages
        && !crate::visibility::files(&mut tx, actor, &[file_id])
            .await?
            .contains(&file_id)
    {
        return Err(CoreError::NotFound);
    }
    sqlx::query(
        "INSERT INTO penfii.doc_page_files(page_id,file_id,attached_by) VALUES($1,$2,$3)
         ON CONFLICT (page_id,file_id) DO UPDATE SET unreferenced_since = NULL",
    )
    .bind(page_id)
    .bind(file_id)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------------------------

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
    access::require_member(&mut conn, workspace_id, actor).await?;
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
    let readable = visibility::tickets(&mut conn, actor, &tickets).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.iter().copied().collect();
        for row in sqlx::query(
            "SELECT t.id, t.public_key, t.title, t.project_id, p.name AS project_name, t.archived_at IS NOT NULL AS archived
             FROM penfii.tickets t JOIN penfii.projects p ON p.id=t.project_id
             WHERE t.id = ANY($1) AND t.workspace_id=$2 AND t.trashed_at IS NULL AND t.purged_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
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
    let readable = visibility::docs(&mut conn, actor, &docs).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.iter().copied().collect();
        for row in sqlx::query(
            "SELECT id, title FROM penfii.doc_pages WHERE id = ANY($1) AND workspace_id=$2 AND deleted_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(("DOC".into(), id), json!({"title": row.try_get::<String, _>("title")?}));
        }
    }
    // A page in the trash is named, and marked, only for a person who could read it; for anyone else it is as
    // unavailable as a page that never was.
    let trashed_readable: Vec<Uuid> = visibility::trashed_doc_rights(&mut conn, actor, &docs)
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
        .fetch_all(&mut *conn)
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
        .fetch_all(&mut *conn)
        .await?
        {
            let id: Uuid = row.try_get("id")?;
            found.insert(("USER".into(), id), json!({"title": row.try_get::<String, _>("display_name")?}));
        }
    }
    let files = ids_of("FILE");
    let readable = visibility::files(&mut conn, actor, &files).await?;
    if !readable.is_empty() {
        let ids: Vec<Uuid> = readable.into_iter().collect();
        for row in sqlx::query(
            "SELECT id, filename, byte_size, detected_mime FROM penfii.files
             WHERE id = ANY($1) AND workspace_id=$2 AND state='AVAILABLE' AND deleted_at IS NULL",
        )
        .bind(&ids)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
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
