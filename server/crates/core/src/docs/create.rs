use super::{
    check_project, check_visibility, clean_participants, emit_doc, extracted_of, get, load_page,
    next_position, page_json, project_mismatch, replace_references, rights_of,
};
use crate::access;
use crate::error::CoreError;
use crate::events;
use crate::knowledge::KnowledgeConfig;
use crate::restricted;
use crate::visibility;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

const MAX_TITLE_CHARS: usize = 200;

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

pub(super) fn clean_title(title: &str) -> Result<String, CoreError> {
    let title = title.trim();
    if title.is_empty() {
        return Err(CoreError::validation("title is required"));
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return Err(CoreError::validation("title is too long"));
    }
    Ok(title.to_owned())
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
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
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
             UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1
             UNION SELECT f.file_id FROM penfii.doc_record_files f
                   JOIN penfii.live_doc_records r ON r.id = f.record_id WHERE r.page_id=$1",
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
        // Locked first: a message being deleted retires its files, and the check below must see that (PFI-266).
        sqlx::query("SELECT id FROM penfii.files WHERE id = ANY($1) ORDER BY id FOR SHARE")
            .bind(&wanted)
            .execute(&mut *tx)
            .await?;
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
    super::records::started(&mut tx, id).await?;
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
