//! Which Ticket fields the detail shows, and in what order, for a whole Workspace.
//!
//! The groups and their fields are fixed by the product (`CATALOG`); a Workspace owner or admin chooses, inside each
//! group, the order of the fields and whether each is shown. **Display only**: a hidden field is still in
//! every Ticket the API and MCP return, still checked by the Workflow and still used by Automation. A
//! screen that needs a hidden field for a rule shows it there. The status is locked (always shown).
//! A Workspace with no row has the built-in layout: every field, in `CATALOG` order.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;

/// `(group, [(field, locked)])`, in the built-in order.
const CATALOG: &[(&str, &[(&str, bool)])] = &[
    (
        "basic",
        &[
            ("status", true),
            ("type", false),
            ("priority", false),
            ("labels", false),
        ],
    ),
    (
        "stakeholders",
        &[
            ("creator", false),
            ("requester", false),
            ("assignee", false),
            ("watchers", false),
        ],
    ),
    (
        "planning",
        &[
            ("dueOn", false),
            ("estimate", false),
            ("schedule", false),
            ("sprint", false),
            ("milestones", false),
        ],
    ),
    ("record", &[("createdAt", false), ("updatedAt", false)]),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldSetting {
    pub key: String,
    pub visible: bool,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldGroup {
    pub key: String,
    pub fields: Vec<FieldSetting>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketFieldSettings {
    /// 0 while the Workspace uses the built-in layout.
    pub version: i64,
    pub groups: Vec<FieldGroup>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FieldInput {
    pub key: String,
    pub visible: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupInput {
    pub key: String,
    pub fields: Vec<FieldInput>,
}

/// The stored `items` (`[{key, visible}]`, in order) laid over the catalog. What is stored and no longer
/// in the catalog is ignored; what the catalog has and is not stored is shown, after the stored ones.
fn resolve(version: i64, stored: Option<&Value>) -> TicketFieldSettings {
    let stored: Vec<(String, bool)> = stored
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    Some((
                        item.get("key")?.as_str()?.to_owned(),
                        item.get("visible").and_then(Value::as_bool).unwrap_or(true),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let groups = CATALOG
        .iter()
        .map(|(group, fields)| {
            let mut out: Vec<FieldSetting> = Vec::new();
            for (key, visible) in &stored {
                if let Some((_, locked)) = fields.iter().find(|(name, _)| name == key)
                    && !out.iter().any(|f| f.key == *key)
                {
                    out.push(FieldSetting {
                        key: key.clone(),
                        visible: *visible || *locked,
                        locked: *locked,
                    });
                }
            }
            for (key, locked) in fields.iter() {
                if !out.iter().any(|f| f.key == *key) {
                    out.push(FieldSetting {
                        key: (*key).to_owned(),
                        visible: true,
                        locked: *locked,
                    });
                }
            }
            FieldGroup {
                key: (*group).to_owned(),
                fields: out,
            }
        })
        .collect();
    TicketFieldSettings { version, groups }
}

pub async fn get(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
) -> Result<TicketFieldSettings, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let row = sqlx::query(
        "SELECT version,items FROM penfii.workspace_ticket_fields WHERE workspace_id=$1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        Some(row) => resolve(
            row.try_get("version")?,
            Some(&row.try_get::<Value, _>("items")?),
        ),
        None => resolve(0, None),
    })
}

/// Replaces the layout. The input must name every field of every group exactly once, in its own group.
pub async fn put(
    pool: &PgPool,
    actor: Uuid,
    workspace_id: Uuid,
    expected_version: i64,
    groups: Vec<GroupInput>,
) -> Result<TicketFieldSettings, CoreError> {
    let mut tx = pool.begin().await?;
    let role = access::require_member(&mut tx, workspace_id, actor).await?;
    if !matches!(role.as_str(), "OWNER" | "ADMIN") {
        return Err(CoreError::forbidden("workspace admin required"));
    }
    let mut items = Vec::new();
    for (group, fields) in CATALOG {
        let given = groups
            .iter()
            .find(|g| g.key == *group)
            .ok_or_else(|| CoreError::validation(format!("group {group} is missing")))?;
        if given.fields.len() != fields.len() {
            return Err(CoreError::validation(format!(
                "group {group} must list each of its fields once"
            )));
        }
        for input in &given.fields {
            let Some((_, locked)) = fields.iter().find(|(name, _)| *name == input.key) else {
                return Err(CoreError::validation(format!(
                    "{} is not a field of group {group}",
                    input.key
                )));
            };
            if given.fields.iter().filter(|f| f.key == input.key).count() != 1 {
                return Err(CoreError::validation(format!(
                    "{} is listed twice",
                    input.key
                )));
            }
            if *locked && !input.visible {
                return Err(CoreError::conflict(
                    "field_locked",
                    format!("{} is always shown", input.key),
                ));
            }
            items.push(json!({"key": input.key, "visible": input.visible}));
        }
    }
    if groups.len() != CATALOG.len() {
        return Err(CoreError::validation("unknown group"));
    }
    let current: Option<i64> = sqlx::query_scalar(
        "SELECT version FROM penfii.workspace_ticket_fields WHERE workspace_id=$1 FOR UPDATE",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let current_version = current.unwrap_or(0);
    if current_version != expected_version {
        return Err(CoreError::stale(
            "version_conflict",
            "ticket field settings changed; read them again",
            "currentVersion",
            current_version,
        ));
    }
    let version = current_version + 1;
    sqlx::query(
        "INSERT INTO penfii.workspace_ticket_fields(workspace_id,version,items,updated_by) VALUES($1,$2,$3,$4)
         ON CONFLICT (workspace_id) DO UPDATE SET version=EXCLUDED.version,items=EXCLUDED.items,updated_by=EXCLUDED.updated_by,updated_at=now()",
    )
    .bind(workspace_id)
    .bind(version)
    .bind(Value::Array(items.clone()))
    .bind(actor)
    .execute(&mut *tx)
    .await?;
    crate::audit::audit(
        &mut tx,
        workspace_id,
        Some(actor),
        "workspace.ticket_fields_updated",
        "WORKSPACE",
        workspace_id,
        json!({"version": version}),
    )
    .await?;
    tx.commit().await?;
    Ok(resolve(version, Some(&Value::Array(items))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_built_in_layout_shows_every_field_in_catalog_order() {
        let settings = resolve(0, None);
        assert_eq!(settings.groups.len(), 4);
        assert!(
            settings
                .groups
                .iter()
                .all(|g| g.fields.iter().all(|f| f.visible))
        );
        assert_eq!(settings.groups[0].fields[0].key, "status");
        assert!(settings.groups[0].fields[0].locked);
    }

    #[test]
    fn a_stored_layout_orders_a_group_and_a_new_field_is_appended_shown() {
        let stored = json!([
            {"key":"labels","visible":false},
            {"key":"status","visible":false},
            {"key":"priority","visible":true},
            {"key":"removedField","visible":false}
        ]);
        let settings = resolve(3, Some(&stored));
        let basic: Vec<(&str, bool)> = settings.groups[0]
            .fields
            .iter()
            .map(|f| (f.key.as_str(), f.visible))
            .collect();
        // Status cannot be hidden even if a row says so; `type` was not stored and comes last, shown.
        assert_eq!(
            basic,
            [
                ("labels", false),
                ("status", true),
                ("priority", true),
                ("type", true)
            ]
        );
    }
}
