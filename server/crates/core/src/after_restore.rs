//! What `admin-cli after-restore` does once a backup is back (PFI-294). A restored database goes on counting where the
//! backup was, so it would give numbers again that somebody already holds for other content: a change position kept by an
//! AI app or an open tab, or the revision an unsaved edit started from. This moves every such counter on by a random
//! step, in one transaction. A position from before the restore is then outside the feed, and its reader is told to
//! read again; a write with a revision from before it is a `version_conflict`.
//!
//! The steps come from the system's random source and not from the clock: a clock that was wrong once, or the same backup
//! restored twice, would give the same numbers again. Content, `updated_at`, history rows and events stay as they are, so
//! a Ticket's history has a gap in its numbers: "the previous revision" is the greatest one below, never `n - 1`.

use rand::Rng;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::error::CoreError;

/// How far one run moves the counters.
#[derive(Debug, Clone, Copy)]
pub struct Steps {
    /// Change numbers and access versions.
    changes: i64,
    /// Revisions and versions.
    revisions: i64,
}

impl Steps {
    pub const CHANGES: std::ops::Range<i64> = 1 << 40..1 << 41;
    pub const REVISIONS: std::ops::Range<i64> = 100_000..1_000_000;

    fn random() -> Steps {
        let mut system = rand::rngs::OsRng;
        Steps {
            changes: system.gen_range(Self::CHANGES),
            revisions: system.gen_range(Self::REVISIONS),
        }
    }

    /// Steps that are not random, for a test. `None` outside of the ranges a run draws from.
    pub fn exactly(changes: i64, revisions: i64) -> Option<Steps> {
        (Self::CHANGES.contains(&changes) && Self::REVISIONS.contains(&revisions))
            .then_some(Steps { changes, revisions })
    }
}

/// A value that people or agents send back to say which state they changed.
pub struct Compared {
    pub table: &'static str,
    pub column: &'static str,
    /// The rows are of a Project (`project_id`, which may be null), and its write guard watches them.
    guarded: bool,
    /// The greatest value it may have.
    limit: i64,
}

/// The greatest integer that JavaScript, and so every client, reads exactly.
const SAFE_INTEGER: i64 = (1 << 53) - 1;

const fn guarded(table: &'static str, column: &'static str) -> Compared {
    Compared {
        table,
        column,
        guarded: true,
        limit: SAFE_INTEGER,
    }
}

const fn plain(table: &'static str, column: &'static str) -> Compared {
    Compared {
        guarded: false,
        ..guarded(table, column)
    }
}

/// Every compared value that several people change, and the number of a profile photo, under which other people's browsers
/// keep it. What only its owner changes (messages, comments, drafts, the Inbox, personal settings) stays. A test requires
/// every numbered column of the schema to be here, among the positions or in its list of those that stay.
pub const COMPARED: [Compared; 18] = [
    guarded("tickets", "revision_no"),
    plain("doc_pages", "revision_no"),
    guarded("sprints", "version"),
    guarded("milestones", "version"),
    guarded("project_views", "version"),
    guarded("workflows", "version"),
    guarded("workflow_drafts", "base_version"),
    guarded("ticket_templates", "version"),
    plain("doc_templates", "version"),
    guarded("label_groups", "version"),
    guarded("ticket_mirrors", "version"),
    guarded("project_calendars", "version"),
    plain("workspace_ticket_fields", "version"),
    guarded("sprint_archive_schedules", "version"),
    plain("workspace_mcp_policy", "version"),
    plain("workspace_trash_settings", "version"),
    plain("users", "avatar_revision"),
    Compared {
        limit: i32::MAX as i64,
        ..guarded("automation_rules", "draft_revision")
    },
];

/// The counters of change positions: their name, the rows, and the greatest value there is.
const POSITIONS: [(&str, &str); 4] = [
    (
        "projects.change_floor",
        "SELECT count(*), coalesce(max(greatest(p.change_floor, (SELECT max(change_seq) FROM penfii.project_ticket_changes WHERE project_id = p.id))), 0)
         FROM penfii.projects p",
    ),
    (
        "conversations.last_change_seq",
        "SELECT count(*), coalesce(max(last_change_seq), 0) FROM penfii.conversations",
    ),
    (
        "conversations.last_message_seq",
        "SELECT count(*) FILTER (WHERE last_message_seq > 0), coalesce(max(last_message_seq), 0) FROM penfii.conversations",
    ),
    (
        "workspace_access_versions.version",
        "SELECT count(*), coalesce(max(v.version), 0) FROM penfii.workspaces w
         LEFT JOIN penfii.workspace_access_versions v ON v.workspace_id = w.id",
    ),
];

