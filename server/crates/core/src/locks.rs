//! Every advisory lock the server takes, and the order they are taken in (PFI-311). All are held to the end of the
//! transaction. A statement outside this module that takes one fails the test `advisory_locks_are_taken_in_one_place`.
//!
//! Order (contract K5.2 and PFI-210): the permission gate first; then the lock of permission changes; then the lock of
//! channel names; then the Project (its state key, then its row, then the rows under it). The lock of a Project's
//! channels comes after the one of permission changes, the Doc tree lock after the gate. The gate also comes
//! before every other lock here: an Automation step holds it exclusively while it works, and a command that held one of
//! those while asking for the gate could wait for a step that waits for it. The Doc tree and a Project are taken in both
//! orders; that is safe only while whoever holds a Project exclusively does not ask for the Doc tree afterwards.
//!
//! Builds with `test-hooks` (the integration tests) write down in the transaction which locks it holds and refuse one
//! taken against this order. Taking one that is held already is free, as it is in PostgreSQL. The check knows
//! kinds, not keys: a second gate or Project of another id is not seen, so take several at once, in the order of their
//! ids. Row locks taken by a plain statement, a foreign key or a trigger are not seen; the tests of the pairs that race
//! cover those.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CoreError;

/// The locks whose order is checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lock {
    Gate,
    PermissionChange,
    ChannelName,
    Project,
    DocTree,
    DirectMessage,
    ProjectChannels,
    AutomationActor,
    Favorites,
    RecentVisits,
    ReadMarker,
    Bootstrap,
}

// The order itself is only looked at by the builds that check it.
#[cfg(any(test, feature = "test-hooks"))]
impl Lock {
    const ALL: [Lock; 12] = [
        Lock::Gate,
        Lock::PermissionChange,
        Lock::ChannelName,
        Lock::Project,
        Lock::DocTree,
        Lock::DirectMessage,
        Lock::ProjectChannels,
        Lock::AutomationActor,
        Lock::Favorites,
        Lock::RecentVisits,
        Lock::ReadMarker,
        Lock::Bootstrap,
    ];

    fn bit(self) -> u32 {
        1 << self as u32
    }

    /// The locks a transaction must not hold yet when it first takes this one.
    fn comes_before(self) -> &'static [Lock] {
        match self {
            Lock::Gate => &Lock::ALL,
            Lock::PermissionChange => &[Lock::ChannelName, Lock::Project],
            Lock::ChannelName => &[Lock::Project],
            _ => &[],
        }
    }
}

/// The lock that should have been taken after `taking` and is held already, if there is one. `held` has a bit per lock.
#[cfg(any(test, feature = "test-hooks"))]
fn against_the_order(held: u32, taking: Lock) -> Option<Lock> {
    if held & taking.bit() != 0 {
        return None;
    }
    taking
        .comes_before()
        .iter()
        .copied()
        .find(|later| *later != taking && held & later.bit() != 0)
}

#[cfg(feature = "test-hooks")]
async fn note(conn: &mut PgConnection, taking: Lock) -> Result<(), CoreError> {
    let held: Option<String> =
        sqlx::query_scalar("SELECT current_setting('penfii.locks_held', true)")
            .fetch_one(&mut *conn)
            .await?;
    let held: u32 = held.and_then(|held| held.parse().ok()).unwrap_or(0);
    if let Some(later) = against_the_order(held, taking) {
        return Err(CoreError::Internal(format!(
            "lock order: {taking:?} taken while {later:?} is held"
        )));
    }
    // Local to the transaction, and undone with a rolled back savepoint, like the locks themselves.
    sqlx::query("SELECT set_config('penfii.locks_held', $1, true)")
        .bind((held | taking.bit()).to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

#[cfg(not(feature = "test-hooks"))]
async fn note(_: &mut PgConnection, _: Lock) -> Result<(), CoreError> {
    Ok(())
}

/// The Workspace's permission gate, shared: every change of who may read or write.
pub async fn gate_shared(conn: &mut PgConnection, workspace: Uuid) -> Result<(), CoreError> {
    note(conn, Lock::Gate).await?;
    sqlx::query("SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key($1))")
        .bind(workspace)
        .execute(conn)
        .await?;
    Ok(())
}

/// The gate exclusively, if it is free: an Automation step.
pub async fn try_gate(conn: &mut PgConnection, workspace: Uuid) -> Result<bool, CoreError> {
    let held: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(penfii.permission_gate_key($1))")
            .bind(workspace)
            .fetch_one(&mut *conn)
            .await?;
    if held {
        note(conn, Lock::Gate).await?;
    }
    Ok(held)
}

/// One command that changes rights at a time per Workspace (PFI-334).
pub async fn permission_change(conn: &mut PgConnection, workspace: Uuid) -> Result<(), CoreError> {
    note(conn, Lock::PermissionChange).await?;
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('penfii.permission_change:' || $1::text, 0))",
    )
    .bind(workspace)
    .execute(conn)
    .await?;
    Ok(())
}

