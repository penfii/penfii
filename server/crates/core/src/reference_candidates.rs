//! What `@` offers besides people while someone writes: Tickets and Docs of the Workspace that the writer can
//! read now, found by key or title in PostgreSQL (the search engine is not needed, so this keeps working while
//! it is down).
//!
//! Each query applies the same read conditions as the screens before ranking and limiting the results.
//! One extra readable match tells the editor whether there are more without returning a total.

use penfii_contracts::{ReferenceCandidate, ReferenceCandidates};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::visibility;

/// The most items of one kind a request returns (the menu shows 3 first and up to 8 when expanded).
const MAX_LIMIT: i64 = 8;
const MAX_QUERY_CHARS: usize = 100;

pub struct CandidateQuery {
    pub q: String,
    pub tickets: bool,
    pub docs: bool,
    pub limit: Option<i64>,
}

pub async fn candidates(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    query: CandidateQuery,
) -> Result<ReferenceCandidates, CoreError> {
    let q = query.q.trim();
    if q.is_empty() || q.chars().count() > MAX_QUERY_CHARS {
        return Err(CoreError::validation("q must be 1 to 100 characters"));
    }
    let limit = query.limit.unwrap_or(3);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(CoreError::validation("limit must be between 1 and 8"));
    }
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let mut out = ReferenceCandidates {
        tickets: Vec::new(),
        more_tickets: false,
        docs: Vec::new(),
        more_docs: false,
    };
    if query.tickets {
        let (items, more) = tickets(&mut conn, actor, workspace_id, q, limit).await?;
        out.tickets = items;
        out.more_tickets = more;
    }
    if query.docs {
        let (items, more) = docs(&mut conn, actor, workspace_id, q, limit).await?;
        out.docs = items;
        out.more_docs = more;
    }
    Ok(out)
}

