//! What the doc home shows (PFI-077..080): a person's own recent activity, the Workspace's doc activity, and
//! the counts and key docs of the Projects.
//!
//! Every answer is built from records that exist (`doc_views`, `domain_events`, `doc_comments`, `project_pins`)
//! and is checked against the person's rights when it is read, never when it was written: a page that was
//! deleted, moved out of the scope, or that the person can no longer read is simply absent, with its title,
//! count and path. Nothing here changes a page.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::visibility;

/// Rows kept per person and Workspace in `doc_views`, and how long.
const KEEP_VIEWS: i64 = 200;
const KEEP_VIEWS_DAYS: i32 = 180;
/// A second "opened" of the same page within this time is not written again.
const VIEW_THROTTLE_SECONDS: i32 = 60;
/// Edits by one person to one page this close together are one row of the feed.
const EDIT_GROUP_MINUTES: i64 = 30;
/// The feed looks this far back.
const FEED_DAYS: i32 = 90;
const MAX_LIMIT: i64 = 50;
const BATCH: i64 = 100;
const MAX_PASSES: usize = 6;

// ---------------------------------------------------------------------------------------------
// Personal views
// ---------------------------------------------------------------------------------------------

/// Notes that the person opened the page. A page they cannot read is not found and nothing is written. Only the
/// latest time and a count are kept; the page, its revision and its last-edited time are untouched.
pub async fn record_view(pool: &PgPool, actor: Uuid, page_id: Uuid) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let workspace: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(page_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    access::require_member(&mut tx, workspace, actor).await?;
    if !visibility::docs(&mut tx, actor, &[page_id])
        .await?
        .contains(&page_id)
    {
        return Err(CoreError::NotFound);
    }
    let written = sqlx::query(
        "INSERT INTO penfii.doc_views(user_id,page_id,workspace_id) VALUES($1,$2,$3)
         ON CONFLICT (user_id,page_id) DO UPDATE
           SET last_viewed_at=now(), view_count=penfii.doc_views.view_count+1
           WHERE penfii.doc_views.last_viewed_at < now() - make_interval(secs => $4)",
    )
    .bind(actor)
    .bind(page_id)
    .bind(workspace)
    .bind(f64::from(VIEW_THROTTLE_SECONDS))
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if written > 0 {
        // Keep the history short: the latest rows of this person in this Workspace, none older than the limit.
        sqlx::query(
            "DELETE FROM penfii.doc_views v WHERE v.user_id=$1 AND v.workspace_id=$2 AND (
               v.last_viewed_at < now() - make_interval(days => $3)
               OR v.page_id NOT IN (SELECT page_id FROM penfii.doc_views
                                    WHERE user_id=$1 AND workspace_id=$2
                                    ORDER BY last_viewed_at DESC, page_id DESC LIMIT $4))",
        )
        .bind(actor)
        .bind(workspace)
        .bind(KEEP_VIEWS_DAYS)
        .bind(KEEP_VIEWS)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Removes the person's own record of opening one page. Nothing else changes. With `workspace_id` (a caller that
/// names the Workspace, and was let in by that Workspace's policy), a page of another Workspace the person belongs to
/// is `not_found`: the policy that let the call in must be the policy of the page's own Workspace. A page that does
/// not exist, or belongs to a Workspace the person is not in, changes nothing and answers as before.
pub async fn delete_view(
    pool: &PgPool,
    actor: Uuid,
    page_id: Uuid,
    workspace_id: Option<Uuid>,
) -> Result<(), CoreError> {
    if let Some(named) = workspace_id {
        let elsewhere: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.doc_pages p
                           JOIN penfii.workspace_members m ON m.workspace_id = p.workspace_id
                                AND m.user_id = $2 AND m.state = 'ACTIVE'
                           WHERE p.id = $1 AND p.workspace_id <> $3)",
        )
        .bind(page_id)
        .bind(actor)
        .bind(named)
        .fetch_one(pool)
        .await?;
        if elsewhere {
            return Err(CoreError::NotFound);
        }
    }
    sqlx::query("DELETE FROM penfii.doc_views WHERE user_id=$1 AND page_id=$2")
        .bind(actor)
        .bind(page_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Removes every record of the person opening pages in the Workspace.
pub async fn clear_views(pool: &PgPool, actor: Uuid, workspace_id: Uuid) -> Result<u64, CoreError> {
    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    Ok(
        sqlx::query("DELETE FROM penfii.doc_views WHERE user_id=$1 AND workspace_id=$2")
            .bind(actor)
            .bind(workspace_id)
            .execute(&mut *conn)
            .await?
            .rows_affected(),
    )
}

// ---------------------------------------------------------------------------------------------
// Shared: what a page is to this person right now
// ---------------------------------------------------------------------------------------------

struct Brief {
    title: String,
    project_id: Option<Uuid>,
    parent_id: Option<Uuid>,
    updated_at: DateTime<Utc>,
}

/// Names of Projects the person takes part in. Another Project is never named.
struct Names {
    mine: HashMap<Uuid, String>,
}

async fn my_projects(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<Names, CoreError> {
    let rows = sqlx::query(
        "SELECT id, name FROM penfii.projects
         WHERE workspace_id=$1 AND archived_at IS NULL AND penfii.in_share_scope(id, NULL, $2)
         ORDER BY name, id",
    )
    .bind(workspace_id)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    let mut mine = HashMap::new();
    for row in rows {
        mine.insert(row.try_get("id")?, row.try_get("name")?);
    }
    Ok(Names { mine })
}

/// The pages among `ids` that are live, in `scope` (every page, or those whose Project is the one given) and that
/// the person may read now.
async fn readable_briefs(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    scope: Option<Uuid>,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Brief>, CoreError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT id, title, project_id, parent_id, updated_at FROM penfii.doc_pages
         WHERE id = ANY($1) AND workspace_id=$2 AND deleted_at IS NULL
           AND ($3::uuid IS NULL OR project_id=$3)",
    )
    .bind(ids)
    .bind(workspace_id)
    .bind(scope)
    .fetch_all(&mut *conn)
    .await?;
    let found: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get("id"))
        .collect::<Result<_, _>>()?;
    let readable = visibility::docs(conn, actor, &found).await?;
    let mut out = HashMap::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        if readable.contains(&id) {
            out.insert(
                id,
                Brief {
                    title: row.try_get("title")?,
                    project_id: row.try_get("project_id")?,
                    parent_id: row.try_get("parent_id")?,
                    updated_at: row.try_get("updated_at")?,
                },
            );
        }
    }
    Ok(out)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PathItem {
    id: Uuid,
    title: String,
}

