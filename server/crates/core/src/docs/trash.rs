//! The Doc trash: a page that was moved there is read-only, can be restored (to its place when that still works, to a
//! place the person chooses otherwise) and can be erased for good by a manager (PFI-193).
//!
//! `doc_pages.deleted_at` is the moment the page went to the trash (`docs::delete` sets it together with
//! `trashed_by` and the `trash_batch_id` shared by the pages of one delete). A page stays there until someone restores or
//! purges it: there is no automatic cleanup of Docs. Everything outside this file still treats a page in the trash as
//! absent (the tree, search, mentions, recent pages, writes); this file is the one place that reads one, and it reads
//! it with [`visibility::trashed_doc_rights`], which gives the rights the live page gave and never `edit`.
//!
//! Restore and purge take the Workspace's tree lock and the page rows `FOR UPDATE`, so two people acting on one page
//! are ordered: the first commit wins and the other is told what the page is now (`not_trashed`, or not found once it
//! was erased).
//!
//! A purge erases the text, Versions, comments, collaboration state and every list entry of one page and keeps an empty
//! marker row (the foreign keys, the children that are still in the trash and the audit log point at it). It never
//! touches other pages: the pages below it that are in the trash stay there (their place is gone, so a restore asks
//! for another), shared originals stay, and a file that another page, Ticket, message or Version still names keeps its
//! bytes.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::{DocRights, emit_doc, next_position, rights_of, time};
use crate::access;
use crate::erasure::{self, Reapplied};
use crate::error::CoreError;
use crate::events;
use crate::files;
use crate::visibility;

/// The most pages a list of restore places holds. A Workspace with more is searched by title.
const PLACES_MAX: i64 = 300;
/// The most pages of one trash list answer.
const LIST_MAX: i64 = 100;

/// Where a restored page goes.
pub enum Place {
    /// Back where it was, when that still works; otherwise the restore asks for a place (`restore_place_required`).
    Original,
    /// The page given (`None`: the top of the tree), which the person must be allowed to add pages under.
    Parent(Option<Uuid>),
}

struct TrashRow {
    id: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    scope_project_id: Option<Uuid>,
    parent_id: Option<Uuid>,
    title: String,
    deleted_at: Option<DateTime<Utc>>,
    purged_at: Option<DateTime<Utc>>,
    trashed_by: Option<Uuid>,
    batch: Option<Uuid>,
}

async fn load_row(
    conn: &mut PgConnection,
    page_id: Uuid,
    lock: bool,
) -> Result<Option<TrashRow>, CoreError> {
    let suffix = if lock { " FOR UPDATE" } else { "" };
    let row = sqlx::query(&format!(
        "SELECT id, workspace_id, project_id, scope_project_id, parent_id, title, deleted_at, purged_at, trashed_by,
                trash_batch_id
         FROM penfii.doc_pages WHERE id=$1{suffix}"
    ))
    .bind(page_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        Ok(TrashRow {
            id: row.try_get("id")?,
            workspace_id: row.try_get("workspace_id")?,
            project_id: row.try_get("project_id")?,
            scope_project_id: row.try_get("scope_project_id")?,
            parent_id: row.try_get("parent_id")?,
            title: row.try_get("title")?,
            deleted_at: row.try_get("deleted_at")?,
            purged_at: row.try_get("purged_at")?,
            trashed_by: row.try_get("trashed_by")?,
            batch: row.try_get("trash_batch_id")?,
        })
    })
    .transpose()
}

fn rights_for(rights: &HashMap<Uuid, DocRights>, id: Uuid) -> DocRights {
    rights.get(&id).copied().unwrap_or_default()
}

