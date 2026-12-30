//! PFI-360: no new channel takes a name its place already has.
//!
//! A place is one Project's channels, or the Workspace-wide ones (a legacy Team channel without a Project is one of
//! those). Two names are the same without their outer spaces, with runs of spaces as one, in the same Unicode form
//! (NFC: Hangul typed on macOS) and without regard to letter case. Names that already collide stay, so there is no
//! unique index: whoever writes a name takes the place's lock, looks, and writes.
//!
//! Lock order (contract K5.2): permission gate, permission-change lock, **this lock**, then rows.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::CoreError;
use crate::access::CHANNEL_ACCESS;

/// The comparable form of the SQL text `value`.
fn folded(value: &str) -> String {
    format!(r"lower(normalize(regexp_replace(btrim({value}), '\s+', ' ', 'g'), NFC))")
}

/// The lock of the names of one place, to the end of the transaction.
pub(super) async fn lock(
    conn: &mut PgConnection,
    workspace: Uuid,
    project: Option<Uuid>,
) -> Result<(), CoreError> {
    crate::locks::channel_name(conn, workspace, project).await?;
    Ok(())
}

pub(super) async fn same(conn: &mut PgConnection, a: &str, b: &str) -> Result<bool, CoreError> {
    Ok(
        sqlx::query_scalar(&format!("SELECT {} = {}", folded("$1"), folded("$2")))
            .bind(a)
            .bind(b)
            .fetch_one(conn)
            .await?,
    )
}

/// `409 channel_name_taken` when another channel of the place has `name`. Only channels `actor` may already know are
/// looked at (the ones they can read, and every one of a Project they administer): a refusal over a private channel
/// they cannot see would say that it exists. Archived channels count, channels in the trash do not.
pub(super) async fn refuse_taken(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    project: Option<Uuid>,
    except: Option<Uuid>,
    name: &str,
) -> Result<(), CoreError> {
    let project_admin = match project {
        Some(project) => crate::project_role::project_role(conn, project, actor)
            .await?
            .1
            .as_deref()
            .is_some_and(crate::project_role::can_manage),
        None => false,
    };
    let taken: bool = sqlx::query_scalar(&format!(
        "SELECT EXISTS (
             SELECT 1 FROM penfii.channels ch
             JOIN penfii.conversations c ON c.id = ch.id
             LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
             WHERE c.workspace_id = $1 AND ch.project_id IS NOT DISTINCT FROM $3
               AND ch.id IS DISTINCT FROM $4 AND ch.trashed_at IS NULL
               AND ($5 OR {CHANNEL_ACCESS})
               AND {stored} = {wanted})",
        stored = folded("ch.name"),
        wanted = folded("$6"),
    ))
    .bind(workspace)
    .bind(actor)
    .bind(project)
    .bind(except)
    .bind(project_admin)
    .bind(name)
    .fetch_one(conn)
    .await?;
    if taken {
        return Err(CoreError::conflict(
            "channel_name_taken",
            "a channel with this name already exists here",
        ));
    }
    Ok(())
}
