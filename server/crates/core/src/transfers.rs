//! Short-lived credentials to move the bytes of one file, for a client that cannot pass them inside a tool call.
//!
//! A credential names one file and one direction. Its secret is a random 256-bit value that exists in clear only in
//! the answer that issues it (only its hash is stored) and is redeemed at `/v1/transfers/<secret>`. It adds no
//! permission of its own: each time it is used the person must still be an active member of the Workspace, the MCP
//! grant that asked for it (if any) must be live and allowed by the current policy, and the file must still be what the credential was for. The bytes go
//! through the same paths as any other upload or download, so the size limit, the memory budget, the type check, the
//! quarantine and the audit are those of the web app.
//!
//! * An **upload** credential lives for [`UPLOAD_TTL_SECONDS`] and ends when the upload is finished: a retry before
//!   that is allowed (the upload is still open), and the same credential used again after it answers with the file
//!   that was made and stores nothing.
//! * A **download** credential lives for [`DOWNLOAD_TTL_SECONDS`] and may be used any number of times in that time (a
//!   ranged download is several requests). Rights are looked at again on every use.

use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::CoreError;
use crate::files::{self, StoredFile};
use crate::limits::Limits;
use crate::oauth::policy::{self, PolicyDefaults, RiskClass};

/// How long an upload credential may be used. An upload of the largest allowed file must be able to finish in it.
pub const UPLOAD_TTL_SECONDS: i64 = 600;
/// How long a download credential may be used.
pub const DOWNLOAD_TTL_SECONDS: i64 = 300;

/// A credential just issued: the secret (shown once) and when it stops working.
#[derive(Debug, Clone)]
pub struct Issued {
    pub secret: String,
    pub expires_at: DateTime<Utc>,
}

/// What an open upload credential allows.
#[derive(Debug, Clone)]
pub struct UploadTicket {
    pub transfer_id: Uuid,
    pub actor: Uuid,
    pub file_id: Uuid,
    pub byte_size: i64,
}

/// What an open download credential allows.
#[derive(Debug, Clone)]
pub struct DownloadTicket {
    pub actor: Uuid,
    pub file_id: Uuid,
}

/// What an upload credential authorizes after it is checked.
#[derive(Debug)]
pub enum Upload {
    Pending(UploadTicket),
    Done(StoredFile),
}

/// Why a credential does not open.
#[derive(Debug)]
pub enum Closed {
    /// No such credential (also what a wrong guess gets).
    Unknown,
    /// It was valid and no longer is: expired, revoked, or its person, grant or file went away.
    Gone,
    /// The lookup failed before the credential could be checked.
    Failed(CoreError),
}

impl From<CoreError> for Closed {
    fn from(error: CoreError) -> Self {
        Self::Failed(error)
    }
}

fn hash(secret: &str) -> Vec<u8> {
    crate::identity::token_hash(secret)
}