/// `Ok(false)` when the person reads the live page, `Ok(true)` when they read it in the trash, and not found when they
/// read neither. For the reads that serve both (Versions).
pub(super) async fn reads_trashed(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<bool, CoreError> {
    if rights_of(conn, actor, page_id).await?.read {
        return Ok(false);
    }
    let rights = visibility::trashed_doc_rights(conn, actor, &[page_id]).await?;
    if rights_for(&rights, page_id).read {
        Ok(true)
    } else {
        Err(CoreError::NotFound)
    }
}

/// What a write answers when it found no live page: a person who may read the page is told it was in the trash
/// (`doc_in_trash`); everyone else, as for a page that does not exist, not found. A restore may have committed since
/// the write looked, so the page is looked for in either state.
pub(super) async fn write_refusal(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<CoreError, CoreError> {
    if visibility::reads_kept_doc(conn, actor, page_id).await? {
        Ok(CoreError::conflict(
            "doc_in_trash",
            "the page is in the trash and takes no changes; restore it first",
        ))
    } else {
        Ok(CoreError::NotFound)
    }
}

/// Why a Project the page is in (or is shared with) keeps it from being restored or erased, when one does. In the trash
/// is told before archived, as `require_project_open` does: a person sent to the archive would not find it there.
async fn project_closed(
    conn: &mut PgConnection,
    row: &TrashRow,
) -> Result<Option<&'static str>, CoreError> {
    let trashed: Option<bool> = sqlx::query_scalar(
        "SELECT bool_or(pr.trashed_at IS NOT NULL) FROM penfii.projects pr
          WHERE pr.id IN ($1, $2) AND (pr.archived_at IS NOT NULL OR pr.trashed_at IS NOT NULL)",
    )
    .bind(row.project_id)
    .bind(row.scope_project_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(trashed.map(|trashed| {
        if trashed {
            "project_trashed"
        } else {
            "project_archived"
        }
    }))
}

/// A page of an archived or trashed Project is neither restored nor erased: the Project is read-only until it is back.
async fn require_open(conn: &mut PgConnection, row: &TrashRow) -> Result<(), CoreError> {
    match project_closed(conn, row).await? {
        Some(why) => Err(CoreError::project_not_writable(why)),
        None => Ok(()),
    }
}

/// Whether the person may put a page at the top of the tree (of its Project, for a page that belongs to one).
async fn top_allowed(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &TrashRow,
) -> Result<bool, CoreError> {
    match row.project_id {
        None => Ok(true),
        Some(project) => Ok(access::require_project_participant(conn, project, actor)
            .await
            .is_ok()),
    }
}

/// Whether `parent` is a live page of the page's Workspace and Project under which the person may add pages.
async fn parent_usable(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &TrashRow,
    parent: Uuid,
) -> Result<bool, CoreError> {
    let found: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT workspace_id, project_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(parent)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((workspace, project)) = found else {
        return Ok(false);
    };
    if workspace != row.workspace_id || project != row.project_id {
        return Ok(false);
    }
    let rights = rights_of(conn, actor, parent).await?;
    Ok(rights.read && rights.edit)
}

/// The place the page was in, when the person may still put it there.
async fn original_place(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &TrashRow,
) -> Result<Option<Option<Uuid>>, CoreError> {
    match row.parent_id {
        None => Ok(top_allowed(conn, actor, row).await?.then_some(None)),
        Some(parent) => Ok(parent_usable(conn, actor, row, parent)
            .await?
            .then_some(Some(parent))),
    }
}

/// The pages a restore of `root` brings back, `root` first: those that went to the trash with it (the same delete), are
/// still there, hang below a page that comes back, and that the person may restore too. A page that another delete moved
/// stays, and so does one the person may not manage.
async fn restore_set(
    conn: &mut PgConnection,
    actor: Uuid,
    root: &TrashRow,
) -> Result<Vec<Uuid>, CoreError> {
    let mut set = vec![root.id];
    let Some(batch) = root.batch else {
        return Ok(set);
    };
    let candidates: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, parent_id FROM penfii.doc_pages
         WHERE trash_batch_id=$1 AND deleted_at IS NOT NULL AND purged_at IS NULL AND id <> $2
         ORDER BY id",
    )
    .bind(batch)
    .bind(root.id)
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = candidates.iter().map(|(id, _)| *id).collect();
    let rights = visibility::trashed_doc_rights(conn, actor, &ids).await?;
    let mut inside: HashSet<Uuid> = HashSet::from([root.id]);
    loop {
        let before = inside.len();
        for (id, parent) in &candidates {
            let allowed = rights_for(&rights, *id);
            if !inside.contains(id)
                && allowed.read
                && allowed.manage
                && parent.is_some_and(|p| inside.contains(&p))
            {
                inside.insert(*id);
                set.push(*id);
            }
        }
        if inside.len() == before {
            break;
        }
    }
    Ok(set)
}

async fn person(conn: &mut PgConnection, user: Option<Uuid>) -> Result<Value, CoreError> {
    let Some(user) = user else {
        return Ok(Value::Null);
    };
    let name: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
            .bind(user)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(name.map_or(Value::Null, |name| json!({"id": user, "name": name})))
}

/// The page as `GET /v1/docs/{id}` answers for a page in the trash: the whole page, read-only (`rights.edit` is false),
/// with a `trash` block that says who moved it, whether this person may restore or erase it, and where a restore would
/// put it. Not found for anyone who could not read the page when it was live.
pub(super) async fn get_trashed(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
) -> Result<Value, CoreError> {
    let rights = visibility::trashed_doc_rights(conn, actor, &[page_id]).await?;
    let rights = rights_for(&rights, page_id);
    if !rights.read {
        return Err(CoreError::NotFound);
    }
    let row = load_row(conn, page_id, false)
        .await?
        .filter(|row| row.deleted_at.is_some() && row.purged_at.is_none())
        .ok_or(CoreError::NotFound)?;
    let page = super::load_page_in(conn, page_id, true).await?;
    let mut value = super::page_json_with(conn, actor, page, rights).await?;
    let closed = project_closed(conn, &row).await?;
    let can_restore = rights.manage && closed.is_none();
    let mut restore_to = Value::Null;
    let mut restorable = 0;
    if can_restore {
        restorable = restore_set(conn, actor, &row).await?.len();
        if let Some(place) = original_place(conn, actor, &row).await? {
            restore_to = match place {
                Some(parent) => {
                    let title: String =
                        sqlx::query_scalar("SELECT title FROM penfii.doc_pages WHERE id=$1")
                            .bind(parent)
                            .fetch_one(&mut *conn)
                            .await?;
                    json!({"parentId": parent, "title": title})
                }
                None => json!({"parentId": null, "title": null}),
            };
        }
    }
    value["trash"] = json!({
        "trashedAt": row.deleted_at.map(time),
        "trashedBy": person(conn, row.trashed_by).await?,
        "canRestore": can_restore,
        "canPurge": rights.manage && closed.is_none(),
        "restoreBlocked": closed,
        "restorePages": restorable,
        "restoreTo": restore_to,
        "needsPlace": can_restore && restore_to.is_null(),
        "purgeAt": null,
    });
    Ok(value)
}

/// The trash of a Workspace for the pages this person may read, newest first, one row for each delete (the page that
/// was deleted; the pages that went with it are counted in `pages`). `project_id` narrows it to one Project's pages.
/// Each row says whether this person may restore or erase it. Nothing here is automatic: `purgeAt` is always null.
pub async fn list(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    cursor: Option<String>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let limit = crate::paging::require_limit(limit, 50, LIST_MAX, "limit is 1 to 100")?;
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let mut after: Option<(DateTime<Utc>, Uuid)> = cursor
        .as_deref()
        .map(crate::paging::decode_cursor_hex)
        .transpose()?;
    let mut items: Vec<Value> = Vec::new();
    let mut next: Option<String> = None;
    // Pages the person may not read are skipped after the read, so a chunk can yield fewer rows than it holds: read
    // chunks until the answer is full or the trash is exhausted.
    'chunks: loop {
        let rows = sqlx::query(
            "SELECT p.id, p.title, p.project_id, p.parent_id, p.deleted_at, p.trashed_by, p.trash_batch_id, u.display_name
             FROM penfii.doc_pages p
             LEFT JOIN penfii.users u ON u.id = p.trashed_by
             WHERE p.workspace_id=$1 AND p.deleted_at IS NOT NULL AND p.purged_at IS NULL
               AND ($2::uuid IS NULL OR p.project_id = $2)
               AND ($3::timestamptz IS NULL OR (p.deleted_at, p.id) < ($3, $4))
               AND NOT EXISTS (SELECT 1 FROM penfii.doc_pages q
                               WHERE q.id = p.parent_id AND q.trash_batch_id = p.trash_batch_id
                                 AND q.deleted_at IS NOT NULL AND q.purged_at IS NULL)
             ORDER BY p.deleted_at DESC, p.id DESC LIMIT $5",
        )
        .bind(workspace_id)
        .bind(project_id)
        .bind(after.map(|a| a.0))
        .bind(after.map(|a| a.1).unwrap_or(Uuid::from_u128(u128::MAX)))
        .bind(limit * 2 + 1)
        .fetch_all(&mut *conn)
        .await?;
        if rows.is_empty() {
            break;
        }
        let exhausted = (rows.len() as i64) <= limit * 2;
        let ids: Vec<Uuid> = rows
            .iter()
            .take((limit * 2) as usize)
            .map(|row| row.try_get("id"))
            .collect::<Result<_, _>>()?;
        let batches: Vec<Uuid> = rows
            .iter()
            .filter_map(|row| {
                row.try_get::<Option<Uuid>, _>("trash_batch_id")
                    .ok()
                    .flatten()
            })
            .collect();
        let members: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT id, trash_batch_id FROM penfii.doc_pages
             WHERE trash_batch_id = ANY($1) AND deleted_at IS NOT NULL AND purged_at IS NULL",
        )
        .bind(&batches)
        .fetch_all(&mut *conn)
        .await?;
        let mut every: Vec<Uuid> = ids.clone();
        every.extend(members.iter().map(|(id, _)| *id));
        let rights = visibility::trashed_doc_rights(&mut conn, actor, &every).await?;
        let mut pages_in: HashMap<Uuid, i64> = HashMap::new();
        for (id, batch) in &members {
            if rights_for(&rights, *id).read {
                *pages_in.entry(*batch).or_default() += 1;
            }
        }
        for row in rows.iter().take((limit * 2) as usize) {
            let id: Uuid = row.try_get("id")?;
            let deleted_at: DateTime<Utc> = row.try_get("deleted_at")?;
            after = Some((deleted_at, id));
            let mine = rights_for(&rights, id);
            if !mine.read {
                continue;
            }
            if items.len() as i64 == limit {
                next = Some(crate::paging::encode_cursor_hex(
                    items_last(&items).0,
                    items_last(&items).1,
                ));
                break 'chunks;
            }
            let batch: Option<Uuid> = row.try_get("trash_batch_id")?;
            let trashed_by: Option<Uuid> = row.try_get("trashed_by")?;
            let name: Option<String> = row.try_get("display_name")?;
            items.push(json!({
                "id": id,
                "title": row.try_get::<String, _>("title")?,
                "projectId": row.try_get::<Option<Uuid>, _>("project_id")?,
                "trashedAt": time(deleted_at),
                "trashedBy": trashed_by.zip(name).map(|(id, name)| json!({"id": id, "name": name})),
                "pages": batch.and_then(|b| pages_in.get(&b).copied()).unwrap_or(1),
                "canRestore": mine.manage,
                "canPurge": mine.manage,
                "purgeAt": null,
            }));
        }
        if exhausted {
            break;
        }
    }
    Ok(json!({"items": items, "nextCursor": next}))
}