/// The readable ancestors of each page, nearest the root first. The path stops at the first ancestor the person
/// cannot read (`truncated`), without a title or any other hint of it.
async fn paths(
    conn: &mut PgConnection,
    actor: Uuid,
    pages: &HashMap<Uuid, Brief>,
) -> Result<HashMap<Uuid, (Vec<PathItem>, bool)>, CoreError> {
    let mut known: HashMap<Uuid, Option<(String, Option<Uuid>)>> = HashMap::new();
    let mut want: Vec<Uuid> = pages.values().filter_map(|b| b.parent_id).collect();
    for _ in 0..16 {
        want.retain(|id| !known.contains_key(id));
        want.sort();
        want.dedup();
        if want.is_empty() {
            break;
        }
        let rows = sqlx::query(
            "SELECT id, title, parent_id FROM penfii.doc_pages WHERE id = ANY($1) AND deleted_at IS NULL",
        )
        .bind(&want)
        .fetch_all(&mut *conn)
        .await?;
        let found: Vec<Uuid> = rows
            .iter()
            .map(|r| r.try_get("id"))
            .collect::<Result<_, _>>()?;
        let readable = visibility::docs(conn, actor, &found).await?;
        let mut next = Vec::new();
        for id in &want {
            known.insert(*id, None);
        }
        for row in rows {
            let id: Uuid = row.try_get("id")?;
            if readable.contains(&id) {
                let parent: Option<Uuid> = row.try_get("parent_id")?;
                known.insert(id, Some((row.try_get("title")?, parent)));
                next.extend(parent);
            }
        }
        want = next;
    }
    let mut out = HashMap::new();
    for (id, brief) in pages {
        let mut chain = Vec::new();
        let mut truncated = false;
        let mut cursor = brief.parent_id;
        while let Some(parent) = cursor {
            match known.get(&parent) {
                Some(Some((title, up))) => {
                    chain.push(PathItem {
                        id: parent,
                        title: title.clone(),
                    });
                    cursor = *up;
                }
                _ => {
                    truncated = true;
                    break;
                }
            }
        }
        chain.reverse();
        out.insert(*id, (chain, truncated));
    }
    Ok(out)
}