/// Moves the counters, or with `apply: false` only counts them. Returns the rows of each one. Refuses, and changes
/// nothing, when a counter could pass the greatest number it can hold.
pub async fn run(pool: &PgPool, apply: bool) -> Result<Vec<(String, u64)>, CoreError> {
    run_with(pool, apply, Steps::random()).await
}

/// [`run`] with the steps given.
pub async fn run_with(
    pool: &PgPool,
    apply: bool,
    steps: Steps,
) -> Result<Vec<(String, u64)>, CoreError> {
    let mut tx = pool.begin().await?;
    if !apply {
        sqlx::query("SET TRANSACTION READ ONLY")
            .execute(&mut *tx)
            .await?;
    }
    // One statement moves a whole table, which the runtime role's limit for a request may be too short for. The limit on
    // waiting for a lock stays: if core-api still writes, this ends and nothing was changed.
    sqlx::query("SET LOCAL statement_timeout = 0")
        .execute(&mut *tx)
        .await?;
    let mut counted = Vec::new();
    for (name, sql) in POSITIONS {
        let greatest_step = Steps::CHANGES.end;
        counted.push(count(&mut tx, name.to_owned(), sql, SAFE_INTEGER - greatest_step).await?);
    }
    for Compared {
        table,
        column,
        limit,
        ..
    } in COMPARED
    {
        let sql =
            format!("SELECT count(*), coalesce(max({column}), 0)::bigint FROM penfii.{table}");
        let greatest_step = Steps::REVISIONS.end;
        let name = format!("{table}.{column}");
        counted.push(count(&mut tx, name, &sql, limit - greatest_step).await?);
    }
    if apply {
        move_positions(&mut tx, steps.changes).await?;
        move_compared(&mut tx, steps.revisions).await?;
    }
    tx.commit().await?;
    Ok(counted)
}

async fn count(
    conn: &mut PgConnection,
    name: String,
    sql: &str,
    most: i64,
) -> Result<(String, u64), CoreError> {
    let (rows, greatest): (i64, i64) = sqlx::query_as(sql).fetch_one(conn).await?;
    if greatest >= most {
        return Err(CoreError::conflict(
            "counter_exhausted",
            format!("{name} is at {greatest} and cannot be moved on; nothing was changed"),
        ));
    }
    Ok((name, rows.unsigned_abs()))
}

/// The feeds start again after a number nobody has: their rows stay, below the floor.
async fn move_positions(conn: &mut PgConnection, step: i64) -> Result<(), CoreError> {
    for sql in [
        "UPDATE penfii.projects p
         SET change_floor = greatest(p.change_floor, (SELECT max(change_seq) FROM penfii.project_ticket_changes WHERE project_id = p.id)) + 1 + $1",
        // A message number is held too: "read up to here", "what came after this one". 0 stays: such a conversation has no
        // message, and a DM without one is not listed.
        "UPDATE penfii.conversations SET last_change_seq = last_change_seq + 1 + $1, replay_floor_seq = last_change_seq + 1 + $1,
                last_message_seq = CASE WHEN last_message_seq > 0 THEN last_message_seq + 1 + $1 ELSE 0 END",
        // A Workspace has no row until the first change of access.
        "INSERT INTO penfii.workspace_access_versions AS v (workspace_id, version) SELECT id, $1 FROM penfii.workspaces
         ON CONFLICT (workspace_id) DO UPDATE SET version = v.version + $1",
    ] {
        sqlx::query(sql).bind(step).execute(&mut *conn).await?;
    }
    Ok(())
}

async fn move_compared(conn: &mut PgConnection, step: i64) -> Result<(), CoreError> {
    let closed: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.projects WHERE archived_at IS NOT NULL OR trashed_at IS NOT NULL ORDER BY id",
    )
    .fetch_all(&mut *conn)
    .await?;
    for Compared {
        table,
        column,
        guarded,
        ..
    } in COMPARED
    {
        let set = format!("UPDATE penfii.{table} SET {column} = {column} + $1");
        if guarded {
            sqlx::query(&format!(
                "{set} WHERE project_id IS NULL OR project_id <> ALL($2)"
            ))
            .bind(step)
            .bind(&closed)
            .execute(&mut *conn)
            .await?;
        } else {
            sqlx::query(&set).bind(step).execute(&mut *conn).await?;
        }
    }
    // Archived Projects and those in the trash refuse every write but that of a transaction that names them.
    for project_id in closed {
        crate::erasure::allow_closed_project(conn, project_id).await?;
        for Compared { table, column, .. } in COMPARED.iter().filter(|c| c.guarded) {
            sqlx::query(&format!(
                "UPDATE penfii.{table} SET {column} = {column} + $1 WHERE project_id = $2"
            ))
            .bind(step)
            .bind(project_id)
            .execute(&mut *conn)
            .await?;
        }
    }
    Ok(())
}