/// The time and id of the last row of a list, for the cursor that continues after it.
fn items_last(items: &[Value]) -> (DateTime<Utc>, Uuid) {
    let last = items.last();
    let at = last
        .and_then(|item| item["trashedAt"].as_str())
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .map_or_else(Utc::now, |at| at.with_timezone(&Utc));
    let id = last
        .and_then(|item| item["id"].as_str())
        .and_then(|id| Uuid::parse_str(id).ok())
        .unwrap_or_else(Uuid::nil);
    (at, id)
}

/// The places a page in the trash can be restored to: the top of the tree when that is allowed, and the live pages of
/// the page's Workspace and Project under which the person may add pages. It never names the place the page was in or says
/// why it cannot go back there. `query` narrows the pages by title.
pub async fn restore_places(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    query: Option<&str>,
) -> Result<Value, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let row = readable_trashed(&mut conn, actor, page_id, false).await?.0;
    if !visibility::trashed_doc_rights(&mut conn, actor, &[page_id])
        .await?
        .get(&page_id)
        .is_some_and(|rights| rights.manage)
    {
        return Err(CoreError::forbidden(
            "only a manager of the page can restore it",
        ));
    }
    places(&mut conn, actor, &row, query).await
}

async fn places(
    conn: &mut PgConnection,
    actor: Uuid,
    row: &TrashRow,
    query: Option<&str>,
) -> Result<Value, CoreError> {
    if project_closed(conn, row).await?.is_some() {
        return Ok(json!({"top": false, "items": [], "truncated": false}));
    }
    let top = top_allowed(conn, actor, row).await?;
    let pattern = query.map(str::trim).filter(|q| !q.is_empty()).map(|q| {
        format!(
            "%{}%",
            q.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    let candidates = sqlx::query(
        "SELECT id, parent_id, title FROM penfii.doc_pages
         WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
           AND ($3::text IS NULL OR title ILIKE $3 ESCAPE '\\')
         ORDER BY position, created_at, id LIMIT $4",
    )
    .bind(row.workspace_id)
    .bind(row.project_id)
    .bind(&pattern)
    .bind(PLACES_MAX * 4)
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = candidates
        .iter()
        .map(|c| c.try_get("id"))
        .collect::<Result<_, _>>()?;
    let rights = visibility::doc_rights(conn, actor, &ids).await?;
    let usable: HashSet<Uuid> = ids
        .iter()
        .copied()
        .filter(|id| rights.get(id).is_some_and(|r| r.read && r.edit))
        .collect();
    let readable: HashSet<Uuid> = ids
        .iter()
        .copied()
        .filter(|id| rights.get(id).is_some_and(|r| r.read))
        .collect();
    let mut items = Vec::new();
    let mut truncated = candidates.len() as i64 >= PLACES_MAX * 4;
    for candidate in &candidates {
        let id: Uuid = candidate.try_get("id")?;
        if !usable.contains(&id) {
            continue;
        }
        if items.len() as i64 == PLACES_MAX {
            truncated = true;
            break;
        }
        let parent: Option<Uuid> = candidate.try_get("parent_id")?;
        items.push(json!({
            "id": id,
            "title": candidate.try_get::<String, _>("title")?,
            // A parent the person cannot read is not named: the page shows at the top.
            "parentId": parent.filter(|p| readable.contains(p)),
        }));
    }
    Ok(json!({"top": top, "items": items, "truncated": truncated}))
}

/// The page in the trash and what this person may do with it. Not found for a page that is live, erased, or that the person
/// could not read; `manage` demands the right to restore or erase it.
async fn readable_trashed(
    conn: &mut PgConnection,
    actor: Uuid,
    page_id: Uuid,
    lock: bool,
) -> Result<(TrashRow, DocRights), CoreError> {
    let Some(row) = load_row(conn, page_id, lock).await? else {
        return Err(CoreError::NotFound);
    };
    if row.purged_at.is_some() {
        return Err(CoreError::NotFound);
    }
    if row.deleted_at.is_none() {
        // Live: someone restored it already. Told only to a person who reads it; for the rest it is not found.
        return if rights_of(conn, actor, page_id).await?.read {
            Err(CoreError::conflict(
                "not_trashed",
                "the page is not in the trash",
            ))
        } else {
            Err(CoreError::NotFound)
        };
    }
    let rights = visibility::trashed_doc_rights(conn, actor, &[page_id]).await?;
    let rights = rights_for(&rights, page_id);
    if !rights.read {
        return Err(CoreError::NotFound);
    }
    Ok((row, rights))
}

fn no_place() -> CoreError {
    CoreError::conflict(
        "no_restore_place",
        "there is no place to restore the page to",
    )
}

/// Restores a page from the trash, with the pages that went with it. One transaction; a refusal changes nothing.
///
/// * Only a manager of the page restores it (`forbidden` for a reader who is not one).
/// * A page of an archived or trashed Project stays (`project_archived`, `project_trashed`).
/// * `Place::Original`: the page goes back under the page it hung under, or to the top where it was, when that page is
///   live and the person may add pages under it. Otherwise nothing is written and the answer is
///   `restore_place_required` (choose a place; the answer does not say what became of the old one), or
///   `no_restore_place` when the person has no place to offer.
/// * `Place::Parent`: the page goes where the person chose, if they may add pages there.
/// * The pages that went to the trash with it (same delete), below it, still there and manageable by the person come
///   back with their places in the subtree. Pages another delete moved stay in the trash.
///
/// Returns the pages that came back, root first, and where the root is now.
pub async fn restore(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    place: Place,
) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let workspace: Uuid =
        sqlx::query_scalar("SELECT workspace_id FROM penfii.doc_pages WHERE id=$1")
            .bind(page_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    crate::locks::doc_tree(&mut tx, workspace).await?;
    let (row, rights) = readable_trashed(&mut tx, actor, page_id, true).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(
            "only a manager of the page can restore it",
        ));
    }
    require_open(&mut tx, &row).await?;
    let parent: Option<Uuid> = match place {
        Place::Original => match original_place(&mut tx, actor, &row).await? {
            Some(place) => place,
            None => {
                let offered = places(&mut tx, actor, &row, None).await?;
                let any = offered["top"].as_bool() == Some(true)
                    || offered["items"]
                        .as_array()
                        .is_some_and(|items| !items.is_empty());
                return Err(if any {
                    CoreError::conflict(
                        "restore_place_required",
                        "choose where to restore the page",
                    )
                } else {
                    no_place()
                });
            }
        },
        Place::Parent(None) => {
            if !top_allowed(&mut tx, actor, &row).await? {
                return Err(no_place());
            }
            None
        }
        Place::Parent(Some(parent)) => {
            if !parent_usable(&mut tx, actor, &row, parent).await? {
                return Err(CoreError::rule(
                    "doc_parent_invalid",
                    "the page cannot be restored under that page",
                ));
            }
            Some(parent)
        }
    };
    let set = restore_set(&mut tx, actor, &row).await?;
    sqlx::query("SELECT id FROM penfii.doc_pages WHERE id = ANY($1) ORDER BY id FOR UPDATE")
        .bind(&set)
        .fetch_all(&mut *tx)
        .await?;
    let position = next_position(&mut tx, row.workspace_id, parent).await?;
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET deleted_at=NULL, trashed_by=NULL, trash_batch_id=NULL, parent_id=$2, position=$3, updated_at=now()
         WHERE id=$1",
    )
    .bind(row.id)
    .bind(parent)
    .bind(position)
    .execute(&mut *tx)
    .await?;
    let below: Vec<Uuid> = set.iter().copied().filter(|id| *id != row.id).collect();
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET deleted_at=NULL, trashed_by=NULL, trash_batch_id=NULL, updated_at=now()
         WHERE id = ANY($1)",
    )
    .bind(&below)
    .execute(&mut *tx)
    .await?;
    for id in &set {
        events::emit(
            &mut tx,
            emit_doc(
                row.workspace_id,
                *id,
                None,
                "doc.restored",
                actor,
                json!({"restoredWith": row.id}),
            ),
        )
        .await?;
    }
    crate::audit::audit(
        &mut tx,
        row.workspace_id,
        Some(actor),
        "doc.restored",
        "DOC",
        row.id,
        json!({"pages": set.len(), "parentId": parent, "projectId": row.project_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(json!({"id": row.id, "restored": set, "parentId": parent, "pages": set.len()}))
}

/// The files a page holds: on the page, in its Versions and on its comments (the comments' files belong to the
/// comments alone).
async fn page_files(
    conn: &mut PgConnection,
    page_id: Uuid,
) -> Result<(Vec<Uuid>, Vec<Uuid>), CoreError> {
    let on_page: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1
         UNION SELECT file_id FROM penfii.doc_version_files WHERE page_id=$1
         UNION SELECT rf.file_id FROM penfii.doc_record_files rf
               JOIN penfii.doc_records r ON r.id = rf.record_id WHERE r.page_id=$1",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    let on_comments: Vec<Uuid> = sqlx::query_scalar(
        "SELECT cf.file_id FROM penfii.doc_comment_files cf
         JOIN penfii.doc_comments c ON c.id = cf.comment_id WHERE c.page_id=$1",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok((on_page, on_comments))
}

/// Which of the page's files something else still names: another page (its text or its Versions), a Ticket, a message.
/// Such a file keeps its bytes when this page is erased.
async fn held_elsewhere(
    conn: &mut PgConnection,
    page_id: Uuid,
    candidates: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if candidates.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.doc_page_files WHERE file_id = ANY($1) AND page_id <> $2
         UNION SELECT file_id FROM penfii.doc_version_files WHERE file_id = ANY($1) AND page_id <> $2
         UNION SELECT rf.file_id FROM penfii.doc_record_files rf
               JOIN penfii.doc_records r ON r.id = rf.record_id WHERE rf.file_id = ANY($1) AND r.page_id <> $2
         UNION SELECT file_id FROM penfii.message_attachments WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.ticket_attachments WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.message_version_files WHERE file_id = ANY($1)
         UNION SELECT cf.file_id FROM penfii.doc_comment_files cf
               JOIN penfii.doc_comments c ON c.id = cf.comment_id
               WHERE cf.file_id = ANY($1) AND c.page_id <> $2",
    )
    .bind(candidates)
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// What erasing the page would remove and keep, for the confirmation: the Versions and comments it holds, how many of
/// its files go and how many stay because something else names them, and the pages below it that stay in the trash.
/// Pages below it the person may not read are not counted; they are reported as `hiddenBelow`.
pub async fn purge_preview(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let (row, rights) = readable_trashed(&mut conn, actor, page_id, false).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(
            "only a manager of the page can erase it",
        ));
    }
    require_open(&mut conn, &row).await?;
    let versions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_versions WHERE page_id=$1")
            .bind(page_id)
            .fetch_one(&mut *conn)
            .await?;
    let comments: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_comments WHERE page_id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_one(&mut *conn)
    .await?;
    let (on_page, on_comments) = page_files(&mut conn, page_id).await?;
    let mut all: Vec<Uuid> = on_page.iter().chain(on_comments.iter()).copied().collect();
    all.sort_unstable();
    all.dedup();
    let kept = held_elsewhere(&mut conn, page_id, &all).await?;
    let below: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.doc_pages
         WHERE parent_id=$1 AND deleted_at IS NOT NULL AND purged_at IS NULL",
    )
    .bind(page_id)
    .fetch_all(&mut *conn)
    .await?;
    let below_rights = visibility::trashed_doc_rights(&mut conn, actor, &below).await?;
    let readable_below = below
        .iter()
        .filter(|id| rights_for(&below_rights, **id).read)
        .count();
    Ok(json!({
        "id": row.id,
        "title": row.title,
        "versions": versions,
        "comments": comments,
        "filesErased": all.len() - all.iter().filter(|f| kept.contains(f)).count(),
        "filesKept": kept.len(),
        "trashedBelow": readable_below,
        "hiddenBelow": below.len() > readable_below,
    }))
}