fn limit_of(limit: Option<i64>) -> i64 {
    limit.unwrap_or(20).clamp(1, MAX_LIMIT)
}

async fn scope_checks(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<(), CoreError> {
    access::require_member(conn, workspace_id, actor).await?;
    if let Some(project) = project_id {
        let same: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.projects WHERE id=$1 AND workspace_id=$2)",
        )
        .bind(project)
        .bind(workspace_id)
        .fetch_one(&mut *conn)
        .await?;
        if !same {
            return Err(CoreError::NotFound);
        }
        access::require_project_participant(conn, project, actor).await?;
    }
    Ok(())
}

fn bad_cursor() -> CoreError {
    CoreError::validation("invalid cursor")
}

/// `<microseconds>.<tie>`, the tie being a page id (my activity) or an event sequence number (the feed).
fn parse_cursor(text: &str) -> Result<(DateTime<Utc>, &str), CoreError> {
    let (micros, tie) = text.split_once('.').ok_or_else(bad_cursor)?;
    let micros: i64 = micros.parse().map_err(|_| bad_cursor())?;
    Ok((
        DateTime::from_timestamp_micros(micros).ok_or_else(bad_cursor)?,
        tie,
    ))
}

// ---------------------------------------------------------------------------------------------
// My recent activity
// ---------------------------------------------------------------------------------------------

/// A person's recent pages (`$1` the person, `$2` the Workspace): opened, edited, commented on, with the latest time of
/// each, newest first, of the kinds `$3`, in the Project `$4` if one is given, within `$5` days, before `($6, $7)`, at
/// most `$8`. The edits are found by `domain_events_doc_editors_idx` and `domain_events_doc_creator_idx` (migration 0008).
pub const MY_RECENT_SQL: &str = "
    WITH mine AS (
      SELECT v.page_id, 'VIEWED' AS kind, v.last_viewed_at AS at
        FROM penfii.doc_views v WHERE v.user_id=$1 AND v.workspace_id=$2
      UNION ALL
      SELECT e.target_id, 'EDITED', e.occurred_at FROM penfii.domain_events e
       WHERE e.target_kind='DOC' AND e.event_kind='doc.updated' AND e.facts->'editorIds' ? ($1)::text
         AND e.workspace_id=$2 AND e.occurred_at > now() - make_interval(days => $5)
         AND e.facts->>'source' IN ('materialize','save','restore')
      UNION ALL
      SELECT e.target_id, 'EDITED', e.occurred_at FROM penfii.domain_events e
       WHERE e.target_kind='DOC' AND e.event_kind='doc.created' AND e.actor_user_id=$1
         AND e.workspace_id=$2 AND e.occurred_at > now() - make_interval(days => $5)
      UNION ALL
      SELECT c.page_id, 'COMMENTED', c.created_at FROM penfii.doc_comments c
        JOIN penfii.doc_pages p ON p.id=c.page_id AND p.workspace_id=$2
       WHERE c.author_id=$1 AND c.deleted_at IS NULL AND c.created_at > now() - make_interval(days => $5)
    )
    SELECT m.page_id, max(m.at) AS last_at,
           max(m.at) FILTER (WHERE m.kind='VIEWED') AS viewed_at,
           max(m.at) FILTER (WHERE m.kind='EDITED') AS edited_at,
           max(m.at) FILTER (WHERE m.kind='COMMENTED') AS commented_at
      FROM mine m JOIN penfii.doc_pages p ON p.id=m.page_id
     WHERE m.kind = ANY($3) AND p.deleted_at IS NULL AND ($4::uuid IS NULL OR p.project_id=$4)
     GROUP BY m.page_id
    HAVING $6::timestamptz IS NULL OR (max(m.at), m.page_id) < ($6, $7::uuid)
     ORDER BY last_at DESC, m.page_id DESC
     LIMIT $8";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MyKind {
    kind: &'static str,
    at: DateTime<Utc>,
}

