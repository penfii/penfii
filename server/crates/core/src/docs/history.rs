//! Saving a page and its Versions.
//!
//! Two things are kept apart. The *saved document* is `doc_pages` (content, title, `revision_no`);
//! a Save replaces it and bumps `revision_no`, the token Save and rename compare. A *Version* is a
//! row of `doc_versions`, written only when a person chooses Create Version; it freezes the saved
//! document at that moment and is never changed afterwards. `version_no` counts Versions and has
//! nothing to do with `revision_no`. A Version is restored by [`restore_version`]: one revision-checked
//! operation on its stored text, so references the person cannot read survive the restore.

use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::{
    DocRights, clean_title, emit_doc, load_page, load_page_in, lock_readable, page_json, time,
};
use crate::error::CoreError;
use crate::events;
use crate::knowledge::KnowledgeConfig;
use crate::restricted::{self, Body};

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 200;

fn conflict(current_revision: i64) -> CoreError {
    CoreError::stale(
        "version_conflict",
        "the page was saved by someone else since you opened it",
        "currentRevision",
        current_revision,
    )
}

fn require_edit(rights: DocRights) -> Result<(), CoreError> {
    if rights.edit {
        Ok(())
    } else {
        Err(CoreError::forbidden("you cannot edit this page"))
    }
}

/// Replaces the saved document with the person's draft. The draft is the whole title and content;
/// nothing is merged. `expected_revision` is the `revisionNo` the draft started from.
pub async fn save(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    title: &str,
    candidate: &str,
) -> Result<Value, CoreError> {
    save_source(
        pool,
        config,
        actor,
        page_id,
        expected_revision,
        clean_title(title)?,
        candidate,
    )
    .await
}

/// Restores a frozen Version as a new revision of the page: the one operation behind the web app's Restore,
/// `POST /v1/docs/{id}/versions/{n}/restore` and `doc_version_restore`.
///
/// * Authority and conflict are those of a save: a person who cannot read the page gets `not_found`, one who cannot edit
///   it `forbidden`, a stale `expected_revision` is `version_conflict`. All of it is decided under the page lock, at the
///   time of the restore, whatever the person could read when they looked at the Version.
/// * The Version's own stored text is restored, never a projection a client made of it. References the restorer cannot
///   read (hidden, or gone: they cannot tell which) stay exactly as stored and are not shown; the answer is the viewer
///   projection of the new revision, so it holds fresh placeholders and no id, title, count or "dropped" figure of them.
/// * What the restore overwrites is kept: if the saved page equals no Version yet, it is frozen as the next Version first
///   (`keptVersionNo` in the answer), so the page's current hidden references and its unsaved-as-Version text stay in
///   History. Versions themselves are never changed. A Version equal to the saved page changes nothing.
/// * No new read path: a file the Version names that the restorer cannot read, and that the page does not already carry,
///   is not attached to the page (the link stays in the text).
/// * Effects: the page write of a save (hash, derived reference, target, back-reference and file rows, orphan-file
///   grace), the `doc.updated` event (`source: restore`, so search and live pages refresh), and an audit entry
///   `doc.version_restored` with numbers only.
pub async fn restore_version(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    version_no: i32,
) -> Result<Value, CoreError> {
    restore(
        pool,
        config,
        actor,
        page_id,
        expected_revision,
        Source::Version(version_no),
    )
    .await
}

/// Restores an automatic record (PFI-355): [`restore_version`] with the record's stored title and text, and the same
/// rights, conflicts, kept Version and audit. The answer names `restoredRecordId`.
pub async fn restore_record(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    record_id: Uuid,
) -> Result<Value, CoreError> {
    restore(
        pool,
        config,
        actor,
        page_id,
        expected_revision,
        Source::Record(record_id),
    )
    .await
}

#[derive(Clone, Copy)]
enum Source {
    Version(i32),
    Record(Uuid),
}

