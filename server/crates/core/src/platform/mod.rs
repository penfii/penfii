//! Command receipts. The command function owns the surrounding transaction.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CoreError;

#[derive(Debug, Clone)]
pub enum ChangeNotice {
    Conversation {
        conversation_id: Uuid,
        /// The Workspace of the conversation: a user socket drops the notices of Workspaces its person is not in before any query.
        workspace_id: Uuid,
        change_seq: i64,
        message_id: Uuid,
        message_version: i64,
        change_kind: String,
    },
    /// A person's Inbox changed; the user socket tells their client to look again.
    Inbox { user_id: Uuid },
    /// A person lost (or may have lost) access: sockets they hold close, and reopen only if the
    /// next access check passes.
    Access { user_id: Uuid },
    /// A web session of this person ended (signed out, signed out from another device, a changed password, two-step sign-in
    /// turned on, the account disabled). Every open socket of the person looks at its own session at once instead of at
    /// its next timed check; the ones whose session is still live stay. It carries only the person's id.
    Session { user_id: Uuid },
    /// What a person can see changed: the channels (they were put into one, or left one) or the
    /// Docs they take part in (added to or removed from a page's participants). The user socket
    /// tells their client to read its Space and the titles of what it shows again.
    Space { user_id: Uuid },
    /// Many Tickets of a Project changed at once (a Sprint's finished work was archived): the board
    /// of that Project looks again. It carries nobody's data, so it is checked like a Project change.
    Project {
        project_id: Uuid,
        /// The browser's mark of the write that caused this (`X-Penfii-Write-Id`), when a request carried one: the
        /// Project socket passes it on, so the tab that wrote, and read again after the answer, can tell its own echo.
        write_id: Option<WriteId>,
    },
    /// A Doc page changed in a way a reader of it sees (its saved content or title, its width, who may read it, its
    /// Versions, or that it was deleted). It carries nothing of the page: the socket of an open page tells the client
    /// to read it again, and the read is the permission check.
    Doc { page_id: Uuid },
    Ticket {
        project_id: Uuid,
        change_seq: i64,
        ticket_id: Uuid,
        ticket_revision_no: i64,
        change_kind: String,
        /// As for `Project`.
        write_id: Option<WriteId>,
    },
}

/// A browser tab's random mark of one write (`X-Penfii-Write-Id`), bound to the session that sent it. It names no
/// person or record. The Project socket shows it only on the frames it sends to that same session ([`Self::for_session`]):
/// the frames every other recipient gets are the frames without a mark. Shown to everyone, a member who saw another
/// person's mark could send it with a write of their own and make that person's tab take the change for its own echo,
/// so that its screen would not read it.
#[derive(Clone, PartialEq, Eq)]
pub struct WriteId {
    id: std::sync::Arc<str>,
    /// SHA-256 of the session token. It never leaves the server.
    session: [u8; 32],
}

impl WriteId {
    /// The mark `id` of a request made with the session `session_token`.
    pub fn new(id: impl Into<std::sync::Arc<str>>, session_token: &str) -> Self {
        Self {
            id: id.into(),
            session: session_key(session_token),
        }
    }

    /// The mark as a socket opened with `session_token` may show it: only to the session that sent it.
    pub fn for_session(&self, session_token: &str) -> Option<&str> {
        (!session_token.is_empty() && self.session == session_key(session_token))
            .then_some(&*self.id)
    }
}

impl std::fmt::Debug for WriteId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("WriteId").field(&self.id).finish()
    }
}

fn session_key(session_token: &str) -> [u8; 32] {
    Sha256::digest(session_token.as_bytes()).into()
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredResult {
    status: u16,
    body: Value,
}

pub enum Claim {
    Fresh,
    Replayed { status: u16, body: Value },
}

pub fn actor_key(user_id: Uuid) -> String {
    format!("user:{user_id}")
}

pub fn fingerprint(command_kind: &str, body: &Value) -> Vec<u8> {
    let mut material = canonical_json(body).into_bytes();
    material.push(0);
    material.extend_from_slice(command_kind.as_bytes());
    Sha256::digest(&material).to_vec()
}

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(true) => "true".to_string(),
        Value::Bool(false) => "false".to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let inner = items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",");
            format!("[{inner}]")
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let inner = keys
                .into_iter()
                .map(|key| {
                    let encoded = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string());
                    format!("{encoded}:{}", canonical_json(&map[key]))
                })
                .collect::<Vec<_>>()
                .join(",");
            format!("{{{inner}}}")
        }
    }
}