/// The names of the channels of one place (PFI-360).
pub async fn channel_name(
    conn: &mut PgConnection,
    workspace: Uuid,
    project: Option<Uuid>,
) -> Result<(), CoreError> {
    note(conn, Lock::ChannelName).await?;
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended(
             'penfii.channel_name:' || $1::text || ':' || COALESCE($2::text, ''), 0))",
    )
    .bind(workspace)
    .bind(project)
    .execute(conn)
    .await?;
    Ok(())
}

/// A writer's shared hold of a Project's state: an archive or trash waits for it.
pub async fn project_shared(conn: &mut PgConnection, project: Uuid) -> Result<(), CoreError> {
    note(conn, Lock::Project).await?;
    sqlx::query("SELECT pg_advisory_xact_lock_shared(penfii.project_state_key($1))")
        .bind(project)
        .execute(conn)
        .await?;
    Ok(())
}

/// A Project's state exclusively, if no writer is under way: an archive or trash.
pub async fn try_project(conn: &mut PgConnection, project: Uuid) -> Result<bool, CoreError> {
    let held: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(penfii.project_state_key($1))")
            .bind(project)
            .fetch_one(&mut *conn)
            .await?;
    if held {
        note(conn, Lock::Project).await?;
    }
    Ok(held)
}

/// One edit of a Workspace's Doc tree at a time.
pub async fn doc_tree(conn: &mut PgConnection, workspace: Uuid) -> Result<(), CoreError> {
    note(conn, Lock::DocTree).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('doc-tree:' || $1::text, 0))")
        .bind(workspace)
        .execute(conn)
        .await?;
    Ok(())
}

/// The read marker of one person in one place: deliveries share it, marking takes it alone.
pub async fn read_marker(
    conn: &mut PgConnection,
    user: Uuid,
    target: Uuid,
    delivery: bool,
) -> Result<(), CoreError> {
    note(conn, Lock::ReadMarker).await?;
    let sql = if delivery {
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('penfii.read:' || $1::text || ':' || $2::text, 0))"
    } else {
        "SELECT pg_advisory_xact_lock(hashtextextended('penfii.read:' || $1::text || ':' || $2::text, 0))"
    };
    sqlx::query(sql)
        .bind(user)
        .bind(target)
        .execute(conn)
        .await?;
    Ok(())
}

/// A lock named by a whole string.
async fn named(conn: &mut PgConnection, lock: Lock, name: String) -> Result<(), CoreError> {
    note(conn, lock).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(name)
        .execute(conn)
        .await?;
    Ok(())
}

/// The direct message of one set of people; `key` names the Workspace and the set.
pub async fn direct_message(conn: &mut PgConnection, key: String) -> Result<(), CoreError> {
    named(conn, Lock::DirectMessage, key).await
}

pub async fn automation_actor(conn: &mut PgConnection, workspace: Uuid) -> Result<(), CoreError> {
    named(
        conn,
        Lock::AutomationActor,
        format!("automation-actor:{workspace}"),
    )
    .await
}

pub async fn project_channels(conn: &mut PgConnection, project: Uuid) -> Result<(), CoreError> {
    named(
        conn,
        Lock::ProjectChannels,
        format!("project-channels:{project}"),
    )
    .await
}

pub async fn favorites(
    conn: &mut PgConnection,
    user: Uuid,
    workspace: Uuid,
) -> Result<(), CoreError> {
    named(
        conn,
        Lock::Favorites,
        format!("favorites:{user}:{workspace}"),
    )
    .await
}

pub async fn recent_visits(
    conn: &mut PgConnection,
    user: Uuid,
    workspace: Uuid,
) -> Result<(), CoreError> {
    named(
        conn,
        Lock::RecentVisits,
        format!("recent_visits:{user}:{workspace}"),
    )
    .await
}

/// The first Workspace of an installation is made once.
pub async fn workspace_bootstrap(conn: &mut PgConnection) -> Result<(), CoreError> {
    note(conn, Lock::Bootstrap).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('penfii.workspace_bootstrap'))")
        .execute(conn)
        .await?;
    Ok(())
}

/// The development seed (`admin-cli`), run once at a time.
pub async fn dev_seed(conn: &mut PgConnection) -> Result<(), CoreError> {
    note(conn, Lock::Bootstrap).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(4815162342)")
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(locks: &[Lock]) -> u32 {
        locks.iter().fold(0, |held, lock| held | lock.bit())
    }

    #[test]
    fn the_order_and_what_is_free() {
        let order = [
            Lock::Gate,
            Lock::PermissionChange,
            Lock::ChannelName,
            Lock::Project,
        ];
        for (at, lock) in order.iter().enumerate() {
            assert_eq!(against_the_order(held(&order[..at]), *lock), None);
            for later in &order[at + 1..] {
                assert_eq!(against_the_order(held(&[*later]), *lock), Some(*later));
                // Held already: PostgreSQL gives it again without waiting.
                assert_eq!(against_the_order(held(&[*later, *lock]), *lock), None);
            }
        }
        for lock in Lock::ALL.into_iter().skip(1) {
            assert_eq!(against_the_order(held(&[lock]), Lock::Gate), Some(lock));
        }
        // Every lock has its own bit, in the order of `ALL`.
        assert_eq!(held(&Lock::ALL), (1 << Lock::ALL.len()) - 1);
    }
}