/// Erases a page in the trash for good. Only a manager of the page; the web layer asks for a recent sign-in before
/// it calls this. What goes: the text, the Versions, the comments, the collaboration state, the page's own list entries
/// (participants, links, back references, recent views, pins) and the files nobody else names (their bytes are removed
/// by the storage consumer after the commit). What stays: the empty marker row, every other page (also the ones below
/// it that are in the trash), originals shared elsewhere, files another page, Ticket or message still names, and the
/// audit entry. The page cannot be read, restored or erased again afterwards.
pub async fn purge(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<Value, CoreError> {
    let mut tx = pool.begin().await?;
    let workspace: Uuid =
        sqlx::query_scalar("SELECT workspace_id FROM penfii.doc_pages WHERE id=$1")
            .bind(page_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(CoreError::NotFound)?;
    crate::locks::doc_tree(&mut tx, workspace).await?;
    let (row, rights) = readable_trashed(&mut tx, actor, page_id, true).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(
            "only a manager of the page can erase it",
        ));
    }
    require_open(&mut tx, &row).await?;
    let done = purge_in_tx(&mut tx, Some(actor), &row).await?;
    tx.commit().await?;
    Ok(done)
}

/// The erasure itself, inside the caller's transaction, of a page already checked to be in the trash. `actor` is
/// `None` when an operator applies an earlier erasure again after a restore: nobody is named for it.
async fn purge_in_tx(
    tx: &mut PgConnection,
    actor: Option<Uuid>,
    row: &TrashRow,
) -> Result<Value, CoreError> {
    let page_id = row.id;
    let (on_page, on_comments) = page_files(tx, page_id).await?;
    let versions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_versions WHERE page_id=$1")
            .bind(page_id)
            .fetch_one(&mut *tx)
            .await?;
    let comments: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_comments WHERE page_id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_one(&mut *tx)
    .await?;
    let comment_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM penfii.doc_comments WHERE page_id=$1")
            .bind(page_id)
            .fetch_all(&mut *tx)
            .await?;
    let mut targets = comment_ids;
    targets.push(page_id);
    erasure::erase_copies(tx, row.workspace_id, &[], &targets).await?;
    // The row is marked first: the Versions of a page that is erased may be deleted (the trigger asks), not before.
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET title='[purged]', content_md='', content_hash=md5(''),
             revision_no = revision_no + 1, purged_at=now(), purged_by=$2, updated_at=now()
         WHERE id=$1",
    )
    .bind(page_id)
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    for statement in [
        "DELETE FROM penfii.doc_comment_files WHERE comment_id IN (SELECT id FROM penfii.doc_comments WHERE page_id = $1)",
        "DELETE FROM penfii.doc_comments WHERE page_id = $1",
        "DELETE FROM penfii.doc_version_files WHERE page_id = $1",
        "DELETE FROM penfii.doc_versions WHERE page_id = $1",
        // The files of the records go with them (ON DELETE CASCADE).
        "DELETE FROM penfii.doc_records WHERE page_id = $1",
        "DELETE FROM penfii.doc_page_files WHERE page_id = $1",
        "DELETE FROM penfii.doc_page_participants WHERE page_id = $1",
        "DELETE FROM penfii.doc_page_targets WHERE page_id = $1 OR (target_kind = 'DOC' AND target_id = $1)",
        "DELETE FROM penfii.doc_backrefs WHERE target_doc_id = $1 OR (source_kind = 'DOC' AND source_id = $1)",
        "DELETE FROM penfii.project_pins WHERE doc_id = $1",
        "DELETE FROM penfii.recent_visits WHERE kind = 'DOC' AND target_id = $1",
    ] {
        sqlx::query(statement)
            .bind(page_id)
            .execute(&mut *tx)
            .await?;
    }
    // What the Markdown conversion of an upgraded database drops (the legacy rich-text column of the page and the
    // collaboration tables) exists only until that conversion has run; whatever is still there is erased too. A failed
    // statement would abort the transaction, so each is run only when its table or column is there.
    for (table, statement) in [
        (
            "doc_collab_updates",
            "DELETE FROM penfii.doc_collab_updates WHERE page_id = $1",
        ),
        (
            "doc_collab_state",
            "DELETE FROM penfii.doc_collab_state WHERE page_id = $1",
        ),
    ] {
        let there: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
            .bind(format!("penfii.{table}"))
            .fetch_one(&mut *tx)
            .await?;
        if there {
            sqlx::query(statement)
                .bind(page_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    let legacy_content: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'penfii' AND table_name = 'doc_pages' AND column_name = 'content')",
    )
    .fetch_one(&mut *tx)
    .await?;
    if legacy_content {
        sqlx::query("UPDATE penfii.doc_pages SET content = '{}'::jsonb WHERE id = $1")
            .bind(page_id)
            .execute(&mut *tx)
            .await?;
    }
    // The files this page held and nothing else names are retired in this transaction; their objects are removed after the
    // commit by the storage consumer (`storage.file_delete`), so a slow store does not hold the transaction.
    let mut held: Vec<Uuid> = on_page.iter().chain(on_comments.iter()).copied().collect();
    held.sort_unstable();
    held.dedup();
    let elsewhere = held_elsewhere(tx, page_id, &held).await?;
    let erased: Vec<Uuid> = held
        .iter()
        .copied()
        .filter(|file| !elsewhere.contains(file))
        .collect();
    files::retire(tx, &erased).await?;
    for file in &erased {
        events::emit_simple(
            tx,
            row.workspace_id,
            "FILE",
            *file,
            "file.deleted",
            actor,
            json!({}),
        )
        .await?;
    }
    let mut event = emit_doc(
        row.workspace_id,
        page_id,
        None,
        "doc.purged",
        actor.unwrap_or_default(),
        json!({}),
    );
    event.actor_user_id = actor;
    events::emit(tx, event).await?;
    crate::audit::audit(
        tx,
        row.workspace_id,
        actor,
        "doc.purged",
        "DOC",
        page_id,
        json!({
            "projectId": row.project_id,
            "trashedAt": row.deleted_at.map(time),
            "versions": versions,
            "comments": comments,
            "filesErased": erased.len(),
            "filesKept": held.len() - erased.len(),
            "automatic": actor.is_none(),
        }),
    )
    .await?;
    Ok(json!({
        "id": page_id,
        "filesErased": erased.len(),
        "filesKept": held.len() - erased.len(),
    }))
}

/// Erases a page again that had been erased for good after the backup this database was restored from. The page need
/// not be in the trash. Pages below it that are still live move up to its parent; they are not erased.
pub(crate) async fn erase_restored(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    page_id: Uuid,
) -> Result<Reapplied, CoreError> {
    crate::locks::doc_tree(tx, workspace_id).await?;
    let row = load_row(tx, page_id, true).await?;
    let Some(row) = row.filter(|row| row.workspace_id == workspace_id) else {
        return Ok(Reapplied::NotFound);
    };
    if row.purged_at.is_some() {
        return Ok(Reapplied::AlreadyErased);
    }
    sqlx::query(
        "UPDATE penfii.doc_pages
         SET parent_id = (SELECT parent_id FROM penfii.doc_pages WHERE id = $1), updated_at = now()
         WHERE parent_id = $1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE penfii.doc_pages SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .execute(&mut *tx)
    .await?;
    purge_in_tx(tx, None, &row).await?;
    Ok(Reapplied::Erased)
}
