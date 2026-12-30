//! A PostgreSQL image on a newer system library sorts text by other rules than the indexes were built with
//! (PFI-257). PostgreSQL records the version each database was built with; `admin-cli db-provision` rebuilds the
//! indexes of a database that differs and only then records the new version, and core-api refuses to start until
//! it did.

use std::time::{Duration, Instant};

use sqlx::postgres::PgConnectOptions;
use sqlx::{Connection, PgConnection, PgPool, Row};

/// A database that was rebuilt.
#[derive(Debug)]
pub struct Reindexed {
    pub database: String,
    pub old: String,
    pub new: String,
    pub seconds: u64,
}

/// Recorded and actual version of the database `conn` is in, when they differ.
async fn mismatch(
    conn: &mut PgConnection,
    database: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT datcollversion AS recorded, pg_database_collation_actual_version(oid) AS actual
           FROM pg_database WHERE datname = $1",
    )
    .bind(database)
    .fetch_optional(conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let recorded: Option<String> = row.try_get("recorded")?;
    let actual: Option<String> = row.try_get("actual")?;
    Ok((recorded != actual).then(|| {
        let word = |version: Option<String>| version.unwrap_or_else(|| "none".into());
        (word(recorded), word(actual))
    }))
}

/// What core-api checks before it serves: writing through an index built with other rules can store duplicates.
pub async fn require_collation(pool: &PgPool) -> Result<(), String> {
    let failed = |error: sqlx::Error| format!("cannot read the collation version: {error}");
    let mut conn = pool.acquire().await.map_err(failed)?;
    let database: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&mut *conn)
        .await
        .map_err(failed)?;
    match mismatch(&mut conn, &database).await.map_err(failed)? {
        None => Ok(()),
        Some((old, new)) => Err(format!(
            "database collation version {old} differs from {new}: run db-setup"
        )),
    }
}

/// How many other clients are connected to the same database. One that has just closed its connection can still be
/// listed for a moment, so a number above zero is read again for a few seconds before it counts.
async fn other_sessions(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    let mut left = 20;
    loop {
        let others: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid()
                AND backend_type = 'client backend'",
        )
        .fetch_one(&mut *conn)
        .await?;
        if others == 0 || left == 0 {
            return Ok(others);
        }
        left -= 1;
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Rebuilds the indexes of each of `databases` whose recorded version differs, with a privileged credential. It
/// stops, changing no data, when someone else is connected or a unique index turns out to hold duplicates; a run
/// that was interrupted is repeated by the next one, because the version is recorded last.
pub async fn reindex_changed(
    options: &PgConnectOptions,
    databases: &[&str],
) -> Result<Vec<Reindexed>, String> {
    let mut done = Vec::new();
    for &database in databases {
        let failed = |error: sqlx::Error| format!("{database}: {error}");
        let mut conn = PgConnection::connect_with(&options.clone().database(database))
            .await
            .map_err(failed)?;
        if let Some((old, new)) = mismatch(&mut conn, database).await.map_err(failed)? {
            let others = other_sessions(&mut conn).await.map_err(failed)?;
            if others > 0 {
                return Err(format!(
                    "{database} has to be reindexed and {others} other session(s) are connected to it: stop \
                     Penfii (`docker compose down`, without -v) and every other client, then start again"
                ));
            }
            let started = Instant::now();
            // No time limits, and the server gives the work up when this process is gone, so that the next run
            // does not find it still going.
            for setting in [
                "SET statement_timeout = 0",
                "SET lock_timeout = 0",
                "SET client_connection_check_interval = '2s'",
            ] {
                sqlx::query(setting)
                    .execute(&mut conn)
                    .await
                    .map_err(failed)?;
            }
            // The name of the connected database; it needs no argument.
            sqlx::raw_sql("REINDEX DATABASE")
                .execute(&mut conn)
                .await
                .map_err(|error| reindex_error(database, error))?;
            let statement: String = sqlx::query_scalar(
                "SELECT format('ALTER DATABASE %I REFRESH COLLATION VERSION', current_database())",
            )
            .fetch_one(&mut conn)
            .await
            .map_err(failed)?;
            sqlx::raw_sql(&statement)
                .execute(&mut conn)
                .await
                .map_err(failed)?;
            done.push(Reindexed {
                database: database.to_owned(),
                old,
                new,
                seconds: started.elapsed().as_secs(),
            });
        }
        conn.close().await.map_err(failed)?;
    }
    Ok(done)
}

/// A unique violation is named by its index: those rows must be looked at before anything else runs.
fn reindex_error(database: &str, error: sqlx::Error) -> String {
    match error.as_database_error() {
        Some(db) if db.code().as_deref() == Some("23505") => {
            duplicate_values(database, db.constraint().unwrap_or("(unnamed)"))
        }
        _ => format!("{database}: reindex failed: {error}"),
    }
}

/// The way out is the one of `docs/self-hosting.md`: a restore stops at the same index.
fn duplicate_values(database: &str, index: &str) -> String {
    format!(
        "{database}: the unique index {index} holds duplicate values; no data was changed. Keep core-api stopped and \
         remove the duplicates in the database that is running, as docs/self-hosting.md says under \"holds duplicate \
         values\", then start again. Restoring a backup does not help: it stops at the same index"
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn duplicate_values_send_the_operator_to_the_documented_clean_up() {
        let message = super::duplicate_values("penfii", "users_email_key");
        assert!(
            message.contains("the unique index users_email_key holds duplicate values"),
            "{message}"
        );
        assert!(message.contains("docs/self-hosting.md"), "{message}");
        assert!(
            !message.contains("restore the backup"),
            "a restore stops at the same index: {message}"
        );
        let guide = include_str!("../../../../docs/self-hosting.md");
        assert!(
            guide.contains("holds duplicate values`,**")
                && guide.contains("Remove the duplicates in the database that is running"),
            "the section the message names is in the guide"
        );
    }
}