pub async fn claim(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &str,
    idempotency_key: &str,
    command_kind: &str,
    digest: &[u8],
) -> Result<Claim, CoreError> {
    if let Some(existing) = load_receipt(conn, workspace_id, actor, idempotency_key).await? {
        return decide_existing(existing, digest);
    }

    // ON CONFLICT instead of catching the violation: a failed statement would abort the caller's
    // transaction, so two requests with one key arriving together could not read the receipt.
    let inserted = sqlx::query(
        "INSERT INTO penfii.commands
            (id, workspace_id, actor_key, idempotency_key, command_kind, request_fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (workspace_id, actor_key, idempotency_key) DO NOTHING",
    )
    .bind(Uuid::new_v4())
    .bind(workspace_id)
    .bind(actor)
    .bind(idempotency_key)
    .bind(command_kind)
    .bind(digest)
    .execute(&mut *conn)
    .await?;
    if inserted.rows_affected() == 1 {
        return Ok(Claim::Fresh);
    }
    let existing = load_receipt(conn, workspace_id, actor, idempotency_key)
        .await?
        .ok_or_else(|| CoreError::Internal("idempotency row missing".into()))?;
    decide_existing(existing, digest)
}

pub async fn complete(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &str,
    idempotency_key: &str,
    status: u16,
    body: &Value,
) -> Result<(), CoreError> {
    let stored = StoredResult {
        status,
        body: body.clone(),
    };
    let refs =
        serde_json::to_value(&stored).map_err(|error| CoreError::Internal(error.to_string()))?;
    sqlx::query(
        "UPDATE penfii.commands
         SET result_refs = $4, result_schema_version = 1, completed_at = now()
         WHERE workspace_id = $1 AND actor_key = $2 AND idempotency_key = $3",
    )
    .bind(workspace_id)
    .bind(actor)
    .bind(idempotency_key)
    .bind(refs)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

struct Receipt {
    request_fingerprint: Vec<u8>,
    result_refs: Value,
    completed_at: Option<chrono::DateTime<chrono::Utc>>,
}

async fn load_receipt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: &str,
    idempotency_key: &str,
) -> Result<Option<Receipt>, CoreError> {
    let row = sqlx::query_as::<_, Receipt>(
        "SELECT request_fingerprint, result_refs, completed_at
         FROM penfii.commands
         WHERE workspace_id = $1 AND actor_key = $2 AND idempotency_key = $3
         FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(actor)
    .bind(idempotency_key)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

fn decide_existing(existing: Receipt, digest: &[u8]) -> Result<Claim, CoreError> {
    if existing.request_fingerprint.as_slice() != digest {
        return Err(CoreError::conflict(
            "idempotency_conflict",
            "idempotency key was already used with a different request",
        ));
    }
    if existing.completed_at.is_none() {
        return Err(CoreError::Internal(
            "idempotency receipt is incomplete".into(),
        ));
    }
    let stored: StoredResult = serde_json::from_value(existing.result_refs)
        .map_err(|error| CoreError::Internal(error.to_string()))?;
    Ok(Claim::Replayed {
        status: stored.status,
        body: stored.body,
    })
}

/// The stored result of a command that was already done under this idempotency key, or `None` when the
/// key is fresh and the command should run (and end with [`finish`]). The same key with a different
/// request is a conflict. The caller owns the transaction and commits it before returning the replay.
pub(crate) async fn replay<T: serde::de::DeserializeOwned>(
    conn: &mut PgConnection,
    workspace: Uuid,
    actor: Uuid,
    idempotency_key: &str,
    command_kind: &str,
    body: &Value,
) -> Result<Option<T>, CoreError> {
    let digest = fingerprint(command_kind, body);
    match claim(
        conn,
        workspace,
        &actor_key(actor),
        idempotency_key,
        command_kind,
        &digest,
    )
    .await?
    {
        Claim::Fresh => Ok(None),
        Claim::Replayed { body, .. } => Ok(Some(
            serde_json::from_value(body).map_err(|error| CoreError::Internal(error.to_string()))?,
        )),
    }
}

/// Records the result a command returns, so [`replay`] can return it again.
pub(crate) async fn finish<T: Serialize>(
    conn: &mut PgConnection,
    workspace: Uuid,
    actor: Uuid,
    idempotency_key: &str,
    status: u16,
    value: &T,
) -> Result<(), CoreError> {
    let body =
        serde_json::to_value(value).map_err(|error| CoreError::Internal(error.to_string()))?;
    complete(
        conn,
        workspace,
        &actor_key(actor),
        idempotency_key,
        status,
        &body,
    )
    .await
}

/// [`replay`] for the commands that return an [`crate::Outcome`] and may have stored an error: a stored
/// status of 400 or more is returned as the same error again, any other as the same outcome with no
/// change notices (the first run already sent them). `digest` is the request's [`fingerprint`].
pub(crate) async fn replay_outcome<T: serde::de::DeserializeOwned>(
    conn: &mut PgConnection,
    workspace: Uuid,
    actor: &str,
    idempotency_key: &str,
    command_kind: &str,
    digest: &[u8],
) -> Result<Option<crate::Outcome<T>>, CoreError> {
    match claim(
        conn,
        workspace,
        actor,
        idempotency_key,
        command_kind,
        digest,
    )
    .await?
    {
        Claim::Fresh => Ok(None),
        Claim::Replayed { status, body } => {
            if status >= 400 {
                return Err(replay_error(&body));
            }
            let value = serde_json::from_value(body)
                .map_err(|error| CoreError::Internal(error.to_string()))?;
            Ok(Some(crate::Outcome {
                http_status: status,
                value,
                changes: Vec::new(),
            }))
        }
    }
}

pub fn replay_error(body: &Value) -> CoreError {
    use serde_json::Map;
    let code = body.get("code").and_then(Value::as_str).unwrap_or("");
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("conflict");
    let static_code = match code {
        "draft_conflict" => "draft_conflict",
        "idempotency_conflict" => "idempotency_conflict",
        "version_conflict" => "version_conflict",
        "stale_read" => "stale_read",
        "read_not_observed" => "read_not_observed",
        "message_deleted" => "message_deleted",
        "mention_policy_unconfigured" => "mention_policy_unconfigured",
        "reply_target_rejected" => "reply_target_rejected",
        _ => "conflict",
    };
    let mut extra = Map::new();
    if let Some(object) = body.as_object() {
        for (key, value) in object {
            if key != "code" && key != "message" {
                extra.insert(key.clone(), value.clone());
            }
        }
    }
    CoreError::conflict_extra(static_code, message, extra)
}

impl sqlx::FromRow<'_, sqlx::postgres::PgRow> for Receipt {
    fn from_row(row: &sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(Self {
            request_fingerprint: row.try_get("request_fingerprint")?,
            result_refs: row.try_get("result_refs")?,
            completed_at: row.try_get("completed_at")?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::canonical_json;
    use serde_json::json;

    #[test]
    fn canonical_json_sorts_object_keys() {
        let left = json!({"b": 1, "a": {"d": true, "c": "x"}});
        let right = json!({"a": {"c": "x", "d": true}, "b": 1});
        assert_eq!(canonical_json(&left), canonical_json(&right));
        assert_eq!(
            canonical_json(&left),
            "{\"a\":{\"c\":\"x\",\"d\":true},\"b\":1}"
        );
    }
}

/// A check a write runs inside its own transaction, just before it writes (an Automation step's audience check, fix2 step
/// 19): the check made before the step and the write are two moments, and a reader added between them must not get text
/// he could not read when the step was decided. A write path calls [`step_guard`] after it has locked what it writes to;
/// outside a guarded scope it does nothing.
pub trait StepGuard: Send + Sync {
    fn check<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<(), crate::CoreError>> + Send + 'a>,
    >;
}

tokio::task_local! {
    static STEP_GUARD: std::sync::Arc<dyn StepGuard>;
}

/// Runs `work` with `guard` asked by every write path it reaches (in this task) before that write.
pub async fn guarded<F: std::future::Future>(
    guard: std::sync::Arc<dyn StepGuard>,
    work: F,
) -> F::Output {
    STEP_GUARD.scope(guard, work).await
}

/// Asked by a write path inside its transaction, after it has locked its target and before it writes.
pub async fn step_guard(conn: &mut sqlx::PgConnection) -> Result<(), crate::CoreError> {
    match STEP_GUARD.try_with(std::sync::Arc::clone) {
        Ok(guard) => guard.check(conn).await,
        Err(_) => Ok(()),
    }
}

tokio::task_local! {
    static STEP_WORKSPACE: (uuid::Uuid, uuid::Uuid);
}

/// Runs an Automation step's effect: every write path it reaches (in this task) takes the Workspace's permission gate
/// with [`step_gate`] before its first permission read.
pub async fn in_step<F: std::future::Future>(
    workspace_id: uuid::Uuid,
    approver: uuid::Uuid,
    work: F,
) -> F::Output {
    STEP_WORKSPACE.scope((workspace_id, approver), work).await
}

/// PFI-119: the first statement of a write path's transaction, before it reads any permission. Inside an Automation step
/// it takes the Workspace's permission gate exclusively, to the end of the transaction. A change of who may read or write
/// (every writer of those rows takes the same gate shared: migration 0008) then either committed before the step's checks,
/// which see it, or waits for the step's commit. Outside a step (people, the API, MCP) it does nothing.
///
/// The step asks with `pg_try_advisory_xact_lock` and asks again after a short pause, instead of queuing for the lock:
/// PostgreSQL queues a shared request behind every exclusive request already waiting, so queued steps would make a
/// permission change wait for all of them. Asking again leaves the queue empty, and a change waits for the one step that
/// holds the gate. A gate held for longer than [`STEP_GATE_WAIT`] ends the step's attempt as `db_unavailable`, which the
/// runner retries later.
pub async fn step_gate(conn: &mut sqlx::PgConnection) -> Result<(), crate::CoreError> {
    let Ok((workspace, approver)) = STEP_WORKSPACE.try_with(|w| *w) else {
        return Ok(());
    };
    let started = std::time::Instant::now();
    let mut pause = std::time::Duration::from_millis(2);
    loop {
        let held: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(penfii.permission_gate_key($1))")
                .bind(workspace)
                .fetch_one(&mut *conn)
                .await?;
        if held {
            // Inside the gate: the approver still acts as a person. An account that was disabled, or a membership that
            // ended, before this point is refused here; one that changes later waits for this step's commit.
            let acts: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM penfii.users u
                   JOIN penfii.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = $2 AND wm.state = 'ACTIVE'
                  WHERE u.id = $1 AND u.disabled_at IS NULL)",
            )
            .bind(approver)
            .bind(workspace)
            .fetch_one(&mut *conn)
            .await?;
            if !acts {
                return Err(crate::CoreError::forbidden(
                    "the approver can no longer act in this Workspace",
                ));
            }
            return Ok(());
        }
        if started.elapsed() >= STEP_GATE_WAIT {
            return Err(crate::CoreError::DbUnavailable("permission_gate_busy"));
        }
        // A little jitter so steps that were refused together do not ask together again.
        let jitter = u64::from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.subsec_nanos())
                % 1_000_000,
        );
        tokio::time::sleep(pause + std::time::Duration::from_nanos(jitter)).await;
        pause = (pause * 2).min(std::time::Duration::from_millis(25));
    }
}

/// How long a step asks for the permission gate before it gives the attempt up (the runtime role's `lock_timeout`).
pub const STEP_GATE_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether the caller is an Automation step (see [`in_step`]).
pub fn in_automation_step() -> bool {
    STEP_WORKSPACE.try_with(|_| ()).is_ok()
}

/// What a service that changes who may read or write is about, to find the Workspace whose gate it takes.
#[derive(Debug, Clone, Copy)]
pub enum ChangeOf {
    Workspace(uuid::Uuid),
    Project(uuid::Uuid),
    /// A channel or a DM (they share ids with their conversation).
    Conversation(uuid::Uuid),
    Team(uuid::Uuid),
    Ticket(uuid::Uuid),
    Group(uuid::Uuid),
}

/// PFI-119: the first statement of a service's transaction that changes who may read or write (a role, a membership, a
/// channel's visibility, a Ticket's Project or trash state, an archive), **before it locks any row**. The change takes the
/// Workspace's permission gate shared here, the same lock the row triggers of migration 0008 take at the first changed row.
/// Taking it first gives both sides of a race one lock order, gate then rows: an Automation step holds the gate exclusively
/// and then locks Project and Ticket rows, so a service that locked a row first and reached the gate later (through the
/// trigger) could meet that step in a deadlock, and PostgreSQL ends one of them after `deadlock_timeout`. With the gate
/// first, the change simply waits for the step's commit (or the step asks again for the gate and waits for the change).
/// The triggers stay as the safety net for writers that do not call this. A parent that does not exist takes no lock: there
/// is nothing to change. Inside a step it does nothing (the step holds the gate).
pub async fn permission_change_gate(
    conn: &mut sqlx::PgConnection,
    of: ChangeOf,
) -> Result<(), crate::CoreError> {
    if in_automation_step() {
        return Ok(());
    }
    let (sql, id) = match of {
        ChangeOf::Workspace(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key($1))",
            id,
        ),
        ChangeOf::Project(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key(workspace_id)) FROM penfii.projects WHERE id=$1",
            id,
        ),
        ChangeOf::Conversation(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key(workspace_id)) FROM penfii.conversations WHERE id=$1",
            id,
        ),
        ChangeOf::Team(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key(workspace_id)) FROM penfii.teams WHERE id=$1",
            id,
        ),
        ChangeOf::Ticket(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key(workspace_id)) FROM penfii.tickets WHERE id=$1",
            id,
        ),
        ChangeOf::Group(id) => (
            "SELECT pg_advisory_xact_lock_shared(penfii.permission_gate_key(workspace_id)) FROM penfii.groups WHERE id=$1",
            id,
        ),
    };
    sqlx::query(sql).bind(id).fetch_optional(&mut *conn).await?;
    Ok(())
}