/// The pages the person opened, edited or commented on, newest first, one row per page. Opened comes from
/// `doc_views`; edited from the doc events that carry a person's content change (and the page they created);
/// commented from their comments that are not deleted. A content change names its writers, the actor among them, in
/// `facts.editorIds` (every writer since v0.1.0 does), which is what is looked up, by an index (migration 0008).
/// `kind` limits the rows to one of `VIEWED`, `EDITED`, `COMMENTED`. The answer is the person's own: it never holds
/// anyone else's activity.
pub async fn recent(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    kind: Option<&str>,
    cursor: Option<&str>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let kinds: &[&str] = match kind {
        None => &["VIEWED", "EDITED", "COMMENTED"],
        Some("VIEWED") => &["VIEWED"],
        Some("EDITED") => &["EDITED"],
        Some("COMMENTED") => &["COMMENTED"],
        Some(_) => return Err(CoreError::validation("unknown activity kind")),
    };
    let limit = limit_of(limit);
    let mut after: Option<(DateTime<Utc>, Uuid)> = match cursor {
        None => None,
        Some(text) => {
            let (at, tie) = parse_cursor(text)?;
            Some((at, Uuid::parse_str(tie).map_err(|_| bad_cursor())?))
        }
    };
    let mut conn = pool.acquire().await?;
    scope_checks(&mut conn, actor, workspace_id, project_id).await?;
    let names = my_projects(&mut conn, actor, workspace_id).await?;
    let mut items: Vec<Value> = Vec::new();
    let mut tails: Vec<(DateTime<Utc>, Uuid)> = Vec::new();
    let mut more = false;
    // The passes ran out with rows left to read: the page is short, and the next one starts after the last row read.
    let mut unread = false;
    'passes: for _ in 0..MAX_PASSES {
        unread = false;
        let rows = sqlx::query(MY_RECENT_SQL)
            .bind(actor)
            .bind(workspace_id)
            .bind(kinds)
            .bind(project_id)
            .bind(KEEP_VIEWS_DAYS)
            .bind(after.map(|a| a.0))
            .bind(after.map(|a| a.1))
            .bind(BATCH)
            .fetch_all(&mut *conn)
            .await?;
        let batch_len = rows.len() as i64;
        if rows.is_empty() {
            break;
        }
        let ids: Vec<Uuid> = rows
            .iter()
            .map(|r| r.try_get("page_id"))
            .collect::<Result<_, _>>()?;
        let briefs = readable_briefs(&mut conn, actor, workspace_id, project_id, &ids).await?;
        let chains = paths(&mut conn, actor, &briefs).await?;
        for row in &rows {
            let id: Uuid = row.try_get("page_id")?;
            let at: DateTime<Utc> = row.try_get("last_at")?;
            after = Some((at, id));
            let Some(brief) = briefs.get(&id) else {
                continue;
            };
            if items.len() as i64 == limit {
                more = true;
                break 'passes;
            }
            let mut got = Vec::new();
            for (name, column) in [
                ("VIEWED", "viewed_at"),
                ("EDITED", "edited_at"),
                ("COMMENTED", "commented_at"),
            ] {
                if let Some(at) = row.try_get::<Option<DateTime<Utc>>, _>(column)? {
                    got.push(MyKind { kind: name, at });
                }
            }
            let (chain, truncated) = chains.get(&id).cloned().unwrap_or_default();
            tails.push((at, id));
            items.push(json!({
                "docId": id,
                "title": brief.title,
                "projectId": brief.project_id.filter(|p| names.mine.contains_key(p)),
                "projectName": brief.project_id.and_then(|p| names.mine.get(&p)),
                "path": chain,
                "pathTruncated": truncated,
                "lastAt": at,
                "kinds": got,
            }));
        }
        if batch_len < BATCH {
            break;
        }
        unread = true;
    }
    let next = if more {
        tails.last().copied()
    } else if unread {
        after
    } else {
        None
    }
    .map(|(at, id)| format!("{}.{id}", at.timestamp_micros()));
    Ok(json!({"items": items, "nextCursor": next}))
}

