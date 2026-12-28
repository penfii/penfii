//! PFI-119 (F4, permission races of an Automation step): the order of a permission change and a step's write is
//! controlled here, not timed.
//!
//! The seam is the database, not the product: a trigger on the table the step writes waits on an advisory lock that
//! the test holds. A step's write has then passed every check it makes (its own permission reads and the audience
//! guard) and sits at its first write statement inside its open transaction. The test commits a permission change from
//! another connection, waits a moment for it, and lets the write go on. Contract (PFI-119): when the change committed
//! before the write committed, the write must not have happened. A change that cannot commit while the write is open
//! (it waits for the write) is the other legal order and passes.

use super::{World, grant, invite_member, make_ticket, new_project};
use axum::http::StatusCode;
use penfii_core::automation::actions::{self, StepContext};
use penfii_core::automation::audience::{self, Audience};
use penfii_core::automation::definition::Scope;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

const PAUSE_KEY: i64 = 119_119;

/// How many times (5 ms apart) a test asks the database whether a session has reached a lock, before it gives up and
/// fails. A bound so that a broken test ends; two minutes, so that a loaded machine never decides a result.
const WAIT_STEPS: u32 = 24_000;

/// The test's own connections (the lock holder, the changer, the polling, a person's open transaction). The pool of a
/// `#[sqlx::test]` has five connections and the code under test uses them: a test that took some of them for itself could
/// leave a running step waiting for a connection while the test waits for the step, so the harness never uses that pool.
fn harness_pool(pool: &PgPool) -> PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect_lazy_with((*pool.connect_options()).clone())
}

/// What happened: whether the change committed while the write was open, and whether the write took effect.
#[derive(Debug)]
struct Outcome {
    change_committed_first: bool,
    write: Result<Value, String>,
}

impl Outcome {
    /// The contract: a change that committed first and a write that happened is a violation.
    fn violated(&self) -> bool {
        self.change_committed_first && self.write.is_ok()
    }
}

async fn install_pause(pool: &PgPool, table: &str) {
    sqlx::query(&format!(
        "CREATE OR REPLACE FUNCTION penfii.race_pause() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_lock({PAUSE_KEY}); PERFORM pg_advisory_unlock({PAUSE_KEY}); IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$"
    ))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(&format!(
        "CREATE TRIGGER race_pause BEFORE INSERT OR UPDATE OR DELETE ON penfii.{table} FOR EACH ROW EXECUTE FUNCTION penfii.race_pause()"
    ))
    .execute(pool)
    .await
    .unwrap();
}

/// Runs `write` until it stands at its first write to `table`, then runs `change` (SQL) on its own connection and
/// lets the write go on once the change has either committed or is seen waiting for a lock. Nothing here is timed:
/// the write is found at its trigger through the lock table, and a change is "blocked" when the database reports its
/// backend waiting for a lock.
async fn race<F>(pool: &PgPool, table: &str, change: Vec<(String, Vec<Uuid>)>, write: F) -> Outcome
where
    F: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    install_pause(pool, table).await;
    let probe = harness_pool(pool);
    let mut holder = probe.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    let writing = tokio::spawn(write);
    let reached = poll(|| async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        )
        .fetch_one(&probe)
        .await
        .unwrap()
            > 0
    })
    .await;
    let mut changer = probe.acquire().await.unwrap();
    let changer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *changer)
        .await
        .unwrap();
    let changing = tokio::spawn(async move {
        for (sql, ids) in change {
            let mut query = sqlx::query(&sql);
            for id in ids {
                query = query.bind(id);
            }
            query.execute(&mut *changer).await.unwrap();
        }
    });
    // Either the change is done (committed first) or the database shows it waiting for a lock.
    let mut committed_first = false;
    for _ in 0..WAIT_STEPS {
        if changing.is_finished() {
            committed_first = true;
            break;
        }
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock')",
        )
        .bind(changer_pid)
        .fetch_one(&probe)
        .await
        .unwrap();
        if blocked {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    drop(holder);
    let write = writing.await.unwrap();
    changing.await.unwrap();
    assert!(
        reached,
        "the write never reached the table {table}: {write:?}"
    );
    Outcome {
        change_committed_first: committed_first,
        write,
    }
}

/// Asks `ready` until it says yes. It is a wait for a state the database reaches by itself (a session reaching a
/// lock), with a generous bound only so a broken test ends instead of hanging; no result depends on how long it took.
async fn poll<F, Fut>(mut ready: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..WAIT_STEPS {
        if ready().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    false
}

struct Fixture {
    world: World,
    project: String,
    project_id: Uuid,
    member: Uuid,
    ticket: Uuid,
    scope: Scope,
}

async fn ticket(world: &World, project: &str, title: &str) -> Uuid {
    let (status, ticket) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    ticket["id"].as_str().unwrap().parse().unwrap()
}

/// A Project, a member with `role` in it (the step's approver) and a Ticket.
async fn fixture(pool: PgPool, name: &str) -> Fixture {
    fixture_as(pool, name, "EDITOR").await
}

async fn fixture_as(pool: PgPool, name: &str, role: &str) -> Fixture {
    actions::configure_limits(crate::common::limits());
    let world = World::new(pool).await;
    let (project, _) = new_project(&world, world.workspace_id, name).await;
    let project_id: Uuid = project.parse().unwrap();
    let (member, _) = invite_member(&world, world.workspace_id, "MEMBER").await;
    grant(&world, &project, member, role).await;
    let ticket = ticket(&world, &project, "target").await;
    let scope = Scope {
        project_ids: vec![project_id],
        channel_ids: Vec::new(),
        disclosure_channel_ids: Vec::new(),
    };
    Fixture {
        world,
        project,
        project_id,
        member,
        ticket,
        scope,
    }
}

impl Fixture {
    fn revoke_member(&self) -> Vec<(String, Vec<Uuid>)> {
        vec![(
            "DELETE FROM penfii.project_user_grants WHERE project_id=$1 AND user_id=$2".into(),
            vec![self.project_id, self.member],
        )]
    }

    /// The step as the runner runs it (audience guard included when it has an audience).
    fn step(
        &self,
        kind: &'static str,
        params: Value,
        audience: Option<Audience>,
        sources: Vec<Uuid>,
    ) -> impl std::future::Future<Output = Result<Value, String>> + Send + 'static {
        let pool = self.world.pool.clone();
        let scope = self.scope.clone();
        let approver = self.member;
        let workspace_id = self.world.workspace_id;
        let ticket = self.ticket;
        async move {
            let idem = format!("race:{}", Uuid::new_v4());
            let ctx = StepContext {
                sources: &[],
                pool: &pool,
                workspace_id,
                approver,
                ticket_id: Some(ticket),
                idem: &idem,
                scope: &scope,
                changes: None,
            };
            audience::execute_guarded(&ctx, kind, &params, audience, &sources)
                .await
                .map_err(|failure| failure.code)
        }
    }
}

macro_rules! revoked_approver_case {
    ($name:ident, $table:literal, $kind:literal, $params:expr, $audience:expr) => {
        /// The approver's role was removed and that committed before the step's write committed.
        #[sqlx::test(migrator = "crate::common::GUARD")]
        async fn $name(pool: PgPool) {
            let f = fixture(pool, stringify!($name)).await;
            let params: Value = ($params)(&f);
            let audience: Option<Audience> = ($audience)(&f);
            let outcome = race(
                &f.world.pool,
                $table,
                f.revoke_member(),
                f.step($kind, params, audience, Vec::new()),
            )
            .await;
            println!("RACE {} -> {:?}", stringify!($name), outcome);
            assert!(!outcome.violated(), "{outcome:?}");
        }
    };
}