async fn restore(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    source: Source,
) -> Result<Value, CoreError> {
    let max = usize::try_from(config.doc_max_content_bytes).unwrap_or(usize::MAX);
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    require_edit(rights)?;
    let current = sqlx::query(
        "SELECT title, content_hash, content_md, revision_no FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(page_id)
    .fetch_one(&mut *tx)
    .await?;
    let old_title: String = current.try_get("title")?;
    let old_hash: String = current.try_get("content_hash")?;
    let revision: i64 = current.try_get("revision_no")?;
    if revision != expected_revision {
        return Err(conflict(revision));
    }
    let stored: Option<(String, String)> = match source {
        Source::Version(version_no) => sqlx::query_as(
            "SELECT title, content_md FROM penfii.doc_versions WHERE page_id=$1 AND version_no=$2",
        )
        .bind(page_id)
        .bind(version_no)
        .fetch_optional(&mut *tx)
        .await?,
        Source::Record(record_id) => {
            sqlx::query_as(
                "SELECT title, content_md FROM penfii.live_doc_records WHERE page_id=$1 AND id=$2",
            )
            .bind(page_id)
            .bind(record_id)
            .fetch_optional(&mut *tx)
            .await?
        }
    };
    let (title, candidate) = stored.ok_or(CoreError::NotFound)?;
    let (restored_key, restored, action) = match source {
        Source::Version(number) => ("restoredVersionNo", json!(number), "doc.version_restored"),
        Source::Record(id) => ("restoredRecordId", json!(id), "doc.record_restored"),
    };
    let checked = crate::mdbody::check(
        &candidate,
        crate::mdbody::Rules {
            max_bytes: max,
            allow_blank: true,
        },
    )?;
    let hash = crate::markdown_migration::sha256_hex(&checked.text);
    let mut kept: Option<i32> = None;
    if hash != old_hash || title != old_title {
        // A file may be named only if it is attached to this page or kept by a Version of it.
        let attached: std::collections::HashSet<Uuid> = sqlx::query_scalar(
            "SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1
             UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1
             UNION SELECT f.file_id FROM penfii.doc_record_files f
                   JOIN penfii.live_doc_records r ON r.id = f.record_id WHERE r.page_id=$1",
        )
        .bind(page_id)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect();
        if checked.derived.files.iter().any(|f| !attached.contains(f)) {
            return Err(CoreError::rule(
                "file_unusable",
                "the content names a file that is not attached to this page",
            ));
        }
        kept = freeze_if_new(&mut tx, workspace, actor, page_id, &old_title, &old_hash).await?;
        // The Version holds what goes, so no record is made; the run of saves is the restorer's now.
        super::records::before_change(&mut tx, page_id, actor, false).await?;
        let mut found = super::extracted_of(&checked.derived);
        // No new read path: a file reaches the page's readers through the page's own attachment row. The ones the page
        // already carries are re-marked as used; any other is attached only if the restorer may read it.
        let carried: std::collections::HashSet<Uuid> =
            sqlx::query_scalar("SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1")
                .bind(page_id)
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect();
        let others: Vec<Uuid> = found
            .files
            .iter()
            .copied()
            .filter(|file| !carried.contains(file))
            .collect();
        let usable = crate::visibility::files(&mut tx, actor, &others).await?;
        found
            .files
            .retain(|file| carried.contains(file) || usable.contains(file));
        let new_revision: i64 = sqlx::query_scalar(
            "UPDATE penfii.doc_pages
             SET content_md=$2, content_hash=$3, title=$4,
                 revision_no=revision_no+1, materialized_at=now(), updated_at=now(), updated_by=$5
             WHERE id=$1 RETURNING revision_no",
        )
        .bind(page_id)
        .bind(&checked.text)
        .bind(&hash)
        .bind(&title)
        .bind(actor)
        .fetch_one(&mut *tx)
        .await?;
        let mut facts = json!({"source": "restore", "editorIds": [actor], "keptVersionNo": kept});
        facts[restored_key] = restored.clone();
        let mut detail = json!({"fromRevisionNo": revision, "toRevisionNo": new_revision, "keptVersionNo": kept});
        let detail_key = match source {
            Source::Version(_) => "versionNo",
            Source::Record(_) => "recordId",
        };
        detail[detail_key] = restored.clone();
        super::write::finish_write(
            &mut tx,
            config,
            page_id,
            workspace,
            revision,
            &found,
            Some(actor),
            saved_facts(facts, title != old_title),
        )
        .await?;
        crate::audit::audit(
            &mut tx,
            workspace,
            Some(actor),
            action,
            "DOC",
            page_id,
            detail,
        )
        .await?;
    }
    let page = load_page(&mut tx, page_id).await?;
    let mut value = page_json(&mut tx, actor, page).await?;
    value[restored_key] = restored;
    value["keptVersionNo"] = json!(kept);
    tx.commit().await?;
    Ok(value)
}

/// Freezes the saved page as the next Version unless a Version already holds exactly this title and text. Returns the
/// number of the Version it made.
async fn freeze_if_new(
    tx: &mut sqlx::PgConnection,
    workspace: Uuid,
    actor: Uuid,
    page_id: Uuid,
    title: &str,
    hash: &str,
) -> Result<Option<i32>, CoreError> {
    let held: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.doc_versions WHERE page_id=$1 AND content_hash=$2 AND title=$3)",
    )
    .bind(page_id)
    .bind(hash)
    .bind(title)
    .fetch_one(&mut *tx)
    .await?;
    if held {
        return Ok(None);
    }
    let next: i32 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(version_no), 0) + 1 FROM penfii.doc_versions WHERE page_id=$1",
    )
    .bind(page_id)
    .fetch_one(&mut *tx)
    .await?;
    let revision: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO penfii.doc_versions(page_id,version_no,title,content_hash,source_revision_no,created_by,content_md,via,origin)
         SELECT id,$2,title,content_hash,revision_no,$3,content_md,$4,'beforeRestore'
         FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(page_id)
    .bind(next)
    .bind(actor)
    .bind(crate::origin::via())
    .execute(&mut *tx)
    .await?;
    // The files the Version names stay with the page while the Version exists.
    let text: String = sqlx::query_scalar("SELECT content_md FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    for file in &crate::mdderive::derive(&text).files {
        sqlx::query(
            "INSERT INTO penfii.doc_version_files(page_id,version_no,file_id) VALUES($1,$2,$3)
             ON CONFLICT DO NOTHING",
        )
        .bind(page_id)
        .bind(next)
        .bind(file)
        .execute(&mut *tx)
        .await?;
    }
    events::emit(
        &mut *tx,
        emit_doc(
            workspace,
            page_id,
            Some(revision),
            "doc.version_created",
            actor,
            json!({"versionNo": next, "automatic": true}),
        ),
    )
    .await?;
    Ok(Some(next))
}