/// `q` as a LIKE pattern that matches it literally anywhere.
fn contains_pattern(q: &str) -> String {
    let mut escaped = String::with_capacity(q.len() + 2);
    for c in q.chars() {
        if matches!(c, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    format!("%{escaped}%")
}

/// Live Tickets (not archived, trashed or purged). A key typed whole (`PEN-12`) comes first, then keys that
/// start with what was typed, then titles that start with it, then titles that contain it.
async fn tickets(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    q: &str,
    limit: i64,
) -> Result<(Vec<ReferenceCandidate>, bool), CoreError> {
    let pattern = contains_pattern(q);
    let prefix = format!("{}%", &pattern[1..pattern.len() - 1]);
    let rows = sqlx::query(&format!(
        "WITH readable_projects AS MATERIALIZED (
             SELECT id, name
             FROM penfii.projects
             WHERE workspace_id = $1 AND penfii.in_share_scope(id, NULL, $2)
         )
         SELECT t.id, t.public_key, t.title, p.name AS project_name, ws.name AS status_name
         FROM penfii.tickets t
         JOIN readable_projects p ON p.id = t.project_id
         JOIN penfii.workflow_statuses ws ON ws.id = t.status_id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = t.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         WHERE t.workspace_id = $1
           AND t.archived_at IS NULL AND t.trashed_at IS NULL AND t.purged_at IS NULL
           AND (t.title ILIKE $3 ESCAPE '\\' OR t.public_key ILIKE $4 ESCAPE '\\')
           AND (t.channel_id IS NULL OR EXISTS (
               SELECT 1
               FROM penfii.channels ch
               JOIN penfii.conversations c ON c.id = ch.id
               JOIN penfii.workspace_members cw
                 ON cw.workspace_id = c.workspace_id AND cw.user_id = $2 AND cw.state = 'ACTIVE'
               LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
               WHERE ch.id = t.channel_id AND c.kind = 'CHANNEL' AND {channel_readable}
           ))
         ORDER BY
           CASE WHEN upper(t.public_key) = upper($5) THEN 0
                WHEN t.public_key ILIKE $4 ESCAPE '\\' THEN 1
                WHEN t.title ILIKE $4 ESCAPE '\\' THEN 2
                ELSE 3 END,
           t.updated_at DESC, t.id
         LIMIT $6",
        channel_readable = access::CHANNEL_ACCESS,
    ))
    .bind(workspace_id)
    .bind(actor)
    .bind(&pattern)
    .bind(&prefix)
    .bind(q)
    .bind(limit + 1)
    .fetch_all(&mut *conn)
    .await?;
    let more = rows.len() > limit as usize;
    let candidates = rows
        .iter()
        .take(limit as usize)
        .map(|row| {
            Ok(ReferenceCandidate {
                kind: "TICKET".into(),
                id: row.try_get("id")?,
                title: row.try_get("title")?,
                key: Some(row.try_get("public_key")?),
                context: Some(row.try_get("project_name")?),
                status: Some(row.try_get("status_name")?),
                restricted: false,
                updated_at: None,
            })
        })
        .collect::<Result<_, sqlx::Error>>()?;
    Ok((candidates, more))
}

/// `DOC_READABLE` for the page aliased `page` with its participant row `part`, so a page's parent is shown only to
/// a reader who may read the parent itself.
fn doc_readable_as(page: &str, part: &str) -> String {
    let text = visibility::DOC_READABLE
        .replace("pp.user_id", &format!("{part}.user_id"))
        .replace("p.visibility", &format!("{page}.visibility"))
        .replace("p.scope_project_id", &format!("{page}.scope_project_id"))
        .replace("p.scope_team_id", &format!("{page}.scope_team_id"));
    // No column of the outer page may be left: a word `p` or `pp` before a dot.
    debug_assert!(!names_outer_page(&text), "{text}");
    text
}

fn names_outer_page(text: &str) -> bool {
    text.match_indices('.').any(|(dot, _)| {
        let word = text[..dot]
            .rsplit(|c: char| !(c.is_alphanumeric() || c == '_'))
            .next()
            .unwrap_or("");
        word == "p" || word == "pp"
    })
}

/// Live Doc pages, titles that start with what was typed first. A page's place is its Project when the writer may open
/// that Project, else its parent page when the writer may read it, else nothing; `updatedAt` tells same-titled pages apart.
async fn docs(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    q: &str,
    limit: i64,
) -> Result<(Vec<ReferenceCandidate>, bool), CoreError> {
    let pattern = contains_pattern(q);
    let prefix = format!("{}%", &pattern[1..pattern.len() - 1]);
    let rows = sqlx::query(&format!(
        "SELECT p.id, p.title, p.visibility, p.updated_at, place_project.name AS project_name, parent.title AS parent_title
         FROM penfii.doc_pages p
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = p.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         LEFT JOIN penfii.doc_page_participants pp ON pp.page_id = p.id AND pp.user_id = $2
         LEFT JOIN penfii.projects place_project
           ON place_project.id = p.project_id AND penfii.in_share_scope(place_project.id, NULL, $2)
         LEFT JOIN LATERAL (
             SELECT up.title
             FROM penfii.doc_pages up
             LEFT JOIN penfii.doc_page_participants upp ON upp.page_id = up.id AND upp.user_id = $2
             WHERE up.id = p.parent_id AND up.deleted_at IS NULL AND {parent_readable}
         ) parent ON true
         WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
           AND p.title ILIKE $3 ESCAPE '\\' AND {doc_readable}
         ORDER BY CASE WHEN p.title ILIKE $4 ESCAPE '\\' THEN 0 ELSE 1 END, p.updated_at DESC, p.id
         LIMIT $5",
        doc_readable = visibility::DOC_READABLE,
        parent_readable = doc_readable_as("up", "upp"),
    ))
    .bind(workspace_id)
    .bind(actor)
    .bind(&pattern)
    .bind(&prefix)
    .bind(limit + 1)
    .fetch_all(&mut *conn)
    .await?;
    let more = rows.len() > limit as usize;
    let candidates = rows
        .iter()
        .take(limit as usize)
        .map(|row| {
            let visibility: String = row.try_get("visibility")?;
            Ok(ReferenceCandidate {
                kind: "DOC".into(),
                id: row.try_get("id")?,
                title: row.try_get("title")?,
                key: None,
                // A Workspace-readable page can be in a Project the writer has not joined: then the parent, or nothing.
                context: row
                    .try_get::<Option<String>, _>("project_name")?
                    .or(row.try_get::<Option<String>, _>("parent_title")?),
                status: None,
                restricted: visibility == "RESTRICTED",
                updated_at: Some(row.try_get("updated_at")?),
            })
        })
        .collect::<Result<_, sqlx::Error>>()?;
    Ok((candidates, more))
}

#[cfg(test)]
mod tests {
    use super::{contains_pattern, doc_readable_as, names_outer_page};

    #[test]
    fn a_parent_is_read_with_its_own_rule_not_the_childs() {
        assert!(names_outer_page(crate::visibility::DOC_READABLE));
        let text = doc_readable_as("up", "upp");
        assert!(!names_outer_page(&text), "{text}");
        assert!(
            text.contains("upp.user_id") && text.contains("up.scope_team_id"),
            "{text}"
        );
    }

    #[test]
    fn like_wildcards_are_matched_literally() {
        assert_eq!(contains_pattern("50%_off\\"), "%50\\%\\_off\\\\%");
        assert_eq!(contains_pattern("배포"), "%배포%");
    }
}
