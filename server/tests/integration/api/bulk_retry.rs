//! PFI-329: a bulk change sent again with the same key retries what failed for a passing reason, answers what was
//! applied as applied, and keeps a refusal that would be the same again.

use axum::http::StatusCode;
use penfii_core::CoreError;
use penfii_core::scope::{BulkChange, bulk_change};
use penfii_core::work::change_status;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::{World, make_ticket, new_project, post_as};

struct Setup {
    world: World,
    project: Uuid,
    tickets: [Uuid; 2],
}

async fn setup(pool: PgPool) -> Setup {
    let world = World::new(pool).await;
    let (project, _) = new_project(&world, world.workspace_id, "Bulk").await;
    let mut tickets = [Uuid::nil(); 2];
    for ticket in &mut tickets {
        let (status, body) = make_ticket(
            &world,
            &project,
            &Uuid::new_v4().to_string(),
            json!({"title": "One"}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        *ticket = body["id"].as_str().unwrap().parse().unwrap();
    }
    Setup {
        project: project.parse().unwrap(),
        world,
        tickets,
    }
}

impl Setup {
    /// Per Ticket, `"ok"` or the code it was refused or failed with.
    async fn send(
        &self,
        tickets: &[Uuid],
        change: BulkChange,
        key: &str,
    ) -> Result<Vec<String>, CoreError> {
        let (result, _) = bulk_change(
            &self.world.pool,
            self.world.owner_id,
            self.world.workspace_id,
            tickets.to_vec(),
            change,
            key,
        )
        .await?;
        Ok(result
            .items
            .into_iter()
            .map(|item| item.code.unwrap_or_else(|| "ok".into()))
            .collect())
    }

    /// A new sprint or milestone of the Project, by its id.
    async fn planned(&self, path: &str, body: serde_json::Value) -> Uuid {
        let (status, made) = post_as(
            &self.world,
            &self.world.owner_cookie,
            &format!("/v1/projects/{}/{path}", self.project),
            path,
            body,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        made["id"].as_str().unwrap().parse().unwrap()
    }

    async fn done_state(&self) -> Uuid {
        sqlx::query_scalar(
            "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category='DONE' LIMIT 1",
        )
        .bind(self.project)
        .fetch_one(&self.world.pool)
        .await
        .unwrap()
    }

    async fn revision(&self, ticket: Uuid) -> i64 {
        sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
            .bind(ticket)
            .fetch_one(&self.world.pool)
            .await
            .unwrap()
    }

    /// Hides the records of `two` under key `k` until `one` is changed.
    async fn appears_with_the_change_of(&self, one: Uuid, two: Uuid) {
        self.sql(format!("UPDATE penfii.commands SET idempotency_key = 'aside:' || idempotency_key WHERE idempotency_key LIKE 'bulk%:k:{two}'")).await;
        self.sql("CREATE FUNCTION penfii.appear() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                UPDATE penfii.commands SET idempotency_key = substr(idempotency_key, 7) WHERE idempotency_key LIKE 'aside:%';
                RETURN NEW; END $$".into()).await;
        self.sql(format!("CREATE TRIGGER appear BEFORE UPDATE ON penfii.tickets FOR EACH ROW WHEN (NEW.id = '{one}') EXECUTE FUNCTION penfii.appear()")).await;
    }

    async fn sql(&self, sql: String) {
        sqlx::query(&sql).execute(&self.world.pool).await.unwrap();
    }

    /// Writes to `ticket` fail the way a lock that cannot be had does, until [`Setup::free`].
    async fn busy(&self, ticket: Uuid) {
        self.sql("CREATE OR REPLACE FUNCTION penfii.busy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'busy' USING ERRCODE = 'lock_not_available'; END $$".into()).await;
        self.sql(format!("CREATE TRIGGER busy BEFORE UPDATE ON penfii.tickets FOR EACH ROW WHEN (NEW.id = '{ticket}') EXECUTE FUNCTION penfii.busy()")).await;
    }

    async fn free(&self) {
        self.sql("DROP TRIGGER busy ON penfii.tickets".into()).await;
    }
}

fn high() -> BulkChange {
    BulkChange::Priority(Some("HIGH".into()))
}

fn low() -> BulkChange {
    BulkChange::Priority(Some("LOW".into()))
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_passing_failure_is_tried_again_and_what_was_applied_is_applied_once(pool: PgPool) {
    let s = setup(pool).await;
    let [one, two] = s.tickets;
    let before = [s.revision(one).await, s.revision(two).await];
    s.busy(two).await;
    assert_eq!(
        s.send(&s.tickets, high(), "k").await.unwrap(),
        ["ok", "db_unavailable"]
    );
    s.free().await;
    assert_eq!(s.send(&s.tickets, high(), "k").await.unwrap(), ["ok", "ok"]);
    assert_eq!(s.revision(one).await, before[0] + 1);
    assert_eq!(s.revision(two).await, before[1] + 1);
}

/// The server stops wherever an item's result is recorded apart from its change: the trigger fails, at commit, a
/// record written by a transaction that wrote neither the command's own receipt nor (archive and trash, which have no
/// receipt) the Ticket.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_item_is_recorded_with_its_change(pool: PgPool) {
    let s = setup(pool).await;
    let ticket = s.tickets[0];
    s.sql(format!("CREATE FUNCTION penfii.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM penfii.commands WHERE idempotency_key = replace(NEW.idempotency_key, 'bulk-item:', 'bulk:') AND xmin::text::bigint = txid_current() % 4294967296)
              AND NOT EXISTS (SELECT 1 FROM penfii.tickets WHERE id = '{ticket}' AND xmin::text::bigint = txid_current() % 4294967296)
            THEN RAISE EXCEPTION 'the server stopped'; END IF; RETURN NULL; END $$")).await;
    let sprint = s
        .planned(
            "sprints",
            json!({"name": "S", "startsOn": "2026-11-02", "endsOn": "2026-11-13"}),
        )
        .await;
    let milestone = s.planned("milestones", json!({"name": "Beta"})).await;
    // One change for every command a bulk item can run.
    let changes = [
        ("priority", high()),
        ("sprint", BulkChange::Sprint(Some(sprint))),
        ("milestones", BulkChange::AddMilestones(vec![milestone])),
        ("status", BulkChange::Status(s.done_state().await)),
        (
            "archive",
            BulkChange::Archive {
                only_finished: false,
            },
        ),
        ("trash", BulkChange::Trash),
    ];
    for (key, change) in changes {
        let before = s.revision(ticket).await;
        s.sql("CREATE CONSTRAINT TRIGGER stop AFTER INSERT ON penfii.commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.command_kind = 'bulk.item') EXECUTE FUNCTION penfii.stop()".into()).await;
        assert_eq!(
            s.send(&[ticket], change.clone(), key).await.unwrap(),
            ["ok"],
            "{key}"
        );
        let after = s.revision(ticket).await;
        s.sql("DROP TRIGGER stop ON penfii.commands".into()).await;
        assert_eq!(
            s.send(&[ticket], change, key).await.unwrap(),
            ["ok"],
            "{key}"
        );
        assert_eq!(s.revision(ticket).await, after, "{key}: applied once");
        assert!(after - before <= 1, "{key}");
    }
}

/// The other way round: a record that cannot be written takes its change with it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_is_not_kept_without_its_record(pool: PgPool) {
    let s = setup(pool).await;
    let ticket = s.tickets[0];
    let before = s.revision(ticket).await;
    s.sql("CREATE FUNCTION penfii.no_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no record'; END $$".into()).await;
    s.sql("CREATE CONSTRAINT TRIGGER no_record AFTER INSERT ON penfii.commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.command_kind = 'bulk.item') EXECUTE FUNCTION penfii.no_record()".into()).await;
    assert_eq!(s.send(&[ticket], high(), "k").await.unwrap(), ["internal"]);
    assert_eq!(s.revision(ticket).await, before);
    s.sql("DROP TRIGGER no_record ON penfii.commands".into())
        .await;
    assert_eq!(s.send(&[ticket], high(), "k").await.unwrap(), ["ok"]);
    assert_eq!(s.revision(ticket).await, before + 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_refusal_that_would_be_the_same_again_is_kept(pool: PgPool) {
    let s = setup(pool).await;
    let ticket = s.tickets[0];
    let archive = BulkChange::Archive {
        only_finished: true,
    };
    assert_eq!(
        s.send(&[ticket], archive.clone(), "k").await.unwrap(),
        ["not_finished"]
    );
    let done = s.done_state().await;
    let revision = s.revision(ticket).await;
    change_status(
        &s.world.pool,
        s.world.owner_id,
        ticket,
        revision,
        done,
        "done",
    )
    .await
    .unwrap();
    // The key answers as before; a new request sees the Ticket as it is now.
    assert_eq!(
        s.send(&[ticket], archive.clone(), "k").await.unwrap(),
        ["not_finished"]
    );
    assert_eq!(s.send(&[ticket], archive, "new").await.unwrap(), ["ok"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_key_with_a_recorded_item_takes_no_other_change(pool: PgPool) {
    let s = setup(pool).await;
    let [one, two] = s.tickets;
    assert_eq!(s.send(&[one], high(), "k").await.unwrap(), ["ok"]);
    let revision = s.revision(one).await;
    let refused = s.send(&[one], low(), "k").await;
    assert!(
        matches!(
            refused,
            Err(CoreError::Conflict {
                code: "idempotency_conflict",
                ..
            })
        ),
        "{refused:?}"
    );
    assert_eq!(s.revision(one).await, revision);
    // An item that failed for a passing reason left no record: the key is new for it.
    s.busy(two).await;
    assert_eq!(
        s.send(&[two], high(), "other").await.unwrap(),
        ["db_unavailable"]
    );
    s.free().await;
    assert_eq!(s.send(&[two], low(), "other").await.unwrap(), ["ok"]);
}

/// Returns once `count` statements of this database wait for a lock.
async fn blocked(s: &Setup, count: i64) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&s.world.pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        tokio::task::yield_now().await;
    }
}

/// Holds the row of `ticket`, so that a command changing it waits until the transaction is dropped.
async fn hold(s: &Setup, ticket: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = s.world.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.tickets WHERE id=$1 FOR UPDATE")
        .bind(ticket)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn another_change_under_a_used_key_is_refused_before_anything_changes(pool: PgPool) {
    let s = setup(pool).await;
    let [one, two] = s.tickets;
    s.busy(one).await;
    assert_eq!(
        s.send(&s.tickets, high(), "k").await.unwrap(),
        ["db_unavailable", "ok"]
    );
    s.free().await;
    let before = [s.revision(one).await, s.revision(two).await];
    // `one` has no record and comes first; `two` has one.
    let refused = s.send(&s.tickets, low(), "k").await;
    assert!(
        matches!(
            refused,
            Err(CoreError::Conflict {
                code: "idempotency_conflict",
                ..
            })
        ),
        "{refused:?}"
    );
    assert_eq!([s.revision(one).await, s.revision(two).await], before);
    assert_eq!(s.send(&s.tickets, high(), "k").await.unwrap(), ["ok", "ok"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_key_taken_while_the_request_runs_refuses_that_item_only(pool: PgPool) {
    let s = setup(pool).await;
    let [one, two] = s.tickets;
    // What another request with this key, and another change, writes for `two`: made by sending it, then kept out of
    // sight until the change of `one`, so it appears after both records have been looked up.
    assert_eq!(s.send(&[two], low(), "k").await.unwrap(), ["ok"]);
    s.appears_with_the_change_of(one, two).await;
    let revision = s.revision(two).await;
    let (result, notices) = bulk_change(
        &s.world.pool,
        s.world.owner_id,
        s.world.workspace_id,
        vec![one, two],
        high(),
        "k",
    )
    .await
    .unwrap();
    let codes: Vec<_> = result
        .items
        .iter()
        .map(|item| item.code.as_deref())
        .collect();
    assert_eq!(codes, [None, Some("idempotency_conflict")]);
    assert_eq!(notices.len(), 1);
    assert_eq!(s.revision(two).await, revision);
}

/// Two copies of one request: one is refused at `two` and records that, the reason goes away, and the other one, which had
/// looked for records before, makes the change. The record then says what was done.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_that_was_made_is_never_answered_as_a_refusal_of_its_copy(pool: PgPool) {
    let s = setup(pool).await;
    let [one, two] = s.tickets;
    let done = s.done_state().await;
    let finish = async |ticket: Uuid| {
        let revision = s.revision(ticket).await;
        let key = format!("done:{ticket}");
        change_status(
            &s.world.pool,
            s.world.owner_id,
            ticket,
            revision,
            done,
            &key,
        )
        .await
        .unwrap();
    };
    let archive = BulkChange::Archive {
        only_finished: true,
    };
    finish(one).await;
    // The refusal of the copy, kept out of sight until `one` is archived: after both records have been looked up.
    assert_eq!(
        s.send(&[two], archive.clone(), "k").await.unwrap(),
        ["not_finished"]
    );
    finish(two).await;
    s.appears_with_the_change_of(one, two).await;
    let both = [one, two];
    assert_eq!(
        s.send(&both, archive.clone(), "k").await.unwrap(),
        ["ok", "ok"]
    );
    assert_eq!(s.send(&both, archive, "k").await.unwrap(), ["ok", "ok"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_second_of_two_equal_trash_requests_answers_as_the_first(pool: PgPool) {
    let s = setup(pool).await;
    let ticket = s.tickets[0];
    let held = hold(&s, ticket).await;
    // Both have found no record when they wait.
    let release = async {
        blocked(&s, 2).await;
        held.commit().await.unwrap();
    };
    let one = [ticket];
    let (first, second, ()) = tokio::join!(
        s.send(&one, BulkChange::Trash, "k"),
        s.send(&one, BulkChange::Trash, "k"),
        release
    );
    assert_eq!(first.unwrap(), ["ok"]);
    assert_eq!(second.unwrap(), ["ok"]);
}