async fn save_source(
    pool: &PgPool,
    config: &KnowledgeConfig,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    title: String,
    candidate: &str,
) -> Result<Value, CoreError> {
    let max = usize::try_from(config.doc_max_content_bytes).unwrap_or(usize::MAX);
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    require_edit(rights)?;
    let current = sqlx::query(
        "SELECT title, content_hash, content_md, revision_no FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(page_id)
    .fetch_one(&mut *tx)
    .await?;
    let old_title: String = current.try_get("title")?;
    let old_hash: String = current.try_get("content_hash")?;
    let revision: i64 = current.try_get("revision_no")?;
    if revision != expected_revision {
        return Err(conflict(revision));
    }

    // A file may be named only if it was attached to this page on purpose (upload + attach) or is
    // kept by a Version of it (a Restore can bring such a file back).
    let attached: std::collections::HashSet<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1
             UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1
             UNION SELECT f.file_id FROM penfii.doc_record_files f
                   JOIN penfii.live_doc_records r ON r.id = f.record_id WHERE r.page_id=$1",
    )
    .bind(page_id)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    let stored: String = current.try_get("content_md")?;
    let candidate = restricted::restore(
        &mut tx,
        actor,
        Some((Body::new("doc", page_id, revision), &stored)),
        candidate,
    )
    .await?;
    let checked = crate::mdbody::check(
        &candidate,
        crate::mdbody::Rules {
            max_bytes: max,
            allow_blank: true,
        },
    )?;
    // A file may be named only if it was attached to this page on purpose (or a Version keeps it): a reference to any
    // other file is refused and never dropped silently (CONTRACT 3).
    if checked.derived.files.iter().any(|f| !attached.contains(f)) {
        return Err(CoreError::rule(
            "file_unusable",
            "the content names a file that is not attached to this page",
        ));
    }
    let found = super::extracted_of(&checked.derived);
    let hash = crate::markdown_migration::sha256_hex(&checked.text);
    if hash != old_hash || title != old_title {
        // Before the write, whose tidying may remove a file the old text names.
        super::records::before_change(&mut tx, page_id, actor, false).await?;
        let revision: i64 = sqlx::query_scalar(
            "UPDATE penfii.doc_pages
             SET content_md=$2, content_hash=$3, title=$4,
                 revision_no=revision_no+1, materialized_at=now(), updated_at=now(), updated_by=$5
             WHERE id=$1 RETURNING revision_no",
        )
        .bind(page_id)
        .bind(&checked.text)
        .bind(&hash)
        .bind(&title)
        .bind(actor)
        .fetch_one(&mut *tx)
        .await?;
        super::write::finish_write(
            &mut tx,
            config,
            page_id,
            workspace,
            revision,
            &found,
            Some(actor),
            saved_facts(
                json!({"source": "save", "editorIds": [actor]}),
                title != old_title,
            ),
        )
        .await?;
    }
    let page = load_page(&mut tx, page_id).await?;
    let value = page_json(&mut tx, actor, page).await?;
    tx.commit().await?;
    Ok(value)
}

