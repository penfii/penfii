//! Making a Ticket from a Doc line or a Doc comment (PFI-105): whether the text, title and source link taken from the
//! Doc may go into a Ticket of a given Project.
//!
//! The rule: every person who may read the target Project must also be able to read the Doc. A Ticket is read by the
//! Project's people (and, with an origin channel, by fewer); a Doc is read by its own audience. When the Project reaches
//! someone the Doc does not, the Doc's text and name would reach them through the Ticket, so the derived part is refused.
//! The answer is decided here, from the data as it is now; the client never computes it.

use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::error::CoreError;
use crate::project_role::project_role;
use crate::visibility::{self, DOC_READABLE};

/// A Doc, or one of its comments, that a Ticket is derived from.
#[derive(Debug, Clone, Copy)]
pub struct DerivedFrom {
    pub doc_id: Uuid,
    pub comment_id: Option<Uuid>,
}

/// The rule's answer for one Doc and one target Project.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceAudience {
    /// Nobody who reads the Project lacks the right to read the Doc.
    Safe,
    /// Someone who reads the Project cannot read the Doc.
    Wider,
}

/// The source must be a live Doc (and live comment of it) that `actor` reads now; anything else is `NotFound`, which says
/// nothing about whether it exists. The Project must be one the actor reads, in the Doc's Workspace.
pub async fn source_audience(
    conn: &mut PgConnection,
    actor: Uuid,
    from: DerivedFrom,
    project_id: Uuid,
) -> Result<SourceAudience, CoreError> {
    let workspace: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.doc_pages WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(from.doc_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(CoreError::NotFound)?;
    if !visibility::docs(conn, actor, &[from.doc_id])
        .await?
        .contains(&from.doc_id)
    {
        return Err(CoreError::NotFound);
    }
    if let Some(comment) = from.comment_id {
        let found: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.doc_comments WHERE id=$1 AND page_id=$2 AND deleted_at IS NULL)",
        )
        .bind(comment)
        .bind(from.doc_id)
        .fetch_one(&mut *conn)
        .await?;
        if !found {
            return Err(CoreError::NotFound);
        }
    }
    match project_role(conn, project_id, actor).await {
        Ok((project_workspace, Some(_))) if project_workspace == workspace => {}
        Ok(_) | Err(CoreError::NotFound) => return Err(CoreError::NotFound),
        Err(other) => return Err(other),
    }
    if project_reader_lacks_doc(conn, from.doc_id, project_id).await? {
        Ok(SourceAudience::Wider)
    } else {
        Ok(SourceAudience::Safe)
    }
}

/// Whether some active Workspace member who reads the Project cannot read the Doc, in ONE set-based query (no loop over
/// people, so it costs the same inside a Ticket's transaction at 2,000 people). The Project's readers are the rule the
/// automation audience check uses (`in_share_scope`, the SQL form of `project_role`); the Doc is asked
/// [`DOC_READABLE`] of each of them with its participant row joined per reader. The test
/// `the_set_rule_agrees_with_project_role_and_visibility_docs` holds it to `project_role` + `visibility::docs`.
pub async fn project_reader_lacks_doc(
    conn: &mut PgConnection,
    doc_id: Uuid,
    project_id: Uuid,
) -> Result<bool, CoreError> {
    let sql = format!(
        "SELECT EXISTS(
            SELECT 1 FROM penfii.projects pr
            JOIN penfii.workspace_members wm ON wm.workspace_id = pr.workspace_id AND wm.state = 'ACTIVE'
            JOIN penfii.doc_pages p ON p.id = $2 AND p.deleted_at IS NULL
            LEFT JOIN penfii.doc_page_participants pp ON pp.page_id = p.id AND pp.user_id = wm.user_id
            WHERE pr.id = $1 AND penfii.in_share_scope(pr.id, NULL, wm.user_id)
              AND NOT COALESCE({readable}, false))",
        readable = DOC_READABLE.replace("$2", "wm.user_id"),
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(project_id)
        .bind(doc_id)
        .fetch_one(&mut *conn)
        .await?)
}

/// The same answer by asking each person (`project_role`, `visibility::docs`): one pair of queries per member. Too slow
/// to run in a write; it is the definition the set query is tested against, and nothing else calls it.
pub async fn project_reader_lacks_doc_by_asking_each(
    conn: &mut PgConnection,
    doc_id: Uuid,
    project_id: Uuid,
) -> Result<bool, CoreError> {
    let members: Vec<Uuid> = sqlx::query_scalar(
        "SELECT wm.user_id FROM penfii.workspace_members wm JOIN penfii.projects pr ON pr.workspace_id = wm.workspace_id
         WHERE pr.id = $1 AND wm.state = 'ACTIVE'",
    )
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    for member in members {
        if matches!(
            project_role(conn, project_id, member).await,
            Ok((_, Some(_)))
        ) && !visibility::docs(conn, member, &[doc_id])
            .await?
            .contains(&doc_id)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The read-only question the client asks before it fills a Ticket form from a Doc.
pub async fn check(
    pool: &PgPool,
    actor: Uuid,
    from: DerivedFrom,
    project_id: Uuid,
) -> Result<SourceAudience, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    source_audience(&mut conn, actor, from, project_id).await
}

/// The same rule inside Ticket creation: a source the creator cannot read is the one refusal that says nothing about it;
/// a wider target is `audience_wider`.
pub async fn require_safe(
    conn: &mut PgConnection,
    actor: Uuid,
    from: DerivedFrom,
    project_id: Uuid,
) -> Result<(), CoreError> {
    match source_audience(conn, actor, from, project_id).await {
        Ok(SourceAudience::Safe) => Ok(()),
        Ok(SourceAudience::Wider) => Err(CoreError::rule(
            "audience_wider",
            "the Project can be read by people who cannot read the Doc the Ticket is made from",
        )),
        Err(CoreError::NotFound) => Err(CoreError::validation(
            "derivedFrom is not a Doc you can read",
        )),
        Err(other) => Err(other),
    }
}