revoked_approver_case!(
    comment_after_the_approver_lost_the_project_role,
    "ticket_comments",
    "comment",
    |_f: &Fixture| json!({"text": "hello"}),
    |f: &Fixture| Some(Audience::Ticket(f.ticket))
);
revoked_approver_case!(
    field_update_after_the_approver_lost_the_project_role,
    "tickets",
    "update_fields",
    |_f: &Fixture| json!({"priority": "HIGH"}),
    |_f: &Fixture| None
);

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn archive_after_the_approver_lost_the_project_role(pool: PgPool) {
    let f = fixture_as(pool, "archive-race", "ADMIN").await;
    let outcome = race(
        &f.world.pool,
        "tickets",
        f.revoke_member(),
        f.step("archive", json!({}), None, Vec::new()),
    )
    .await;
    println!("RACE archive -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}
revoked_approver_case!(
    notice_after_the_approver_lost_the_project_role,
    "domain_events",
    "notify_user",
    |f: &Fixture| json!({"recipientId": f.world.owner_id, "text": "hi"}),
    |f: &Fixture| Some(Audience::Person(f.world.owner_id))
);
revoked_approver_case!(
    new_ticket_after_the_approver_lost_the_project_role,
    "tickets",
    "create_ticket",
    |f: &Fixture| json!({"projectId": f.project_id, "title": "made by a rule"}),
    |f: &Fixture| Some(Audience::NewTicketIn(f.project_id))
);

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn status_change_after_the_approver_lost_the_project_role(pool: PgPool) {
    let f = fixture(pool, "status-race").await;
    let done: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category='DONE' AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(f.project_id)
    .fetch_one(&f.world.pool)
    .await
    .unwrap();
    let outcome = race(
        &f.world.pool,
        "tickets",
        f.revoke_member(),
        f.step(
            "change_status",
            json!({"statusId": done}),
            Some(Audience::Ticket(f.ticket)),
            Vec::new(),
        ),
    )
    .await;
    println!("RACE status_change -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn dependency_after_the_approver_lost_the_project_role(pool: PgPool) {
    let f = fixture(pool, "dependency-race").await;
    let other = ticket(&f.world, &f.project, "other").await;
    let outcome = race(
        &f.world.pool,
        "ticket_dependencies",
        f.revoke_member(),
        f.step(
            "add_dependency",
            json!({"otherTicketId": other}),
            None,
            Vec::new(),
        ),
    )
    .await;
    println!("RACE dependency -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

/// A channel message: the approver is removed from the channel (and the project) while the message is being written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn channel_message_after_the_approver_left_the_channel(pool: PgPool) {
    let mut f = fixture(pool, "message-race").await;
    let channel = super::channel(&f.world, f.world.workspace_id, "race-room", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(channel)
        .bind(f.project_id)
        .execute(&f.world.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
    )
    .bind(channel)
    .bind(f.member)
    .execute(&f.world.pool)
    .await
    .unwrap();
    f.scope.channel_ids = vec![channel];
    let outcome = race(
        &f.world.pool,
        "messages",
        vec![(
            "DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2".into(),
            vec![channel, f.member],
        )],
        f.step(
            "send_channel_message",
            json!({"channelId": channel, "text": "hello"}),
            Some(Audience::Channel(channel)),
            Vec::new(),
        ),
    )
    .await;
    println!("RACE channel_message -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

/// The audience window: a reader who may not read the source is added to the destination while the write is open.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn channel_message_after_a_reader_who_may_not_read_the_source_was_added(pool: PgPool) {
    let mut f = fixture(pool, "audience-race").await;
    let (admin, _) = invite_member(&f.world, f.world.workspace_id, "MEMBER").await;
    grant(&f.world, &f.project, admin, "ADMIN").await;
    let mut rooms = Vec::new();
    for name in ["audience-dest", "audience-src"] {
        let room = super::channel(&f.world, f.world.workspace_id, name, "PRIVATE").await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(f.project_id)
            .execute(&f.world.pool)
            .await
            .unwrap();
        rooms.push(room);
    }
    let (dest, src) = (rooms[0], rooms[1]);
    for room in [dest, src] {
        sqlx::query(
            "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
        )
        .bind(room)
        .bind(f.member)
        .execute(&f.world.pool)
        .await
        .unwrap();
    }
    let secret = ticket(&f.world, &f.project, "secret").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(secret)
        .bind(src)
        .execute(&f.world.pool)
        .await
        .unwrap();
    f.scope.channel_ids = vec![dest, src];
    let outcome = race(
        &f.world.pool,
        "messages",
        vec![(
            "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')"
                .into(),
            vec![dest, admin],
        )],
        f.step(
            "send_channel_message",
            json!({"channelId": dest, "text": "built from the secret ticket"}),
            Some(Audience::Channel(dest)),
            vec![secret],
        ),
    )
    .await;
    println!("RACE audience_reader_added -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

/// Control: without any change the steps above succeed for the approver, so a refusal in a race is the change's doing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn control_the_steps_succeed_when_nothing_changes(pool: PgPool) {
    let f = fixture(pool, "control").await;
    let other = ticket(&f.world, &f.project, "other").await;
    let done: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category='DONE' AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(f.project_id)
    .fetch_one(&f.world.pool)
    .await
    .unwrap();
    for (kind, params, audience) in [
        (
            "comment",
            json!({"text": "hello"}),
            Some(Audience::Ticket(f.ticket)),
        ),
        ("update_fields", json!({"priority": "HIGH"}), None),
        (
            "create_ticket",
            json!({"projectId": f.project_id, "title": "made"}),
            Some(Audience::NewTicketIn(f.project_id)),
        ),
        ("add_dependency", json!({"otherTicketId": other}), None),
        (
            "change_status",
            json!({"statusId": done}),
            Some(Audience::Ticket(f.ticket)),
        ),
        (
            "notify_user",
            json!({"recipientId": f.world.owner_id, "text": "hi"}),
            Some(Audience::Person(f.world.owner_id)),
        ),
    ] {
        let got = f.step(kind, params, audience, Vec::new()).await;
        println!("CONTROL {kind}: {got:?}");
    }
}

/// The other order, controlled the same way: the change is open (its statements ran, its commit has not) when the step
/// starts. The step must wait for it and then see it: refused, nothing written. `table` is where the step would write,
/// `before` and `after` count what the step would have written.
async fn change_first(
    f: &Fixture,
    change: Vec<(String, Vec<Uuid>)>,
    step: impl std::future::Future<Output = Result<Value, String>> + Send + 'static,
) -> Result<Value, String> {
    let probe = harness_pool(&f.world.pool);
    let pool = &probe;
    let mut tx = pool.begin().await.unwrap();
    for (sql, ids) in change {
        let mut query = sqlx::query(&sql);
        for id in ids {
            query = query.bind(id);
        }
        query.execute(&mut *tx).await.unwrap();
    }
    let running = tokio::spawn(step);
    // The step is at the gate once a session of this database is idle in its transaction after asking for the gate
    // (it asks again after a pause), and the open change holds the gate shared, so every ask is refused.
    let mut waiting = false;
    for _ in 0..WAIT_STEPS {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND query LIKE '%pg_try_advisory_xact_lock(penfii.permission_gate_key%'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if n > 0 {
            waiting = true;
            break;
        }
        assert!(
            !running.is_finished(),
            "the step finished without waiting for the open change"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(waiting, "the step never waited for the open change");
    tx.commit().await.unwrap();
    running.await.unwrap()
}

async fn count(pool: &PgPool, sql: &str, id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revocation_open_when_a_comment_starts_refuses_it(pool: PgPool) {
    let f = fixture(pool, "revoke-first-comment").await;
    let got = change_first(
        &f,
        f.revoke_member(),
        f.step(
            "comment",
            json!({"text": "hello"}),
            Some(Audience::Ticket(f.ticket)),
            Vec::new(),
        ),
    )
    .await;
    println!("REVOKE-FIRST comment -> {got:?}");
    assert!(got.is_err(), "{got:?}");
    assert_eq!(
        count(
            &f.world.pool,
            "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1",
            f.ticket
        )
        .await,
        0
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revocation_open_when_a_notice_starts_refuses_it(pool: PgPool) {
    let f = fixture(pool, "revoke-first-notice").await;
    let got = change_first(
        &f,
        f.revoke_member(),
        f.step(
            "notify_user",
            json!({"recipientId": f.world.owner_id, "text": "hi"}),
            Some(Audience::Person(f.world.owner_id)),
            Vec::new(),
        ),
    )
    .await;
    println!("REVOKE-FIRST notice -> {got:?}");
    assert!(got.is_err(), "{got:?}");
    assert_eq!(
        count(
            &f.world.pool,
            "SELECT count(*) FROM penfii.domain_events WHERE target_id=$1 AND event_kind LIKE 'automation%notice%'",
            f.ticket
        )
        .await,
        0
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reader_added_open_when_a_message_starts_refuses_it(pool: PgPool) {
    let mut f = fixture(pool, "reader-first").await;
    let (admin, _) = invite_member(&f.world, f.world.workspace_id, "MEMBER").await;
    grant(&f.world, &f.project, admin, "ADMIN").await;
    let mut rooms = Vec::new();
    for name in ["rf-dest", "rf-src"] {
        let room = super::channel(&f.world, f.world.workspace_id, name, "PRIVATE").await;
        sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
            .bind(room)
            .bind(f.project_id)
            .execute(&f.world.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')",
        )
        .bind(room)
        .bind(f.member)
        .execute(&f.world.pool)
        .await
        .unwrap();
        rooms.push(room);
    }
    let (dest, src) = (rooms[0], rooms[1]);
    let secret = ticket(&f.world, &f.project, "secret").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(secret)
        .bind(src)
        .execute(&f.world.pool)
        .await
        .unwrap();
    f.scope.channel_ids = vec![dest, src];
    let got = change_first(
        &f,
        vec![(
            "INSERT INTO penfii.channel_members(channel_id, user_id, role) VALUES($1,$2,'MEMBER')"
                .into(),
            vec![dest, admin],
        )],
        f.step(
            "send_channel_message",
            json!({"channelId": dest, "text": "built from the secret ticket"}),
            Some(Audience::Channel(dest)),
            vec![secret],
        ),
    )
    .await;
    println!("REVOKE-FIRST reader_added -> {got:?}");
    assert_eq!(got, Err("audience_cannot_read".to_string()));
    assert_eq!(
        count(
            &f.world.pool,
            "SELECT count(*) FROM penfii.messages WHERE conversation_id=$1",
            dest
        )
        .await,
        0
    );
}

/// W3: the approver lost the source Ticket (it moved into a private channel the approver is not in) while the text built
/// from it was being written to a destination everyone else may read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_source_the_approver_lost_is_not_written_for_the_approver(pool: PgPool) {
    let f = fixture(pool, "approver-source").await;
    let src = super::channel(&f.world, f.world.workspace_id, "as-src", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(src)
        .bind(f.project_id)
        .execute(&f.world.pool)
        .await
        .unwrap();
    let secret = ticket(&f.world, &f.project, "source").await;
    let outcome = race(
        &f.world.pool,
        "ticket_comments",
        vec![(
            "UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1".into(),
            vec![secret, src],
        )],
        f.step(
            "comment",
            json!({"text": "text built from the source"}),
            Some(Audience::Ticket(f.ticket)),
            vec![secret],
        ),
    )
    .await;
    println!("RACE approver_source -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

/// Lock order against a person's transaction that holds a Ticket row and then changes who may read it. The step holds the
/// gate and waits for the row; the person holds the row and waits for the gate: PostgreSQL ends one of them
/// (`deadlock_detected`). Neither may hang, nothing half-done may stay, and the step's end must be the retryable one
/// (`db_unavailable`) or its write, never a lost permission check.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_deadlock_between_a_step_and_a_persons_row_lock_ends_one_side_cleanly(pool: PgPool) {
    let f = fixture(pool, "deadlock").await;
    let probe = harness_pool(&f.world.pool);
    let pool = &probe;
    let mut person = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM penfii.tickets WHERE id=$1 FOR UPDATE")
        .bind(f.ticket)
        .execute(&mut *person)
        .await
        .unwrap();
    let step = tokio::spawn(f.step(
        "update_fields",
        json!({"priority": "HIGH"}),
        None,
        Vec::new(),
    ));
    // The step has the gate and waits for the row: a session waits for a row lock (not an advisory lock).
    let mut at_row = false;
    for _ in 0..WAIT_STEPS {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND wait_event IN ('transactionid','tuple')",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if n > 0 {
            at_row = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(at_row, "the step never waited for the row");
    let changed = sqlx::query("UPDATE penfii.tickets SET trashed_at=now() WHERE id=$1")
        .bind(f.ticket)
        .execute(&mut *person)
        .await;
    let committed = match changed {
        Ok(_) => person.commit().await.is_ok(),
        Err(error) => {
            println!("DEADLOCK person -> {error}");
            false
        }
    };
    let ended = tokio::time::timeout(Duration::from_secs(20), step)
        .await
        .expect("the step hung")
        .unwrap();
    println!("DEADLOCK person committed={committed} step={ended:?}");
    match (&ended, committed) {
        // The person was ended: the step ran with the row.
        (Ok(_), false) => {}
        // The step was ended and may try again.
        (Err(code), true) => assert_eq!(code, "db_unavailable", "{code}"),
        (Err(code), false) => panic!("both sides ended: {code}"),
        (Ok(_), true) => panic!("a step wrote a Ticket the person had trashed first"),
    }
}

/// PFI-119 measurement, run by hand: `cargo test --test integration -- --ignored --nocapture permission_gate_cost`.
/// A Workspace of 2,000 people who all read the Project, the worst allowed audience (a private source, 2,000 readers asked
/// of it): the time of one step, of 16 steps at once (the gate lets one step write at a time per Workspace), and of a
/// permission change while steps are running or not. Prints the numbers; asserts nothing about speed.
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore]
async fn permission_gate_cost_with_two_thousand_people(pool: PgPool) {
    let mut f = fixture(pool, "gate-cost").await;
    let ws = f.world.workspace_id;
    sqlx::query(
        "WITH u AS (INSERT INTO penfii.users(id,email,email_key,display_name)
                    SELECT gen_random_uuid(), 'gc'||n||'@penfii.test', 'gc'||n||'@penfii.test', 'GC '||n
                    FROM generate_series(1,2000) n RETURNING id),
              m AS (INSERT INTO penfii.workspace_members(workspace_id,user_id,role) SELECT $1, id, 'MEMBER' FROM u RETURNING user_id)
         INSERT INTO penfii.project_user_grants(project_id,user_id,role) SELECT $2, user_id, 'VIEWER' FROM m",
    )
    .bind(ws)
    .bind(f.project_id)
    .execute(&f.world.pool)
    .await
    .unwrap();
    let open = super::channel(&f.world, ws, "gc-open", "PUBLIC").await;
    let private = super::channel(&f.world, ws, "gc-private", "PRIVATE").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id = ANY($1)")
        .bind(vec![open, private])
        .bind(f.project_id)
        .execute(&f.world.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role)
         SELECT $1, user_id, 'MEMBER' FROM penfii.workspace_members WHERE workspace_id=$2 ON CONFLICT DO NOTHING",
    )
    .bind(private)
    .bind(ws)
    .execute(&f.world.pool)
    .await
    .unwrap();
    let secret = ticket(&f.world, &f.project, "gc-secret").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(secret)
        .bind(private)
        .execute(&f.world.pool)
        .await
        .unwrap();
    f.scope.channel_ids = vec![open, private];
    let f = std::sync::Arc::new(f);
    let one = move |f: std::sync::Arc<Fixture>| async move {
        let started = std::time::Instant::now();
        let done = f
            .step(
                "send_channel_message",
                json!({"channelId": open, "text": "gate cost"}),
                Some(Audience::Channel(open)),
                vec![secret],
            )
            .await;
        assert!(done.is_ok(), "{done:?}");
        started.elapsed()
    };
    let mut single = Vec::new();
    for _ in 0..10 {
        single.push(one(f.clone()).await);
    }
    println!("GATE-COST one step, 10 in a row: mean {:?}", mean(&single));

    let started = std::time::Instant::now();
    let mut all = Vec::new();
    for _ in 0..4 {
        let batch: Vec<_> = (0..16).map(|_| tokio::spawn(one(f.clone()))).collect();
        for task in batch {
            all.push(task.await.unwrap());
        }
    }
    println!(
        "GATE-COST 64 steps, 16 at a time: wall {:?}, per step mean {:?}, max {:?}",
        started.elapsed(),
        mean(&all),
        all.iter().max().unwrap()
    );

    // A permission change (a person added to and removed from a channel), idle and under running steps.
    let person: Uuid = sqlx::query_scalar(
        "SELECT user_id FROM penfii.channel_members WHERE channel_id=$1 AND user_id <> ALL($2) LIMIT 1",
    )
    .bind(private)
    .bind(vec![f.world.owner_id, f.member])
    .fetch_one(&f.world.pool)
    .await
    .unwrap();
    // An unrelated channel: the change takes the gate but does not change what the running steps may do.
    let other = super::channel(&f.world, ws, "gc-other", "PRIVATE").await;
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
    )
    .bind(other)
    .bind(person)
    .execute(&f.world.pool)
    .await
    .unwrap();
    // The change runs on a connection of its own: the test pool is small and the running steps would take it.
    use sqlx::Connection;
    let mut conn = sqlx::PgConnection::connect_with(&f.world.pool.connect_options())
        .await
        .unwrap();
    async fn change(conn: &mut sqlx::PgConnection, other: Uuid, person: Uuid) -> Duration {
        let started = std::time::Instant::now();
        sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
            .bind(other)
            .bind(person)
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
        )
        .bind(other)
        .bind(person)
        .execute(&mut *conn)
        .await
        .unwrap();
        started.elapsed()
    }
    let mut idle = Vec::new();
    for _ in 0..20 {
        idle.push(change(&mut conn, other, person).await);
    }
    println!(
        "GATE-COST permission change idle: mean {:?}, max {:?}",
        mean(&idle),
        idle.iter().max().unwrap()
    );
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let runners: Vec<_> = (0..8)
        .map(|_| {
            let (f, stop) = (f.clone(), stop.clone());
            tokio::spawn(async move {
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    one(f.clone()).await;
                }
            })
        })
        .collect();
    let mut busy = Vec::new();
    for _ in 0..20 {
        busy.push(change(&mut conn, other, person).await);
    }
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    for runner in runners {
        runner.await.unwrap();
    }
    println!(
        "GATE-COST permission change with 8 steps running: mean {:?}, max {:?}",
        mean(&busy),
        busy.iter().max().unwrap()
    );
}

fn mean(times: &[Duration]) -> Duration {
    times.iter().sum::<Duration>() / u32::try_from(times.len()).unwrap()
}

/// A permission change waits for the step that holds the gate, not for the steps queued behind it: one step is held in
/// its write, three more wait for the gate, and a revocation arrives. When the held step commits, the revocation commits
/// next and the three are refused; if the revocation had queued behind them they would have written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revocation_waits_for_the_one_step_that_holds_the_gate_not_for_those_queued(
    pool: PgPool,
) {
    let f = fixture(pool, "queue").await;
    let probe = harness_pool(&f.world.pool);
    let pool = &probe;
    install_pause(pool, "ticket_comments").await;
    // The test pool holds five connections: the held step, three queued steps and the polling take them, so the holder
    // of the pause lock and the changer use connections of their own.
    use sqlx::Connection;
    let mut holder = sqlx::PgConnection::connect_with(&pool.connect_options())
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut holder)
        .await
        .unwrap();
    let comment = || {
        f.step(
            "comment",
            json!({"text": "queued"}),
            Some(Audience::Ticket(f.ticket)),
            Vec::new(),
        )
    };
    let first = tokio::spawn(comment());
    // The first step stands at its write, holding the gate.
    let mut reached = false;
    for _ in 0..WAIT_STEPS {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if n > 0 {
            reached = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(reached);
    let queued: Vec<_> = (0..3).map(|_| tokio::spawn(comment())).collect();
    // The three ask for the gate and are refused: three sessions idle in their transactions after the ask.
    let mut asking = false;
    for _ in 0..WAIT_STEPS {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND query LIKE '%pg_try_advisory_xact_lock(penfii.permission_gate_key%'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if n >= 3 {
            asking = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(asking, "the queued steps never asked for the gate");
    let mut changer = sqlx::PgConnection::connect_with(&pool.connect_options())
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut changer)
        .await
        .unwrap();
    let (project, member) = (f.project_id, f.member);
    let change = tokio::spawn(async move {
        sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1 AND user_id=$2")
            .bind(project)
            .bind(member)
            .execute(&mut changer)
            .await
            .unwrap();
    });
    let mut blocked = false;
    for _ in 0..WAIT_STEPS {
        let n: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock')",
        )
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap();
        if n {
            blocked = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(blocked, "the revocation did not wait for the held step");
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut holder)
        .await
        .unwrap();
    holder.close().await.unwrap();
    let first = first.await.unwrap();
    change.await.unwrap();
    let mut refused = 0;
    for task in queued {
        let got = task.await.unwrap();
        println!("QUEUE queued step -> {got:?}");
        refused += usize::from(got.is_err());
    }
    println!("QUEUE held step -> {first:?}");
    assert!(first.is_ok(), "{first:?}");
    assert_eq!(
        refused, 3,
        "a step queued before the revocation still wrote"
    );
}

/// The kinds that remain (every write path an Automation action reaches takes the gate): the approver loses the role
/// while the step is at its first write to `table`; `revoke_in_target` takes the role away in the Project the step
/// writes into when that is another one.
#[allow(clippy::too_many_arguments)]
async fn remaining_kind(pool: PgPool, name: &str, kind: &'static str, table: &str, role: &str) {
    let f = fixture_as(pool, name, role).await;
    let (target, _) = new_project(&f.world, f.world.workspace_id, &format!("{name}-target")).await;
    let target_id: Uuid = target.parse().unwrap();
    grant(&f.world, &target, f.member, role).await;
    let mut scope = f.scope.clone();
    scope.project_ids.push(target_id);
    let other = ticket(&f.world, &f.project, "other").await;
    let status: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(target_id)
    .fetch_one(&f.world.pool)
    .await
    .unwrap();
    let sprint: Option<Uuid> = if kind == "assign_sprint" {
        let (code, made) = super::post_as(
            &f.world,
            &f.world.owner_cookie,
            &format!("/v1/projects/{}/sprints", f.project),
            &Uuid::new_v4().to_string(),
            json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13","timeZone":"Europe/London","estimateUnit":"HOURS"}),
        )
        .await;
        assert!(code.is_success(), "{made}");
        Some(made["id"].as_str().unwrap().parse().unwrap())
    } else {
        None
    };
    if kind == "remove_dependency" {
        sqlx::query("INSERT INTO penfii.ticket_dependencies(id,workspace_id,project_id,predecessor_id,successor_id,kind,created_by) VALUES(gen_random_uuid(),$1,$2,$3,$4,'BLOCKS',$5)")
            .bind(f.world.workspace_id)
            .bind(f.project_id)
            .bind(f.ticket)
            .bind(other)
            .bind(f.world.owner_id)
            .execute(&f.world.pool)
            .await
            .unwrap();
    }
    let params = match kind {
        "copy_ticket" => json!({"projectId": f.project_id, "title": "copy"}),
        "create_subtask" => json!({"title": "child"}),
        "remove_dependency" => json!({"otherTicketId": other}),
        "move_ticket" => json!({"projectId": target_id}),
        "mirror_ticket" => json!({"projectId": target_id, "statusId": status}),
        "assign_sprint" => json!({"sprintId": sprint}),
        _ => unreachable!(),
    };
    let pool = f.world.pool.clone();
    let write = {
        let (approver, workspace_id, ticket) = (f.member, f.world.workspace_id, f.ticket);
        async move {
            let idem = format!("race:{}", Uuid::new_v4());
            let ctx = StepContext {
                sources: &[],
                pool: &pool,
                workspace_id,
                approver,
                ticket_id: Some(ticket),
                idem: &idem,
                scope: &scope,
                changes: None,
            };
            audience::execute_guarded(&ctx, kind, &params, None, &[])
                .await
                .map_err(|failure| failure.code)
        }
    };
    let outcome = race(&f.world.pool, table, f.revoke_member(), write).await;
    println!("RACE {name} -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}

macro_rules! remaining {
    ($name:ident, $kind:literal, $table:literal, $role:literal) => {
        #[sqlx::test(migrator = "crate::common::GUARD")]
        async fn $name(pool: PgPool) {
            remaining_kind(pool, stringify!($name), $kind, $table, $role).await;
        }
    };
}
remaining!(
    copy_after_the_approver_lost_the_role,
    "copy_ticket",
    "tickets",
    "EDITOR"
);
remaining!(
    subtask_after_the_approver_lost_the_role,
    "create_subtask",
    "tickets",
    "EDITOR"
);
remaining!(
    remove_dependency_after_the_approver_lost_the_role,
    "remove_dependency",
    "ticket_dependencies",
    "ADMIN"
);
remaining!(
    move_after_the_approver_lost_the_role,
    "move_ticket",
    "tickets",
    "ADMIN"
);
remaining!(
    mirror_after_the_approver_lost_the_role,
    "mirror_ticket",
    "ticket_mirrors",
    "EDITOR"
);
remaining!(
    sprint_after_the_approver_lost_the_role,
    "assign_sprint",
    "sprint_assignments",
    "EDITOR"
);

/// By construction: every table the permission SQL an Automation step relies on reads is either gated (a
/// `permission_gate` trigger: migration 0008) or on this reviewed list with the reason it is not, and for a table whose
/// trigger fires only when some columns change (teams, projects, tickets) every column of it that the SQL reads is one of
/// those columns or one that never changes. A new table or a new column in that SQL fails here until somebody decides
/// which it is. The SQL is read whole: each function from its start to its closing brace, and the body of
/// `in_share_scope` (and the definition of its set form, `project_participants`) from the database.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_table_the_permission_reads_use_is_gated_or_reviewed(pool: PgPool) {
    let _world = World::new(pool.clone()).await;
    let mut sql = String::new();
    for text in [
        include_str!("../../../crates/core/src/project_role.rs"),
        include_str!("../../../crates/core/src/access/mod.rs"),
        include_str!("../../../crates/core/src/automation/audience.rs"),
    ] {
        sql.push_str(text);
    }
    // The approver check inside the gate, in `step_gate`: from its start to the end of the function.
    let platform = include_str!("../../../crates/core/src/platform/automation_step.rs");
    sql.push_str(function_text(platform, "pub async fn step_gate"));
    // `ticket_readable_sql` only: the rest of visibility.rs reads Docs, files and messages, which no step reads.
    let visibility = include_str!("../../../crates/core/src/visibility.rs");
    sql.push_str(function_text(
        visibility,
        "pub(crate) fn ticket_readable_sql",
    ));
    // `in_share_scope` and the half of it that reads the grants (`has_project_role`, migration 0009).
    let functions: Vec<String> = sqlx::query_scalar(
        "SELECT prosrc FROM pg_proc WHERE proname IN ('in_share_scope', 'has_project_role') ORDER BY proname",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(functions.len(), 2);
    for function in functions {
        sql.push_str(&function);
    }
    // The set form of `in_share_scope`, which the shared channel condition reads (PFI-220): its tables are read from the
    // view's definition.
    // With nothing on the search path every table in it is named with its schema.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL search_path TO pg_catalog")
        .execute(&mut *tx)
        .await
        .unwrap();
    let view: String =
        sqlx::query_scalar("SELECT pg_get_viewdef('penfii.project_participants'::regclass)")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert!(view.contains("penfii.project_user_grants"), "{view}");
    sql.push_str(&view);
    let mut used = std::collections::BTreeSet::new();
    let mut rest = sql.as_str();
    while let Some(at) = rest.find("penfii.") {
        rest = &rest[at + "penfii.".len()..];
        let name: String = rest
            .chars()
            .take_while(|c| c.is_ascii_lowercase() || *c == '_')
            .collect();
        if !name.is_empty() {
            used.insert(name);
        }
    }
    let triggers: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.relname::text, pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
         WHERE t.tgname='permission_gate' AND NOT t.tgisinternal",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let gated: std::collections::BTreeSet<String> =
        triggers.iter().map(|(table, _)| table.clone()).collect();
    // Not permission data of a step: the function itself, and rows whose workspace and kind never change.
    let reviewed = [
        "in_share_scope",       // the function: its tables are read here from its body
        "has_project_role",     // the grants half of it: read here from its body too
        "project_participants", // a view: its tables are read here from its definition
        "permission_gate_key",  // the gate's own function
        "conversations",        // a conversation's workspace and kind never change
    ];
    let ungated: Vec<_> = used
        .iter()
        .filter(|name| !gated.contains(*name) && !reviewed.contains(&name.as_str()))
        .collect();
    println!("PERMISSION TABLES used {used:?}\ngated {gated:?}");
    assert!(
        ungated.is_empty(),
        "tables the permission SQL reads that no permission_gate trigger covers: {ungated:?}"
    );
    // And every gated table is one that is used, so the list does not rot.
    let unused: Vec<_> = gated.iter().filter(|name| !used.contains(*name)).collect();
    assert!(unused.is_empty(), "gated but no longer read: {unused:?}");

    // Columns. A trigger with a WHEN clause fires only when the columns it names change; the others of that table that the
    // SQL reads must be columns that never change (reviewed here with the reason).
    let never_change: std::collections::BTreeMap<&str, &[&str]> =
        std::collections::BTreeMap::from([
            ("teams", &["id", "workspace_id", "created_at"][..]),
            ("projects", &["id", "workspace_id", "created_at"][..]),
            // `archived_at`: the match is by column name, and the permission SQL reads it of a Team (`tt.archived_at`,
            // `access/mod.rs`); an archived Ticket stays readable, so the column of a Ticket decides nobody's access.
            (
                "tickets",
                &["id", "workspace_id", "created_at", "archived_at"][..],
            ),
            // The account's kind (human or service) is fixed when it is made; `disabled_at` is what the trigger watches.
            ("users", &["id", "kind", "created_at"][..]),
        ]);
    let mut checked = 0;
    for (table, definition) in &triggers {
        let Some(when) = definition.split(" WHEN ").nth(1) else {
            continue;
        };
        let fired_by = columns_named_in(when);
        assert!(
            !fired_by.is_empty(),
            "{table}: no column in the WHEN clause {when}"
        );
        let columns: Vec<String> = sqlx::query_scalar(
            "SELECT column_name::text FROM information_schema.columns WHERE table_schema='penfii' AND table_name=$1",
        )
        .bind(table)
        .fetch_all(&pool)
        .await
        .unwrap();
        let allowed = never_change.get(table.as_str()).copied().unwrap_or(&[]);
        let all_read: Vec<&String> = columns
            .iter()
            .filter(|column| {
                sql.contains(&format!(".{column}")) || sql.contains(&format!("{table}.{column}"))
            })
            .collect();
        let read: Vec<&String> = all_read
            .iter()
            .copied()
            .filter(|column| !fired_by.contains(*column) && !allowed.contains(&column.as_str()))
            .collect();
        println!(
            "PERMISSION COLUMNS {table}: read {all_read:?}, fire on {fired_by:?}, never change {allowed:?}, unreviewed {read:?}"
        );
        assert!(
            read.is_empty(),
            "{table}: the permission SQL reads columns the trigger does not fire on: {read:?}"
        );
        checked += 1;
    }
    assert!(
        checked >= 3,
        "the column-filtered triggers were not found ({checked})"
    );
}

/// The text of the function that starts with `start`: up to its closing brace at the start of a line.
fn function_text<'a>(source: &'a str, start: &str) -> &'a str {
    let from = source
        .find(start)
        .unwrap_or_else(|| panic!("{start} not found"));
    let to = source[from..]
        .find("\n}\n")
        .unwrap_or_else(|| panic!("the end of {start} not found"));
    &source[from..from + to + 3]
}

/// The columns a trigger's WHEN clause compares (`OLD.<column> IS DISTINCT FROM NEW.<column>`).
fn columns_named_in(when: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = when;
    while let Some(at) = rest.find("old.").or_else(|| rest.find("OLD.")) {
        rest = &rest[at + 4..];
        let name: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// A bulk permission change (500 members removed from a channel, then a whole Team's membership and grants removed, each
/// in one transaction) neither deadlocks with running steps nor starves: steps asked while the transaction is open wait
/// for its commit and then finish, the transaction itself never waits for them, and all of it ends.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_bulk_permission_change_and_running_steps_all_finish_without_a_deadlock(pool: PgPool) {
    let f = std::sync::Arc::new(fixture(pool, "bulk").await);
    let ws = f.world.workspace_id;
    let room = super::channel(&f.world, ws, "bulk-room", "PRIVATE").await;
    let team = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.teams(id, workspace_id, name) VALUES($1,$2,'bulk-team')")
        .bind(team)
        .bind(ws)
        .execute(&f.world.pool)
        .await
        .unwrap();
    sqlx::query(
        "WITH u AS (INSERT INTO penfii.users(id,email,email_key,display_name)
                    SELECT gen_random_uuid(), 'bk'||n||'@penfii.test', 'bk'||n||'@penfii.test', 'BK '||n
                    FROM generate_series(1,500) n RETURNING id),
              m AS (INSERT INTO penfii.workspace_members(workspace_id,user_id,role) SELECT $1, id, 'MEMBER' FROM u RETURNING user_id),
              c AS (INSERT INTO penfii.channel_members(channel_id,user_id,role) SELECT $2, user_id, 'MEMBER' FROM m RETURNING user_id),
              t AS (INSERT INTO penfii.team_members(team_id,user_id,role) SELECT $3, user_id, 'MEMBER' FROM m RETURNING user_id)
         INSERT INTO penfii.project_teams(project_id, team_id, access_role) VALUES($4,$3,'EDITOR')",
    )
    .bind(ws)
    .bind(room)
    .bind(team)
    .bind(f.project_id)
    .execute(&f.world.pool)
    .await
    .unwrap();

    let probe = harness_pool(&f.world.pool);
    let step = |f: std::sync::Arc<Fixture>| async move {
        f.step(
            "comment",
            json!({"text": "bulk"}),
            Some(Audience::Ticket(f.ticket)),
            Vec::new(),
        )
        .await
    };
    // 1. The bulk change is open (rows deleted, not committed); steps are asked and wait; then it commits.
    let mut bulk = probe.begin().await.unwrap();
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1")
        .bind(room)
        .execute(&mut *bulk)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.team_members WHERE team_id=$1")
        .bind(team)
        .execute(&mut *bulk)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.project_teams WHERE team_id=$1")
        .bind(team)
        .execute(&mut *bulk)
        .await
        .unwrap();
    let running: Vec<_> = (0..3).map(|_| tokio::spawn(step(f.clone()))).collect();
    let mut asking = false;
    for _ in 0..WAIT_STEPS {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND query LIKE '%pg_try_advisory_xact_lock(penfii.permission_gate_key%'",
        )
        .fetch_one(&probe)
        .await
        .unwrap();
        if n >= 3 {
            asking = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(asking, "the steps never asked for the gate");
    bulk.commit().await.unwrap();
    for task in running {
        let got = tokio::time::timeout(Duration::from_secs(60), task)
            .await
            .expect("a step hung")
            .unwrap();
        assert!(got.is_ok(), "{got:?}");
    }
    // 2. Steps run back to back while a bulk change of 500 rows (one statement, then another transaction of three) runs.
    sqlx::query("INSERT INTO penfii.channel_members(channel_id,user_id,role) SELECT $1, user_id, 'MEMBER' FROM penfii.workspace_members WHERE workspace_id=$2 AND user_id NOT IN ($3,$4) ON CONFLICT DO NOTHING")
        .bind(room)
        .bind(ws)
        .bind(f.world.owner_id)
        .bind(f.member)
        .execute(&f.world.pool)
        .await
        .unwrap();
    // The order is controlled, not timed: the bulk change starts only after every loop has finished a step (so the loops
    // are running, not still being scheduled), and the test goes on after the commit only when every loop has finished a
    // step that began after the commit (so nothing starved). How long either takes does not matter, only the order.
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let counts: Vec<std::sync::Arc<AtomicUsize>> = (0..2)
        .map(|_| std::sync::Arc::new(AtomicUsize::new(0)))
        .collect();
    let loops: Vec<_> = counts
        .iter()
        .map(|count| {
            let (f, stop, count) = (f.clone(), stop.clone(), count.clone());
            tokio::spawn(async move {
                while !stop.load(SeqCst) {
                    let got = step(f.clone()).await;
                    assert!(got.is_ok(), "{got:?}");
                    count.fetch_add(1, SeqCst);
                }
            })
        })
        .collect();
    // A loop that fails or hangs ends the wait with its own message (a hang is the 60 seconds, never a wait for load).
    let reach = |wanted: Vec<usize>, what: &'static str| {
        let counts = counts.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(60), async {
                while counts.iter().zip(&wanted).any(|(c, w)| c.load(SeqCst) < *w) {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            })
            .await
            .expect(what)
        }
    };
    reach(
        vec![1, 1],
        "the step loops never ran a step before the bulk change",
    )
    .await;
    let bulk = tokio::time::timeout(Duration::from_secs(60), async {
        let mut tx = probe.begin().await.unwrap();
        sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1")
            .bind(room)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("UPDATE penfii.teams SET archived_at=now() WHERE id=$1")
            .bind(team)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    })
    .await;
    bulk.expect("the bulk change did not finish");
    // A step may have been in flight at the commit; one more finished after it proves the steps go on.
    let after: Vec<usize> = counts.iter().map(|c| c.load(SeqCst) + 2).collect();
    reach(after, "the steps did not go on after the bulk change").await;
    stop.store(true, SeqCst);
    for task in loops {
        tokio::time::timeout(Duration::from_secs(60), task)
            .await
            .expect("a step loop hung")
            .unwrap();
    }
    let steps: usize = counts.iter().map(|c| c.load(SeqCst)).sum();
    println!("BULK steps completed around the bulk change: {steps}");
    assert!(steps >= 2 * 3);
}

/// The lead's requirement 2, through the real service functions (the test above reaches the triggers with SQL): 150
/// people hold a direct Project grant, a Team seat and a channel seat; while two loops of Automation steps run, the owner
/// removes the 150 grants one call at a time (`remove_grant`), 75 Team seats (`remove_team_member`) and 75 whole
/// memberships (`admin::remove_member`, each with its grants and seats) in a second task at once, and then archives the
/// Team (`set_team_archived`) that holds the rest. Every call succeeds (no 503 from a deadlock), every step succeeds
/// (the approver's own rights never changed), and all of it ends.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn bulk_permission_changes_through_the_services_finish_with_running_steps(pool: PgPool) {
    let f = std::sync::Arc::new(fixture(pool, "bulk-services").await);
    let ws = f.world.workspace_id;
    let room = super::channel(&f.world, ws, "bulk-services-room", "PRIVATE").await;
    let team = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.teams(id, workspace_id, name) VALUES($1,$2,'bulk-services-team')",
    )
    .bind(team)
    .bind(ws)
    .execute(&f.world.pool)
    .await
    .unwrap();
    let people: Vec<Uuid> = sqlx::query_scalar(
        "WITH u AS (INSERT INTO penfii.users(id,email,email_key,display_name)
                    SELECT gen_random_uuid(), 'bs'||n||'@penfii.test', 'bs'||n||'@penfii.test', 'BS '||n
                    FROM generate_series(1,150) n RETURNING id),
              m AS (INSERT INTO penfii.workspace_members(workspace_id,user_id,role) SELECT $1, id, 'MEMBER' FROM u RETURNING user_id),
              g AS (INSERT INTO penfii.project_user_grants(project_id,user_id,role) SELECT $4, user_id, 'EDITOR' FROM m RETURNING user_id),
              c AS (INSERT INTO penfii.channel_members(channel_id,user_id,role) SELECT $2, user_id, 'MEMBER' FROM m RETURNING user_id),
              t AS (INSERT INTO penfii.team_members(team_id,user_id,role) SELECT $3, user_id, 'MEMBER' FROM m RETURNING user_id)
         SELECT user_id FROM m ORDER BY user_id",
    )
    .bind(ws)
    .bind(room)
    .bind(team)
    .bind(f.project_id)
    .fetch_all(&f.world.pool)
    .await
    .unwrap();
    assert_eq!(people.len(), 150);
    let probe = harness_pool(&f.world.pool);
    let owner = f.world.owner_id;
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let loops: Vec<_> = (0..2)
        .map(|_| {
            let (f, stop) = (f.clone(), stop.clone());
            tokio::spawn(async move {
                let mut done = 0;
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    let got = f
                        .step(
                            "comment",
                            json!({"text": "bulk services"}),
                            Some(Audience::Ticket(f.ticket)),
                            Vec::new(),
                        )
                        .await;
                    assert!(got.is_ok(), "{got:?}");
                    done += 1;
                }
                done
            })
        })
        .collect();
    // Three disjoint groups: a person's membership removed would make a grant removal for the same person "not found".
    let (grants, seats, members) = (
        people[..60].to_vec(),
        people[60..105].to_vec(),
        people[105..].to_vec(),
    );
    let project = f.project_id;
    let db = probe.clone();
    let removing_grants = tokio::spawn(async move {
        for person in grants {
            penfii_core::project_access::remove_grant(&db, owner, project, person)
                .await
                .unwrap_or_else(|e| panic!("remove_grant {person}: {e:?}"));
        }
    });
    let db = probe.clone();
    let removing_people = tokio::spawn(async move {
        for person in &seats {
            penfii_core::teams::remove_team_member(&db, owner, ws, team, *person)
                .await
                .unwrap_or_else(|e| panic!("remove_team_member {person}: {e:?}"));
        }
        for person in &members {
            penfii_core::admin::remove_member(&db, owner, ws, *person)
                .await
                .unwrap_or_else(|e| panic!("remove_member {person}: {e:?}"));
        }
        penfii_core::teams::set_team_archived(&db, owner, ws, team, true)
            .await
            .unwrap_or_else(|e| panic!("set_team_archived: {e:?}"));
    });
    let ended = tokio::time::timeout(Duration::from_secs(120), async {
        removing_grants.await.unwrap();
        removing_people.await.unwrap();
    })
    .await;
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut steps = 0;
    for task in loops {
        steps += tokio::time::timeout(Duration::from_secs(60), task)
            .await
            .expect("a step loop hung")
            .unwrap();
    }
    ended.expect("the bulk changes did not finish");
    let left: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM penfii.project_user_grants WHERE project_id=$1 AND user_id = ANY($2)),
                (SELECT count(*) FROM penfii.team_members WHERE team_id=$4 AND user_id = ANY($3)),
                (SELECT count(*) FROM penfii.workspace_members WHERE workspace_id=$5 AND user_id = ANY($6) AND state = 'ACTIVE')",
    )
    .bind(project)
    .bind(&people[..60])
    .bind(&people[60..105])
    .bind(team)
    .bind(ws)
    .bind(&people[105..])
    .fetch_one(&f.world.pool)
    .await
    .unwrap();
    assert_eq!(
        left,
        (0, 0, 0),
        "60 grants, 45 Team seats and 45 memberships are inactive"
    );
    println!("BULK-SERVICES steps completed while the services ran: {steps}");
    assert!(steps > 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Lock order of the services that change permissions (review of PFI-119, BLOCKING 1 and SHOULD-FIX 3).
//
// A service reached through the product (the API's `remove_grant`, a Ticket's trash, a channel's member removal) locks
// its own rows and writes a permission row; the write reaches the gate through the migration's trigger. An Automation
// step holds the gate and then locks the Project or Ticket row. Opposite orders on two locks end in a deadlock that
// PostgreSQL resolves by failing one of them after `deadlock_timeout`: the person's request (503) or the step (retried
// later although it should have been refused). The services therefore take the gate first. These tests call the real
// service functions and hold them just before their permission write, with the step started meanwhile.
// ---------------------------------------------------------------------------------------------------------------

/// Like `install_pause`, but the trigger is named to fire before the gate's own trigger (`permission_gate`): the
/// service has taken every lock it takes before the write, and nothing yet of the gate trigger's.
async fn install_hold(pool: &PgPool, table: &str, events: &str) {
    sqlx::query(&format!(
        "CREATE OR REPLACE FUNCTION penfii.race_pause() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_lock({PAUSE_KEY}); PERFORM pg_advisory_unlock({PAUSE_KEY}); IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$"
    ))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(&format!(
        "CREATE TRIGGER a_hold BEFORE {events} ON penfii.{table} FOR EACH ROW EXECUTE FUNCTION penfii.race_pause()"
    ))
    .execute(pool)
    .await
    .unwrap();
}

/// Runs `service` until it stands just before its permission write, starts `step`, waits until the step is either
/// waiting for a row the service holds or asking for the gate, lets the service go on, and returns both results.
async fn service_then_step<S, T>(
    f: &Fixture,
    table: &str,
    events: &str,
    service: S,
    step: T,
) -> (Result<(), String>, Result<Value, String>)
where
    S: std::future::Future<Output = Result<(), String>> + Send + 'static,
    T: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    let probe = harness_pool(&f.world.pool);
    let pool = &probe;
    install_hold(pool, table, events).await;
    let mut holder = pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    let serving = tokio::spawn(service);
    let held = poll(|| async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap()
            > 0
    })
    .await;
    assert!(held, "the service never reached its permission write");
    let stepping = tokio::spawn(step);
    // The step is waiting for a row lock the service holds (it took the gate first), or is asking for the gate that the
    // service holds shared (it sleeps between two asks).
    let waiting = poll(|| async {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname=current_database()
               AND ((wait_event_type='Lock' AND wait_event IN ('transactionid','tuple'))
                 OR (state='idle in transaction' AND query LIKE '%pg_try_advisory_xact_lock(penfii.permission_gate_key%')))",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    })
    .await;
    assert!(waiting, "the step never met the service");
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(PAUSE_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    drop(holder);
    let served = tokio::time::timeout(Duration::from_secs(60), serving)
        .await
        .expect("the service hung")
        .unwrap();
    let stepped = tokio::time::timeout(Duration::from_secs(60), stepping)
        .await
        .expect("the step hung")
        .unwrap();
    (served, stepped)
}

/// What the contract asks of such a meeting: the person's change succeeds (no 503 after a deadlock), and the step, which
/// the change excluded, is refused for a permission reason (not set aside as a retryable `db_unavailable`).
fn assert_clean(served: &Result<(), String>, stepped: &Result<Value, String>) {
    assert!(
        served.is_ok(),
        "the person's change failed: {served:?} (the step: {stepped:?})"
    );
    match stepped {
        Err(code) => assert_ne!(
            code, "db_unavailable",
            "the step was ended by a deadlock instead of refused"
        ),
        Ok(value) => panic!("the step wrote after the change committed first: {value}"),
    }
}

/// `remove_grant` locks the Project row (`admin_of`) before its write reaches the gate.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn removing_a_grant_through_the_service_does_not_deadlock_with_a_running_step(pool: PgPool) {
    let f = fixture(pool, "grant-order").await;
    let (db, owner, project, member) = (
        f.world.pool.clone(),
        f.world.owner_id,
        f.project_id,
        f.member,
    );
    let (served, stepped) = service_then_step(
        &f,
        "project_user_grants",
        "DELETE",
        async move {
            penfii_core::project_access::remove_grant(&db, owner, project, member)
                .await
                .map(|_| ())
                .map_err(|e| format!("{e:?}"))
        },
        f.step(
            "update_fields",
            json!({"priority": "HIGH"}),
            None,
            Vec::new(),
        ),
    )
    .await;
    println!("ORDER remove_grant -> {served:?} / {stepped:?}");
    assert_clean(&served, &stepped);
}

/// A Ticket's trash locks the Ticket row before its write reaches the gate.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn trashing_a_ticket_through_the_service_does_not_deadlock_with_a_running_step(pool: PgPool) {
    let f = fixture(pool, "trash-order").await;
    let (db, owner, ticket) = (f.world.pool.clone(), f.world.owner_id, f.ticket);
    let (served, stepped) = service_then_step(
        &f,
        "tickets",
        "UPDATE",
        async move {
            penfii_core::work::ticket_lifecycle::trash_ticket(&db, owner, ticket)
                .await
                .map(|_| ())
                .map_err(|e| format!("{e:?}"))
        },
        f.step(
            "update_fields",
            json!({"priority": "HIGH"}),
            None,
            Vec::new(),
        ),
    )
    .await;
    println!("ORDER trash_ticket -> {served:?} / {stepped:?}");
    assert_clean(&served, &stepped);
}

// ---------------------------------------------------------------------------------------------------------------
// Review of PFI-119, BLOCKING 2: a copy's text (its title) may be built from search results, like a new Ticket's.
// ---------------------------------------------------------------------------------------------------------------

/// The copy lands in Project O, whose readers include someone who may not read the source Ticket's Project S; the title
/// was built from that source (`sources`). The step must be refused like `create_ticket`, through the same functions
/// the runner calls (`of_step`, then `execute_guarded`), and nothing is written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_whose_text_came_from_a_source_its_readers_may_not_read_is_refused(pool: PgPool) {
    let mut f = fixture_as(pool, "copy-audience", "ADMIN").await;
    let (other, _) = new_project(&f.world, f.world.workspace_id, "copy-destination").await;
    let other_id: Uuid = other.parse().unwrap();
    grant(&f.world, &other, f.member, "EDITOR").await;
    let (reader, _) = invite_member(&f.world, f.world.workspace_id, "MEMBER").await;
    grant(&f.world, &other, reader, "VIEWER").await;
    f.scope.project_ids.push(other_id);
    let params = json!({"projectId": other_id, "title": "built from the source"});
    let audience = audience::of_step(&f.world.pool, "copy_ticket", &params, Some(f.ticket))
        .await
        .unwrap();
    assert!(
        matches!(audience, Some(Audience::NewTicketIn(project)) if project == other_id),
        "a copy has the readers of the Project it lands in: {audience:?}"
    );
    let count = |pool: PgPool| async move {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.tickets")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let before = count(f.world.pool.clone()).await;
    let refused = f
        .step("copy_ticket", params.clone(), audience, vec![f.ticket])
        .await;
    assert_eq!(refused, Err("audience_cannot_read".to_string()));
    assert_eq!(
        count(f.world.pool.clone()).await,
        before,
        "nothing was written"
    );
    // The same copy with no source in its text is allowed.
    let audience = audience::of_step(&f.world.pool, "copy_ticket", &params, Some(f.ticket))
        .await
        .unwrap();
    let allowed = f.step("copy_ticket", params, audience, Vec::new()).await;
    assert!(allowed.is_ok(), "{allowed:?}");
}

// ---------------------------------------------------------------------------------------------------------------
// Review of PFI-119, SHOULD-FIX 1: a disabled account is not an approver that can act.
// ---------------------------------------------------------------------------------------------------------------

/// The owner disables the approver's account through the service; the next step (a write that the approver's Project role
/// alone would allow) is refused.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_step_of_a_disabled_approver_is_refused(pool: PgPool) {
    let f = fixture(pool, "disabled-approver").await;
    let before = f
        .step(
            "update_fields",
            json!({"priority": "LOW"}),
            None,
            Vec::new(),
        )
        .await;
    assert!(before.is_ok(), "{before:?}");
    penfii_core::accounts::set_account_disabled(
        &f.world.pool,
        f.world.owner_id,
        f.world.workspace_id,
        f.member,
        true,
    )
    .await
    .unwrap();
    let after = f
        .step(
            "update_fields",
            json!({"priority": "HIGH"}),
            None,
            Vec::new(),
        )
        .await;
    assert_eq!(
        after,
        Err("forbidden".to_string()),
        "a disabled account must not write"
    );
    let priority: Option<String> =
        sqlx::query_scalar("SELECT priority FROM penfii.tickets WHERE id=$1")
            .bind(f.ticket)
            .fetch_one(&f.world.pool)
            .await
            .unwrap();
    assert_eq!(priority.as_deref(), Some("LOW"));
}

/// The account is disabled (committed) while a step's write is open: the change waits for the write (gate), or, when it
/// committed first, the write does not happen.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn disabling_the_approver_while_a_step_writes_is_ordered_by_the_gate(pool: PgPool) {
    let f = fixture(pool, "disable-race").await;
    let outcome = race(
        &f.world.pool,
        "ticket_comments",
        vec![(
            "UPDATE penfii.users SET disabled_at = now() WHERE id = $1".into(),
            vec![f.member],
        )],
        f.step(
            "comment",
            json!({"text": "hello"}),
            Some(Audience::Ticket(f.ticket)),
            Vec::new(),
        ),
    )
    .await;
    println!("RACE disable approver -> {outcome:?}");
    assert!(!outcome.violated(), "{outcome:?}");
}
