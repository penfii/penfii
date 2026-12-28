//! How `core` uses a database connection.

use sqlx::{PgConnection, Postgres, Transaction};

use crate::error::CoreError;

/// For a read made of several statements, rights included: all of them see one state, so a change that commits meanwhile
/// can neither show what came after the person's access ended nor make a page look like neither live nor in the trash.
/// `restricted::viewer_text` may make the instance key on first use, which this cannot write: a caller that uses it
/// calls [`make_instance_key`] before this.
pub(crate) async fn read_snapshot(
    conn: &mut PgConnection,
) -> Result<Transaction<'_, Postgres>, CoreError> {
    // A sqlx transaction, so a dropped read leaves the connection rolled back.
    let mut tx = sqlx::Connection::begin(conn).await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

/// Makes the instance key, if there is none yet, for a read that may need it inside its read-only snapshot. A failure
/// is left aside: most pages hide no link and need no key, and a database that takes no write must still show them. A
/// page that does need it then fails in `viewer_text`.
pub(crate) async fn make_instance_key(conn: &mut PgConnection) {
    let _ = crate::identity::mfa::instance_key(conn).await;
}
