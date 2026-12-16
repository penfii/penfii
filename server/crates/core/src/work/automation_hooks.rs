//! Where Workflow and Automation meet, without either depending on the other's tables.
//!
//! A transition's "Perform action" is an Automation rule bound to the transition by `transitionId`;
//! the Workflow stores nothing about it. Workflow needs two things from Automation, and Automation
//! registers its implementation once at start. Until it does, [`hooks`] answers with a no-op: no
//! rules are bound and a removal marks nothing, so Workflow works alone.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CoreError;

pub type HookFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, CoreError>> + Send + 'a>>;

/// An Automation rule bound to a transition, as the Workflow editor lists it.
#[derive(Debug, Clone, PartialEq)]
pub struct BoundRule {
    pub rule_id: Uuid,
    pub transition_id: Uuid,
    pub name: String,
    /// The rule's state as Automation names it (for example `ACTIVE`, `DRAFT`, `PAUSED`).
    pub status: String,
}

pub trait AutomationHooks: Send + Sync {
    /// The rules bound to any of `transition_ids` that `actor_id` may see. Read only.
    fn rules_for_transitions<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        project_id: Uuid,
        actor_id: Uuid,
        transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, Vec<BoundRule>>;

    /// Called inside the transaction that removes `transition_ids` from a Project's Workflow, so
    /// Automation can mark the bound rules as needing attention atomically with the removal.
    fn transitions_removed<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        project_id: Uuid,
        transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, ()>;
}

struct NoAutomation;

impl AutomationHooks for NoAutomation {
    fn rules_for_transitions<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _project_id: Uuid,
        _actor_id: Uuid,
        _transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, Vec<BoundRule>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn transitions_removed<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _project_id: Uuid,
        _transition_ids: &'a [Uuid],
    ) -> HookFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
}

static HOOKS: OnceLock<Arc<dyn AutomationHooks>> = OnceLock::new();

/// Registers Automation's implementation. Call once at start; a second call is refused and changes
/// nothing.
pub fn register(hooks: Arc<dyn AutomationHooks>) -> Result<(), Arc<dyn AutomationHooks>> {
    HOOKS.set(hooks)
}

/// The registered hooks, or the no-op ones.
pub fn hooks() -> Arc<dyn AutomationHooks> {
    HOOKS
        .get()
        .cloned()
        .unwrap_or_else(|| Arc::new(NoAutomation))
}