async fn issue(
    conn: &mut sqlx::PgConnection,
    actor: Uuid,
    workspace: Uuid,
    file_id: Uuid,
    kind: &str,
    grant: Option<Uuid>,
    ttl_seconds: i64,
) -> Result<Issued, CoreError> {
    // Old rows are cleared as new ones are made, so the table does not grow without a worker.
    sqlx::query("DELETE FROM penfii.file_transfers WHERE expires_at < now() - interval '1 day'")
        .execute(&mut *conn)
        .await?;
    let (secret, token_hash) = crate::identity::new_secret();
    let expires_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() + make_interval(secs => $1)")
        .bind(ttl_seconds as f64)
        .fetch_one(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO penfii.file_transfers
            (id, token_hash, user_id, workspace_id, file_id, kind, grant_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(Uuid::new_v4())
    .bind(token_hash)
    .bind(actor)
    .bind(workspace)
    .bind(file_id)
    .bind(kind)
    .bind(grant)
    .bind(expires_at)
    .execute(&mut *conn)
    .await?;
    // The audit entry says that a credential was issued, for whom and for which file: never the secret.
    crate::admin::audit(
        conn,
        workspace,
        Some(actor),
        "file.transfer_issued",
        "FILE",
        file_id,
        json!({"direction": kind, "ttlSeconds": ttl_seconds, "grantId": grant}),
    )
    .await?;
    Ok(Issued { secret, expires_at })
}

/// Starts an upload of `byte_size` bytes and issues the credential to send them with. `grant` is the MCP grant that
/// asked, so that revoking the grant stops the credential.
pub async fn issue_upload(
    pool: &PgPool,
    limits: &Limits,
    actor: Uuid,
    workspace: Uuid,
    filename: &str,
    byte_size: i64,
    grant: Option<Uuid>,
) -> Result<(StoredFile, Issued), CoreError> {
    let file = files::begin_upload(pool, limits, actor, workspace, filename, byte_size).await?;
    let mut tx = pool.begin().await?;
    let issued = issue(
        &mut tx,
        actor,
        workspace,
        file.id,
        "UPLOAD",
        grant,
        UPLOAD_TTL_SECONDS,
    )
    .await?;
    tx.commit().await?;
    Ok((file, issued))
}

/// Issues the credential to read a file the person may open now, and says what the file is.
pub async fn issue_download(
    pool: &PgPool,
    actor: Uuid,
    file_id: Uuid,
    grant: Option<Uuid>,
) -> Result<(StoredFile, Issued), CoreError> {
    // Whether the person may read it is decided by the same rule as any read of the file.
    files::locate_readable(pool, actor, file_id).await?;
    let mut tx = pool.begin().await?;
    let file = files::load_file(&mut tx, file_id)
        .await?
        .ok_or(CoreError::NotFound)?;
    let issued = issue(
        &mut tx,
        actor,
        file.workspace_id,
        file_id,
        "DOWNLOAD",
        grant,
        DOWNLOAD_TTL_SECONDS,
    )
    .await?;
    tx.commit().await?;
    Ok((file, issued))
}

#[derive(sqlx::FromRow)]
struct Found {
    id: Uuid,
    user_id: Uuid,
    workspace_id: Uuid,
    file_id: Uuid,
    grant_id: Option<Uuid>,
    live: bool,
    used: bool,
}

/// The credential for `secret` and `kind`, and whether it is still good: not expired or revoked, its person still an
/// active member of the Workspace, its grant (if any) not revoked.
async fn load(
    pool: &PgPool,
    secret: &str,
    kind: &str,
    defaults: Option<PolicyDefaults>,
    risk: RiskClass,
) -> Result<Found, Closed> {
    let row = sqlx::query_as::<_, Found>(
        "SELECT t.id, t.user_id, t.workspace_id, t.file_id, t.grant_id, t.used_at IS NOT NULL AS used,
                (t.expires_at > now() AND t.revoked_at IS NULL
                 AND EXISTS (SELECT 1 FROM penfii.users u WHERE u.id = t.user_id AND u.disabled_at IS NULL)
                 AND EXISTS (SELECT 1 FROM penfii.workspace_members m
                             WHERE m.workspace_id = t.workspace_id AND m.user_id = t.user_id AND m.state = 'ACTIVE')
                 AND (t.grant_id IS NULL OR EXISTS (SELECT 1 FROM penfii.oauth_grants g
                                                    WHERE g.id = t.grant_id AND g.revoked_at IS NULL))) AS live
         FROM penfii.file_transfers t
         WHERE t.token_hash = $1 AND t.kind = $2",
    )
    .bind(hash(secret))
    .bind(kind)
    .fetch_optional(pool)
    .await
    .map_err(CoreError::from)?
    .ok_or(Closed::Unknown)?;
    if !row.live {
        return Err(Closed::Gone);
    }
    if row.grant_id.is_some() {
        let defaults = defaults.ok_or(Closed::Gone)?;
        if !policy::effective(pool, defaults, row.workspace_id)
            .await?
            .allows(risk)
        {
            return Err(Closed::Gone);
        }
    }
    Ok(row)
}

/// Opens an upload credential, or returns the file it already made while the credential is live.
pub async fn open_upload(
    pool: &PgPool,
    secret: &str,
    defaults: Option<PolicyDefaults>,
) -> Result<Upload, Closed> {
    let row = load(pool, secret, "UPLOAD", defaults, RiskClass::Write).await?;
    let mut conn = pool.acquire().await.map_err(CoreError::from)?;
    let file = files::load_file(&mut conn, row.file_id)
        .await?
        .filter(|file| !file.deleted)
        .ok_or(Closed::Gone)?;
    if row.used || file.state != "UPLOADING" {
        // A concurrent ordinary upload may finish the file without marking the credential.
        return Ok(Upload::Done(file));
    }
    Ok(Upload::Pending(UploadTicket {
        transfer_id: row.id,
        actor: row.user_id,
        file_id: row.file_id,
        byte_size: file.byte_size,
    }))
}

/// The upload this credential was for is finished: it ends here, whatever time it has left.
pub async fn upload_finished(pool: &PgPool, transfer_id: Uuid) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.file_transfers SET used_at = now() WHERE id = $1 AND used_at IS NULL",
    )
    .bind(transfer_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Opens a download credential. The person's right to read the file is decided again by the caller
/// ([`files::locate_readable`]) on every use.
pub async fn open_download(
    pool: &PgPool,
    secret: &str,
    defaults: Option<PolicyDefaults>,
) -> Result<DownloadTicket, Closed> {
    let row = load(pool, secret, "DOWNLOAD", defaults, RiskClass::Read).await?;
    Ok(DownloadTicket {
        actor: row.user_id,
        file_id: row.file_id,
    })
}

/// Ends every credential of a file (a deleted or replaced file); expiry would end them anyway.
pub async fn revoke_for_file(pool: &PgPool, file_id: Uuid) -> Result<(), CoreError> {
    sqlx::query("UPDATE penfii.file_transfers SET revoked_at = now() WHERE file_id = $1 AND revoked_at IS NULL")
        .bind(file_id)
        .execute(pool)
        .await?;
    Ok(())
}