// ---------------------------------------------------------------------------------------------
// Doc activity of the Workspace
// ---------------------------------------------------------------------------------------------

// The feed's events in the Workspace `$1`, newest first, before a point `($3, $4)`: of the kinds `$6` among those the
// feed shows, within the last `$2` days, at most `$5`. Both queries also name the kinds literally, so the planner can
// use the partial indexes of migration 0008 (a parameter, or the kinds split over an OR, does not prove
// their predicate), and say "before the point" as a bound on the time, which an index can use. Measured in
// docs/design/doc-home.md.

/// The Workspace's feed: one walk of `domain_events_doc_feed_idx`.
pub const WORKSPACE_FEED_SQL: &str = "
    SELECT e.seq, e.target_id, e.event_kind, e.facts, e.actor_user_id, e.occurred_at
      FROM penfii.domain_events e
     WHERE e.workspace_id=$1 AND e.target_kind='DOC'
       AND e.event_kind IN ('doc.created','doc.updated','doc.version_created','doc.comment_created')
       AND e.event_kind = ANY($6)
       AND (e.event_kind <> 'doc.updated' OR e.facts->>'source' IN ('materialize','save','restore'))
       AND e.occurred_at > now() - make_interval(days => $2)
       AND e.occurred_at <= $3 AND (e.occurred_at < $3 OR e.seq < $4)
     ORDER BY e.occurred_at DESC, e.seq DESC
     LIMIT $5";

/// One Project's feed (`$7` the Project of the Workspace `$1`): the newest events of each live page now in the Project
/// (`domain_events_doc_target_feed_idx`), merged. Walking the Workspace's feed for them instead reads the whole window
/// when the Project has little activity.
pub const PROJECT_FEED_SQL: &str = "
    SELECT x.seq, x.target_id, x.event_kind, x.facts, x.actor_user_id, x.occurred_at
      FROM penfii.doc_pages p
     CROSS JOIN LATERAL (
        SELECT e.seq, e.target_id, e.event_kind, e.facts, e.actor_user_id, e.occurred_at
          FROM penfii.domain_events e
         WHERE e.target_id=p.id AND e.target_kind='DOC'
           AND e.event_kind IN ('doc.created','doc.updated','doc.version_created','doc.comment_created')
           AND e.event_kind = ANY($6)
           AND (e.event_kind <> 'doc.updated' OR e.facts->>'source' IN ('materialize','save','restore'))
           AND e.occurred_at > now() - make_interval(days => $2)
           AND e.occurred_at <= $3 AND (e.occurred_at < $3 OR e.seq < $4)
         ORDER BY e.occurred_at DESC, e.seq DESC
         LIMIT $5) x
     WHERE p.workspace_id=$1 AND p.project_id=$7 AND p.deleted_at IS NULL
     ORDER BY x.occurred_at DESC, x.seq DESC
     LIMIT $5";

struct FeedRow {
    kind: &'static str,
    doc: Uuid,
    actor: Option<Uuid>,
    at: DateTime<Utc>,
    first_at: DateTime<Utc>,
    count: i64,
    detail: Value,
    last_event: (DateTime<Utc>, i64),
}