/// Freezes the saved document as the next Version. Refused when the saved document equals the last
/// Version (title and content), so History holds no duplicates.
pub async fn create_version(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
) -> Result<Value, CoreError> {
    create_version_keyed(pool, actor, page_id, expected_revision, None).await
}

/// [`create_version`] with an optional idempotency key: a retry returns the Version that was made (without the
/// "unchanged" refusal the repeat would otherwise meet), the same key with another request is
/// `idempotency_conflict`. The receipt is written in the Version's transaction.
pub async fn create_version_keyed(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    expected_revision: i64,
    idempotency_key: Option<&str>,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let (workspace, rights) = lock_readable(&mut tx, actor, page_id).await?;
    require_edit(rights)?;
    if let Some(key) = idempotency_key
        && let Some(done) = crate::platform::replay::<Value>(
            &mut tx,
            workspace,
            actor,
            key,
            "doc.version_create",
            &json!({"pageId": page_id, "expectedRevision": expected_revision}),
        )
        .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    let page = load_page(&mut tx, page_id).await?;
    if page.revision_no != expected_revision {
        return Err(conflict(page.revision_no));
    }
    if page.title.trim().is_empty() {
        return Err(CoreError::rule(
            "doc_title_required",
            "give the page a title (Edit, then Save) before creating a Version",
        ));
    }
    let hash: String = sqlx::query_scalar("SELECT content_hash FROM penfii.doc_pages WHERE id=$1")
        .bind(page_id)
        .fetch_one(&mut *tx)
        .await?;
    let last = sqlx::query(
        "SELECT version_no, title, content_hash FROM penfii.doc_versions
         WHERE page_id=$1 ORDER BY version_no DESC LIMIT 1",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?;
    let next = match &last {
        Some(row) => {
            let same = row.try_get::<String, _>("content_hash")? == hash
                && row.try_get::<String, _>("title")? == page.title;
            if same {
                return Err(CoreError::rule(
                    "doc_version_unchanged",
                    "the saved page equals the latest Version",
                ));
            }
            row.try_get::<i32, _>("version_no")? + 1
        }
        None => 1,
    };
    sqlx::query(
        "INSERT INTO penfii.doc_versions(page_id,version_no,title,content_hash,source_revision_no,created_by,content_md,via,origin)
         SELECT id,$2,title,content_hash,revision_no,$3,content_md,$4,'manual'
         FROM penfii.doc_pages WHERE id=$1",
    )
    .bind(page_id)
    .bind(next)
    .bind(actor)
    .bind(crate::origin::via())
    .execute(&mut *tx)
    .await?;
    // The files the Version names stay with the page while the Version exists, so History can show
    // them and a Restore can bring them back after the page itself stopped using them.
    let found = crate::mdderive::derive(&page.content_md);
    for file in &found.files {
        sqlx::query(
            "INSERT INTO penfii.doc_version_files(page_id,version_no,file_id) VALUES($1,$2,$3)
             ON CONFLICT DO NOTHING",
        )
        .bind(page_id)
        .bind(next)
        .bind(file)
        .execute(&mut *tx)
        .await?;
    }
    events::emit(
        &mut tx,
        emit_doc(
            workspace,
            page_id,
            Some(page.revision_no),
            "doc.version_created",
            actor,
            json!({"versionNo": next}),
        ),
    )
    .await?;
    let value = version_json(&mut tx, actor, page_id, next, false).await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace, actor, key, 201, &value).await?;
    }
    tx.commit().await?;
    Ok(value)
}

async fn version_json(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    page_id: Uuid,
    version_no: i32,
    with_content: bool,
) -> Result<Value, CoreError> {
    let row = sqlx::query(
        "SELECT v.version_no, v.title, v.content_md, v.content_hash, v.source_revision_no, v.created_by,
                v.created_at, u.display_name, v.via, v.origin,
                (v.content_hash = p.content_hash AND v.title = p.title) AS is_current
         FROM penfii.doc_versions v
         JOIN penfii.doc_pages p ON p.id = v.page_id
         JOIN penfii.users u ON u.id = v.created_by
         WHERE v.page_id=$1 AND v.version_no=$2",
    )
    .bind(page_id)
    .bind(version_no)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    let mut value = version_row(&row)?;
    if with_content {
        let content = restricted::viewer_text(
            conn,
            actor,
            Body::new("doc_version", page_id, i64::from(version_no)),
            &row.try_get::<String, _>("content_md")?,
        )
        .await?;
        value["contentMd"] = json!(content);
    }
    add_via(conn, page_id, std::slice::from_mut(&mut value)).await?;
    Ok(value)
}

