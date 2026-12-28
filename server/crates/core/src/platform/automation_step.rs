//! What a write path asks when an Automation step reaches it: the step's own check and the permission gate.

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
