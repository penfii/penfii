use super::{
    check_visibility, emit_doc, load_page, lock_readable, manager_count, page_json,
    readable_rights, rights_of,
};
use crate::error::CoreError;
use crate::events;
use crate::visibility::{self, Share};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::{BTreeSet, HashMap, HashSet};
use uuid::Uuid;

const MAX_PARTICIPANTS: usize = 500;

/// Share-locked, so a removal (which revokes participant rows) is ordered before or after this write.
pub(super) async fn active_members(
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
pub(super) async fn clean_participants(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    participants: &[(Uuid, String)],
) -> Result<Vec<(Uuid, String)>, CoreError> {
    let merged = merge_participants(participants)?;
    require_members(conn, workspace_id, &merged).await?;
    Ok(merged)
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

    crate::platform::permission_admin_lock(
        conn,
        crate::platform::ChangeOf::Doc(page_id),
        Some(actor),
    )
    .await?;
    // PFI-334: the rights before the row, which a long deletion may hold, and again under its lock.
    let refusal = if share.is_some() {
        "you cannot change who can see this page"
    } else {
        "you cannot change the participants"
    };
    if !readable_rights(conn, actor, page_id, false).await?.1.manage {
        return Err(CoreError::forbidden(refusal));
    }
    let (workspace, rights) = lock_readable(conn, actor, page_id).await?;
    if !rights.manage {
        return Err(CoreError::forbidden(refusal));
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
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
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