/// What happened to the pages the person can read: a page made (`CREATED`), its content changed (`EDITED`), a
/// comment written (`COMMENTED`) or a version made on request (`VERSION`), newest first. Views, deletions, moves
/// and changes of title, sharing, layout or Project are not in it. One person's edits to one page within thirty
/// minutes (collaborative autosave) are one row with a count. Pages are judged by what is true now: deleted
/// pages, pages outside the Project asked for, and pages the person cannot read are absent, and so are deleted
/// comments. A comment row carries a link target, never the comment's text.
pub async fn activity(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
    kind: Option<&str>,
    cursor: Option<&str>,
    limit: Option<i64>,
) -> Result<Value, CoreError> {
    let wanted: &[&str] = match kind {
        None => &["CREATED", "EDITED", "COMMENTED", "VERSION"],
        Some("CREATED") => &["CREATED"],
        Some("EDITED") => &["EDITED"],
        Some("COMMENTED") => &["COMMENTED"],
        Some("VERSION") => &["VERSION"],
        Some(_) => return Err(CoreError::validation("unknown activity kind")),
    };
    let limit = limit_of(limit) as usize;
    let mut after: Option<(DateTime<Utc>, i64)> = match cursor {
        None => None,
        Some(text) => {
            let (at, tie) = parse_cursor(text)?;
            Some((at, tie.parse().map_err(|_| bad_cursor())?))
        }
    };
    let event_kinds: Vec<&str> = wanted
        .iter()
        .map(|kind| match *kind {
            "CREATED" => "doc.created",
            "EDITED" => "doc.updated",
            "COMMENTED" => "doc.comment_created",
            _ => "doc.version_created",
        })
        .collect();
    let mut conn = pool.acquire().await?;
    scope_checks(&mut conn, actor, workspace_id, project_id).await?;
    let names = my_projects(&mut conn, actor, workspace_id).await?;
    let mut rows: Vec<FeedRow> = Vec::new();
    let mut more = false;
    // The passes ran out with events left to read: the page is short, and the next one starts after the last event read.
    let mut unread = false;
    'passes: for _ in 0..MAX_PASSES {
        unread = false;
        let (before_at, before_seq) = after.unwrap_or((DateTime::<Utc>::MAX_UTC, i64::MAX));
        let sql = match project_id {
            None => WORKSPACE_FEED_SQL,
            Some(_) => PROJECT_FEED_SQL,
        };
        let mut query = sqlx::query(sql)
            .bind(workspace_id)
            .bind(FEED_DAYS)
            .bind(before_at)
            .bind(before_seq)
            .bind(BATCH)
            .bind(&event_kinds);
        if let Some(project) = project_id {
            query = query.bind(project);
        }
        let events = query.fetch_all(&mut *conn).await?;
        if events.is_empty() {
            break;
        }
        let batch_len = events.len() as i64;
        let ids: Vec<Uuid> = events
            .iter()
            .map(|e| e.try_get("target_id"))
            .collect::<Result<_, _>>()?;
        let briefs = readable_briefs(&mut conn, actor, workspace_id, project_id, &ids).await?;
        let comment_ids: Vec<Uuid> = events
            .iter()
            .filter_map(|e| {
                let facts: Value = e.try_get("facts").ok()?;
                Uuid::parse_str(facts.get("commentId")?.as_str()?).ok()
            })
            .collect();
        let live_comments: HashSet<Uuid> = if comment_ids.is_empty() {
            HashSet::new()
        } else {
            sqlx::query_scalar(
                "SELECT id FROM penfii.doc_comments WHERE id = ANY($1) AND deleted_at IS NULL",
            )
            .bind(&comment_ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .collect()
        };
        for event in &events {
            let seq: i64 = event.try_get("seq")?;
            let at: DateTime<Utc> = event.try_get("occurred_at")?;
            after = Some((at, seq));
            let doc: Uuid = event.try_get("target_id")?;
            if !briefs.contains_key(&doc) {
                continue;
            }
            let event_kind: String = event.try_get("event_kind")?;
            let facts: Value = event.try_get("facts")?;
            let who: Option<Uuid> = event.try_get("actor_user_id")?;
            let (kind, actor_id, detail) = match event_kind.as_str() {
                "doc.created" => ("CREATED", who, json!({})),
                "doc.version_created" => {
                    ("VERSION", who, json!({"versionNo": facts.get("versionNo")}))
                }
                "doc.comment_created" => {
                    let comment = facts
                        .get("commentId")
                        .and_then(Value::as_str)
                        .and_then(|c| Uuid::parse_str(c).ok());
                    if comment.is_none_or(|c| !live_comments.contains(&c)) {
                        continue;
                    }
                    ("COMMENTED", who, json!({"commentId": comment}))
                }
                _ => {
                    let editor = who.or_else(|| {
                        facts
                            .get("editorIds")?
                            .as_array()?
                            .first()?
                            .as_str()
                            .and_then(|u| Uuid::parse_str(u).ok())
                    });
                    ("EDITED", editor, json!({}))
                }
            };
            if !wanted.contains(&kind) {
                continue;
            }
            if kind == "EDITED"
                && let Some(prev) = rows.last_mut()
                && prev.kind == "EDITED"
                && prev.doc == doc
                && prev.actor == actor_id
                && prev.first_at - at <= Duration::minutes(EDIT_GROUP_MINUTES)
            {
                prev.count += 1;
                prev.first_at = at;
                prev.last_event = (at, seq);
                continue;
            }
            if rows.len() == limit {
                more = true;
                break 'passes;
            }
            rows.push(FeedRow {
                kind,
                doc,
                actor: actor_id,
                at,
                first_at: at,
                count: 1,
                detail,
                last_event: (at, seq),
            });
        }
        if batch_len < BATCH {
            break;
        }
        unread = true;
    }
    let docs: Vec<Uuid> = rows.iter().map(|r| r.doc).collect();
    let briefs = readable_briefs(&mut conn, actor, workspace_id, project_id, &docs).await?;
    let actors: Vec<Uuid> = rows.iter().filter_map(|r| r.actor).collect();
    let people: HashMap<Uuid, String> = if actors.is_empty() {
        HashMap::new()
    } else {
        sqlx::query_as::<_, (Uuid, String)>(
            "SELECT id, display_name FROM penfii.users WHERE id = ANY($1)",
        )
        .bind(&actors)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .collect()
    };
    let next = if more {
        rows.last().map(|r| r.last_event)
    } else if unread {
        after
    } else {
        None
    }
    .map(|(at, seq)| format!("{}.{seq}", at.timestamp_micros()));
    let items: Vec<Value> = rows
        .iter()
        .filter_map(|r| {
            let brief = briefs.get(&r.doc)?;
            Some(json!({
                "kind": r.kind,
                "docId": r.doc,
                "title": brief.title,
                "projectId": brief.project_id.filter(|p| names.mine.contains_key(p)),
                "projectName": brief.project_id.and_then(|p| names.mine.get(&p)),
                "actorId": r.actor,
                "actorName": r.actor.and_then(|a| people.get(&a)),
                "at": r.at,
                "firstAt": r.first_at,
                "count": r.count,
                "detail": r.detail,
            }))
        })
        .collect();
    Ok(json!({"items": items, "nextCursor": next}))
}

