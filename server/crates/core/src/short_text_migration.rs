//! The data step of PFI-106: the short text fields that were plain text (a sprint's goal, a milestone's and a Team's and a
//! channel's description, the reason of a status change) are Markdown from this release on. Text that was typed before keeps
//! the meaning it had (its `*` and `_` and `#` show as typed) by being stored as [`escape_plain`] of itself (decision M3).
//!
//! `admin-cli migrate` calls [`run`] after the SQL migrations. One step per field, in batches of one transaction each: the
//! rows of a batch and the cursor in `penfii.data_steps` change together, so a crashed run resumes after the last batch, a
//! batch is never applied twice and a finished step (`completed_at`) is never run again. Text written after the step, which
//! is already Markdown, is therefore never escaped. The columns are not touched otherwise: no version, no timestamp, no event.

use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::legacy_markdown::escape_plain;

/// One field: the rows are read in `id` order, the text is rewritten in place.
struct Field {
    /// The name of the step in `penfii.data_steps`.
    step: &'static str,
    table: &'static str,
    /// The expression that reads the text and a condition on the rows that hold some.
    read: &'static str,
    /// Writes `$2` into the field of the row `$1`.
    write: &'static str,
    filter: &'static str,
}

const FIELDS: [Field; 5] = [
    Field {
        step: "markdown-short-text:sprints.goal",
        table: "sprints",
        read: "goal",
        write: "UPDATE penfii.sprints SET goal = $2 WHERE id = $1",
        filter: "goal IS NOT NULL",
    },
    Field {
        step: "markdown-short-text:milestones.description",
        table: "milestones",
        read: "description",
        write: "UPDATE penfii.milestones SET description = $2 WHERE id = $1",
        filter: "description IS NOT NULL",
    },
    Field {
        step: "markdown-short-text:teams.description",
        table: "teams",
        read: "description",
        write: "UPDATE penfii.teams SET description = $2 WHERE id = $1",
        filter: "description IS NOT NULL",
    },
    Field {
        step: "markdown-short-text:channels.description",
        table: "channels",
        read: "description",
        write: "UPDATE penfii.channels SET description = $2 WHERE id = $1",
        filter: "description IS NOT NULL",
    },
    Field {
        step: "markdown-short-text:activity_entries.reason",
        table: "activity_entries",
        read: "data->>'reason'",
        write: "UPDATE penfii.activity_entries SET data = jsonb_set(data, '{reason}', to_jsonb($2::text)) WHERE id = $1",
        filter: "activity_kind = 'ticket.status_changed' AND jsonb_typeof(data->'reason') = 'string'",
    },
];

/// How many rows one transaction rewrites.
pub const BATCH: i64 = 500;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// `(step, rows rewritten)` of the steps this run did (a finished step is not listed).
    pub rewritten: Vec<(&'static str, u64)>,
}

/// Runs every unfinished step. Safe to repeat and to stop at any time.
pub async fn run(pool: &PgPool, batch: i64) -> Result<Report, sqlx::Error> {
    let mut report = Report::default();
    for field in &FIELDS {
        let done: Option<bool> = sqlx::query_scalar(
            "SELECT completed_at IS NOT NULL FROM penfii.data_steps WHERE name = $1",
        )
        .bind(field.step)
        .fetch_optional(pool)
        .await?;
        if done == Some(true) {
            continue;
        }
        let mut count = 0;
        loop {
            let mut tx = pool.begin().await?;
            // The row of the step is locked for the batch: two `migrate` runs never rewrite the same rows.
            sqlx::query(
                "INSERT INTO penfii.data_steps (name) VALUES ($1) ON CONFLICT (name) DO NOTHING",
            )
            .bind(field.step)
            .execute(&mut *tx)
            .await?;
            let (cursor, completed): (Option<Uuid>, bool) = sqlx::query_as(
                "SELECT cursor, completed_at IS NOT NULL FROM penfii.data_steps WHERE name = $1 FOR UPDATE",
            )
            .bind(field.step)
            .fetch_one(&mut *tx)
            .await?;
            if completed {
                tx.commit().await?;
                break;
            }
            let rows = sqlx::query(&format!(
                "SELECT id, {read} AS text FROM penfii.{table} WHERE {filter} AND ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT $2",
                read = field.read,
                table = field.table,
                filter = field.filter,
            ))
            .bind(cursor)
            .bind(batch.max(1))
            .fetch_all(&mut *tx)
            .await?;
            let mut last = None;
            for row in &rows {
                let id: Uuid = row.try_get("id")?;
                let text: Option<String> = row.try_get("text")?;
                last = Some(id);
                let Some(text) = text.filter(|text| !text.is_empty()) else {
                    continue;
                };
                sqlx::query(field.write)
                    .bind(id)
                    .bind(escape_plain(&text))
                    .execute(&mut *tx)
                    .await?;
                count += 1;
            }
            if rows.len() as i64 >= batch.max(1) {
                sqlx::query("UPDATE penfii.data_steps SET cursor = $2 WHERE name = $1")
                    .bind(field.step)
                    .bind(last)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
            } else {
                sqlx::query("UPDATE penfii.data_steps SET cursor = $2, completed_at = now() WHERE name = $1")
                    .bind(field.step)
                    .bind(last)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                break;
            }
        }
        report.rewritten.push((field.step, count));
    }
    Ok(report)
}
