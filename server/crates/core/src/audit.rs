//! The audit log (`audit_entries`): writing an entry and reading the log.

use penfii_contracts::{AuditPage, AuditRecord};
use serde_json::Value;
use sqlx::{PgConnection, PgExecutor, PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::paging;

const AUDIT_PAGE_DEFAULT: i64 = 50;

const AUDIT_PAGE_MAX: i64 = 200;

/// One row of the audit log, column by column. Every row is written by [`write`]; `command_id` and `data` are stored
/// as given, so a caller that records where the action came from takes them from [`crate::origin`].
pub(crate) struct Entry<'a> {
    pub workspace_id: Option<Uuid>,
    pub actor: Option<Uuid>,
    pub action: &'a str,
    pub outcome: &'a str,
    pub target_kind: &'a str,
    pub target_id: Option<Uuid>,
    pub command_id: Option<Uuid>,
    pub data: Value,
}

impl<'a> Entry<'a> {
    /// A successful event of one account: no Workspace, no command, and no actor unless the caller names one.
    pub(crate) fn user(user_id: Uuid, action: &'a str, data: Value) -> Self {
        Self {
            workspace_id: None,
            actor: None,
            action,
            outcome: "OK",
            target_kind: "user",
            target_id: Some(user_id),
            command_id: None,
            data,
        }
    }
}

/// Appends the row, inside the caller's transaction when given its connection.
pub(crate) async fn write<'e>(
    executor: impl PgExecutor<'e>,
    entry: Entry<'_>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO penfii.audit_entries
            (id, workspace_id, actor_user_id, action_code, outcome_code, target_kind, target_id,
             command_id, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(Uuid::new_v4())
    .bind(entry.workspace_id)
    .bind(entry.actor)
    .bind(entry.action)
    .bind(entry.outcome)
    .bind(entry.target_kind)
    .bind(entry.target_id)
    .bind(entry.command_id)
    .bind(entry.data)
    .execute(executor)
    .await?;
    Ok(())
}

/// A successful action in a Workspace, inside the caller's transaction, with where it came from.
pub(crate) async fn audit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Option<Uuid>,
    action: &str,
    target_kind: &str,
    target_id: Uuid,
    data: Value,
) -> Result<(), CoreError> {
    let entry = Entry {
        workspace_id: Some(workspace_id),
        actor,
        action,
        outcome: "OK",
        target_kind,
        target_id: Some(target_id),
        command_id: Some(crate::origin::command_id(Uuid::new_v4())),
        data: crate::origin::audit_data(data),
    };
    Ok(write(conn, entry).await?)
}

/// The audit log of one Workspace, newest first. Owners, admins and the Workspace's security
/// auditors read it; `action` filters by exact code or by a prefix ending in a dot (`member.`).
pub async fn list_audit(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    action: Option<&str>,
    limit: Option<i64>,
    cursor: Option<&str>,
) -> Result<AuditPage, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    let role = access::require_member(&mut conn, workspace_id, actor).await?;
    if role != "OWNER" && role != "ADMIN" {
        let auditor: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM penfii.workspace_security_auditors
                            WHERE workspace_id = $1 AND user_id = $2)",
        )
        .bind(workspace_id)
        .bind(actor)
        .fetch_one(&mut *conn)
        .await?;
        if !auditor {
            return Err(CoreError::forbidden(
                "workspace owner, admin or security auditor required",
            ));
        }
    }
    let limit = paging::clamp_limit(limit, AUDIT_PAGE_DEFAULT, AUDIT_PAGE_MAX);
    let after = cursor.map(paging::decode_cursor).transpose()?;
    let (exact, prefix) = match action {
        Some(code) if code.ends_with('.') => (None, Some(format!("{}%", escape_like(code)))),
        Some(code) if !code.is_empty() => (Some(code.to_string()), None),
        _ => (None, None),
    };
    let rows = sqlx::query(
        "SELECT a.id, a.occurred_at, a.actor_user_id, u.display_name AS actor_name, a.action_code,
                a.outcome_code, a.target_kind, a.target_id, a.data,
                CASE upper(a.target_kind)
                    WHEN 'USER' THEN (SELECT x.display_name FROM penfii.users x WHERE x.id = a.target_id)
                    WHEN 'TEAM' THEN (SELECT x.name FROM penfii.teams x WHERE x.id = a.target_id)
                    WHEN 'PROJECT' THEN (SELECT x.name FROM penfii.projects x WHERE x.id = a.target_id)
                    WHEN 'TICKET' THEN (SELECT x.public_key FROM penfii.tickets x WHERE x.id = a.target_id)
                    WHEN 'INVITATION' THEN a.data->>'email'
                    -- A deleted department is named by what its entry recorded.
                    WHEN 'DEPARTMENT' THEN coalesce(
                        (SELECT x.name FROM penfii.departments x WHERE x.id = a.target_id),
                        a.data->'name'->>'after', a.data->>'name')
                END AS target_label,
                CASE WHEN upper(a.target_kind) <> 'USER'
                          AND a.data->>'userId' ~ '^[0-9a-fA-F-]{36}$'
                     THEN (SELECT x.display_name FROM penfii.users x WHERE x.id = (a.data->>'userId')::uuid)
                END AS subject_label,
                -- An action that came through MCP names its client: as it was called then if the entry
                -- recorded that, else the call's own client, else the client the entry recorded; 'MCP'
                -- when that client is gone.
                CASE WHEN a.data->>'via' = 'mcp' THEN coalesce(
                    a.data->>'appName',
                    (SELECT c.client_name FROM penfii.mcp_call_log l
                     JOIN penfii.oauth_clients c ON c.id = l.client_pk WHERE l.id = a.command_id),
                    (SELECT c.client_name FROM penfii.oauth_clients c
                     WHERE c.id::text = a.data->>'clientPk'),
                    'MCP')
                END AS via
         FROM penfii.audit_entries a
         LEFT JOIN penfii.users u ON u.id = a.actor_user_id
         WHERE a.workspace_id = $1
           AND ($2::text IS NULL OR a.action_code = $2)
           AND ($3::text IS NULL OR a.action_code LIKE $3)
           AND ($4::timestamptz IS NULL OR (a.occurred_at, a.id) < ($4, $5))
         ORDER BY a.occurred_at DESC, a.id DESC
         LIMIT $6",
    )
    .bind(workspace_id)
    .bind(exact)
    .bind(prefix)
    .bind(after.map(|(at, _)| at))
    .bind(after.map(|(_, id)| id).unwrap_or_else(Uuid::nil))
    .bind(limit + 1)
    .fetch_all(&mut *conn)
    .await?;
    let mut items = rows
        .iter()
        .map(|row| {
            Ok(AuditRecord {
                id: row.try_get("id")?,
                occurred_at: row.try_get("occurred_at")?,
                actor_user_id: row.try_get("actor_user_id")?,
                actor_name: row.try_get("actor_name")?,
                action: row.try_get("action_code")?,
                outcome: row.try_get("outcome_code")?,
                target_kind: row.try_get("target_kind")?,
                target_id: row.try_get("target_id")?,
                target_label: row.try_get("target_label")?,
                subject_label: row.try_get("subject_label")?,
                data: row.try_get("data")?,
                via: row.try_get("via")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    let next_cursor = if items.len() as i64 > limit {
        items.truncate(limit as usize);
        items
            .last()
            .map(|last| paging::encode_cursor(last.occurred_at, last.id))
    } else {
        None
    };
    Ok(AuditPage { items, next_cursor })
}

fn escape_like(raw: &str) -> String {
    raw.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
