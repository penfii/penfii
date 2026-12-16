//! Automation's side of the Workflow hooks (`work::automation_hooks`): which rules are bound to a transition,
//! and what happens to them when the transition is removed.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::CoreError;
use crate::project_role;
use crate::work::automation_hooks::{AutomationHooks, BoundRule, HookFuture};

pub struct Hooks;

/// Registers the hooks with Workflow. Call once at start; later calls change nothing.
pub fn register() {
    let _ = crate::work::automation_hooks::register(std::sync::Arc::new(Hooks));
}

impl AutomationHooks for Hooks {
    fn rules_for_transitions<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        project_id: Uuid,
        actor_id: Uuid,
        transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, Vec<BoundRule>> {
        Box::pin(async move {
            if transition_ids.is_empty() {
                return Ok(Vec::new());
            }
            let (workspace, _) = project_role::project_role(conn, project_id, actor_id).await?;
            // Rules are an admin feature: whoever may not manage them does not see them listed.
            let manager =
                super::rules::can_manage_project_rules(conn, actor_id, workspace, project_id)
                    .await?;
            if !manager {
                return Ok(Vec::new());
            }
            let ids: Vec<String> = transition_ids.iter().map(Uuid::to_string).collect();
            // Draft and active definitions both count: a rule being edited is still bound.
            let rows = sqlx::query(
                "SELECT DISTINCT r.id, r.name, r.state, (v.definition #>> '{trigger,transitionId}') AS transition_id
                 FROM penfii.automation_rules r
                 JOIN penfii.automation_rule_versions v ON v.rule_id = r.id
                 WHERE r.state <> 'DELETED' AND r.workspace_id = $1
                   AND (r.project_id = $2 OR (r.scope_kind = 'WORKSPACE' AND v.definition #> '{scope,projectIds}' ? $2::text))
                   AND (v.definition #>> '{trigger,transitionId}') = ANY($3)
                 ORDER BY r.name, r.id",
            )
            .bind(workspace)
            .bind(project_id)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await?;
            rows.iter()
                .map(|row| {
                    let transition: String = row.try_get("transition_id")?;
                    Ok(BoundRule {
                        rule_id: row.try_get("id")?,
                        transition_id: Uuid::parse_str(&transition)
                            .map_err(|e| CoreError::Internal(e.to_string()))?,
                        name: row.try_get("name")?,
                        status: row.try_get("state")?,
                    })
                })
                .collect()
        })
    }

    fn transitions_removed<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        project_id: Uuid,
        transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, ()> {
        Box::pin(async move {
            if transition_ids.is_empty() {
                return Ok(());
            }
            let ids: Vec<String> = transition_ids.iter().map(Uuid::to_string).collect();
            // An active rule that waits for a path that no longer exists would never run: stop it and say why.
            // Drafts are left alone; validation reports the missing transition when they are activated.
            sqlx::query(
                "UPDATE penfii.automation_rules r
                 SET state='SUSPENDED', suspended_reason='TRANSITION_REMOVED', trigger_kind=NULL, event_kind=NULL, updated_at=now()
                 WHERE r.state='ACTIVE'
                   AND (r.project_id = $1 OR (r.scope_kind = 'WORKSPACE' AND EXISTS (
                        SELECT 1 FROM penfii.automation_rule_versions a WHERE a.id = r.active_version_id
                          AND a.definition #> '{scope,projectIds}' ? $1::text)))
                   AND EXISTS (SELECT 1 FROM penfii.automation_rule_versions a WHERE a.id = r.active_version_id
                          AND (a.definition #>> '{trigger,transitionId}') = ANY($2))",
            )
            .bind(project_id)
            .bind(&ids)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    }
}