fn version_row(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    let mut value = json!({
        "versionNo": row.try_get::<i32, _>("version_no")?,
        "title": row.try_get::<String, _>("title")?,
        "sourceRevisionNo": row.try_get::<i64, _>("source_revision_no")?,
        "createdBy": row.try_get::<Uuid, _>("created_by")?,
        "createdByName": row.try_get::<String, _>("display_name")?,
        "createdAt": time(row.try_get("created_at")?),
        "isCurrent": row.try_get::<bool, _>("is_current")?,
        "via": row.try_get::<Option<String>, _>("via")?,
    });
    // Left out for a Version made before it was recorded.
    if let Some(origin) = row.try_get::<Option<String>, _>("origin")? {
        value["origin"] = json!(origin);
    }
    Ok(value)
}

/// Fills `via` (the AI app that made a Version) where the row holds none: the app of the call that made its
/// `doc.version_created` event, while that call is still logged.
async fn add_via(
    conn: &mut sqlx::PgConnection,
    page_id: Uuid,
    versions: &mut [Value],
) -> Result<(), CoreError> {
    let numbers: Vec<i64> = versions
        .iter()
        .filter(|v| v["via"].is_null())
        .filter_map(|v| v["versionNo"].as_i64())
        .collect();
    if numbers.is_empty() {
        return Ok(());
    }
    let made: Vec<(i64, Uuid)> = sqlx::query_as(
        "SELECT (facts->>'versionNo')::bigint, command_id FROM penfii.domain_events
         WHERE target_id=$1 AND target_kind='DOC' AND event_kind='doc.version_created'
           AND (facts->>'versionNo')::bigint = ANY($2)",
    )
    .bind(page_id)
    .bind(&numbers)
    .fetch_all(&mut *conn)
    .await?;
    let commands: Vec<Uuid> = made.iter().map(|(_, command)| *command).collect();
    let apps = crate::work::client_names(conn, &commands).await?;
    for (number, command) in made {
        if let Some(name) = apps.get(&command)
            && let Some(version) = versions
                .iter_mut()
                .find(|v| v["versionNo"].as_i64() == Some(number))
        {
            version["via"] = json!(name);
        }
    }
    Ok(())
}

/// The Versions of a page, newest first.
pub async fn list_versions(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    before: Option<i32>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let trashed = super::trash::reads_trashed(&mut tx, actor, page_id).await?;
    load_page_in(&mut tx, page_id, trashed).await?;
    let limit = crate::paging::clamp_limit(limit, DEFAULT_LIMIT, MAX_LIMIT);
    let rows = sqlx::query(
        "SELECT v.version_no, v.title, v.content_md, v.content_hash, v.source_revision_no, v.created_by,
                v.created_at, u.display_name, v.via, v.origin,
                (v.content_hash = p.content_hash AND v.title = p.title) AS is_current
         FROM penfii.doc_versions v
         JOIN penfii.doc_pages p ON p.id = v.page_id
         JOIN penfii.users u ON u.id = v.created_by
         WHERE v.page_id=$1 AND ($2::int IS NULL OR v.version_no < $2)
         ORDER BY v.version_no DESC LIMIT $3",
    )
    .bind(page_id)
    .bind(before)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let more = rows.len() as i64 > limit;
    let mut items = rows
        .iter()
        .take(usize::try_from(limit).unwrap_or(0))
        .map(version_row)
        .collect::<Result<Vec<_>, _>>()?;
    add_via(&mut tx, page_id, &mut items).await?;
    let next = more
        .then(|| items.last().and_then(|v| v["versionNo"].as_i64()))
        .flatten();
    Ok(json!({"items": items, "nextBefore": next}))
}

/// One Version with its content (what Restore reads).
pub async fn get_version(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    version_no: i32,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let trashed = super::trash::reads_trashed(&mut tx, actor, page_id).await?;
    load_page_in(&mut tx, page_id, trashed).await?;
    version_json(&mut tx, actor, page_id, version_no, true).await
}

/// The facts of a content write, saying when the title changed with it: the Doc tree shows titles.
fn saved_facts(mut facts: serde_json::Value, title_changed: bool) -> serde_json::Value {
    if title_changed {
        facts["titleChanged"] = serde_json::Value::Bool(true);
    }
    facts
}