// ---------------------------------------------------------------------------------------------
// Home: counts per Project and key docs
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct Latest {
    doc_id: Uuid,
    title: String,
    at: DateTime<Utc>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Tally {
    doc_count: i64,
    latest: Option<Latest>,
}

impl Tally {
    fn add(&mut self, id: Uuid, brief: &Brief) {
        self.doc_count += 1;
        if self.latest.as_ref().is_none_or(|l| brief.updated_at > l.at) {
            self.latest = Some(Latest {
                doc_id: id,
                title: brief.title.clone(),
                at: brief.updated_at,
            });
        }
    }
}

const KEY_DOCS_PER_PROJECT: usize = 5;

/// The cards of the home that are counts and shared picks. All docs (`project_id` empty): the Projects the person
/// takes part in with the number of docs they can read and the latest, "not in a Project", and the key docs of those
/// Projects (at most five each). One Project: its own count and all its key docs. A page in a Project the person
/// does not take part in is counted nowhere. Counts are made from the pages the person can read, so they match the
/// lists.
pub async fn home(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<Value, CoreError> {
    let mut conn = pool.acquire().await?;
    scope_checks(&mut conn, actor, workspace_id, project_id).await?;
    let names = my_projects(&mut conn, actor, workspace_id).await?;
    let rows = sqlx::query(
        "SELECT id, title, project_id, parent_id, updated_at FROM penfii.doc_pages
         WHERE workspace_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR project_id=$2)",
    )
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get("id"))
        .collect::<Result<_, _>>()?;
    let readable = visibility::docs(&mut conn, actor, &ids).await?;
    let mut per_project: HashMap<Uuid, Tally> = HashMap::new();
    let mut unassigned = Tally::default();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        if !readable.contains(&id) {
            continue;
        }
        let brief = Brief {
            title: row.try_get("title")?,
            project_id: row.try_get("project_id")?,
            parent_id: row.try_get("parent_id")?,
            updated_at: row.try_get("updated_at")?,
        };
        match brief.project_id {
            None => unassigned.add(id, &brief),
            Some(p) if names.mine.contains_key(&p) => {
                per_project.entry(p).or_default().add(id, &brief)
            }
            Some(_) => {}
        }
    }
    let scoped: Vec<Uuid> = match project_id {
        Some(p) => vec![p],
        None => names.mine.keys().copied().collect(),
    };
    let key_rows = sqlx::query(
        "SELECT pp.id AS pin_id, pp.project_id, d.id AS doc_id, d.title
           FROM penfii.project_pins pp
           JOIN penfii.doc_pages d ON d.id=pp.doc_id AND d.deleted_at IS NULL AND d.project_id=pp.project_id
          WHERE pp.kind='DOC' AND pp.project_id = ANY($1)
          ORDER BY pp.project_id, pp.position, pp.id",
    )
    .bind(&scoped)
    .fetch_all(&mut *conn)
    .await?;
    let key_ids: Vec<Uuid> = key_rows
        .iter()
        .map(|r| r.try_get("doc_id"))
        .collect::<Result<_, _>>()?;
    let key_readable = visibility::docs(&mut conn, actor, &key_ids).await?;
    let mut key_docs: HashMap<Uuid, Vec<Value>> = HashMap::new();
    for row in key_rows {
        let doc: Uuid = row.try_get("doc_id")?;
        if !key_readable.contains(&doc) {
            continue;
        }
        let project: Uuid = row.try_get("project_id")?;
        let list = key_docs.entry(project).or_default();
        if project_id.is_none() && list.len() == KEY_DOCS_PER_PROJECT {
            continue;
        }
        list.push(json!({"pinId": row.try_get::<Uuid, _>("pin_id")?, "docId": doc, "title": row.try_get::<String, _>("title")?}));
    }
    let mut projects: Vec<(String, Uuid)> =
        names.mine.iter().map(|(id, n)| (n.clone(), *id)).collect();
    projects.sort();
    let projects: Vec<Value> = projects
        .into_iter()
        .filter(|(_, id)| project_id.is_none_or(|p| p == *id))
        .map(|(name, id)| {
            let tally = per_project.remove(&id).unwrap_or_default();
            json!({
                "projectId": id,
                "name": name,
                "docCount": tally.doc_count,
                "latest": tally.latest,
                "keyDocs": key_docs.remove(&id).unwrap_or_default(),
            })
        })
        .collect();
    Ok(json!({
        "projects": projects,
        "unassigned": if project_id.is_none() { json!(unassigned) } else { Value::Null },
    }))
}
