//! Concurrent writers of one Project (PFI-070 #7): the Project change feed is serialized on the Project row, and
//! that lock must not deadlock with the foreign-key locks that the same writers take on that row, nor with the
//! Ticket row locks (PFI-210: every writer takes the Project lock first).

use super::tickets::state_id;
use super::{World, call, get_as, make_ticket, new_project, post_as};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use tokio::task::{AbortHandle, JoinHandle};
use uuid::Uuid;

/// Waits (by polling a condition, not by a time limit) until the comment task has finished or its connection is
/// waiting for a lock in this test's database.
async fn finished_or_waiting(pool: &PgPool, task: &tokio::task::JoinHandle<impl Send>) -> bool {
    loop {
        if task.is_finished() {
            return false;
        }
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            return true;
        }
        tokio::task::yield_now().await;
    }
}

/// Two comments on two tickets of one Project at once. Each writer first inserts rows that refer to the Project
/// (an Activity entry), which takes a key-share lock on the Project row, and then locks that row to number its
/// change. With `FOR UPDATE` that second lock waits for the other writer's key-share lock while the other writer waits
/// for ours, and PostgreSQL aborts one of them (`deadlock_detected`: a 503 for a person, a step deferred to a retry in
/// an automation run). The change lock must therefore never wait for a key-share lock. The order is fixed: another
/// writer holds its key-share lock while the comment runs to its change lock.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_feed_lock_never_waits_for_another_writers_key_share_lock(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Busy").await;
    let (status, ticket) = make_ticket(world, &project, "lock-1", json!({"title": "One"})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
    let project: Uuid = project.parse().unwrap();

    // The other writer has inserted its rows (a key-share lock on the Project) and has not numbered its change yet.
    let mut other = world.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM penfii.projects WHERE id=$1 FOR KEY SHARE")
        .bind(project)
        .execute(&mut *other)
        .await
        .unwrap();
    let comment = tokio::spawn({
        let pool = world.pool.clone();
        let owner = world.owner_id;
        async move {
            penfii_core::work::create_comment(
                &pool,
                owner,
                ticket,
                "Looked at it".into(),
                &[],
                None,
            )
            .await
            .map(|_| ())
        }
    });
    let blocked = finished_or_waiting(&world.pool, &comment).await;
    // Let the other writer go either way, so that a failing run does not hang.
    other.commit().await.unwrap();
    let made = comment.await.unwrap();
    assert!(
        !blocked,
        "the comment waited for another writer's key-share lock on the Project row"
    );
    made.unwrap();
    let comments: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(ticket)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(comments, 1);
}

/// The write that runs against a Sprint completion, on a Ticket that the completion carries over.
#[derive(Clone, Copy, PartialEq)]
enum Write {
    /// `change-status` to DONE.
    Status,
    /// `PATCH` of the title.
    Title,
    /// `move` to DONE and to the first place.
    Move,
}

/// Waits (by polling a condition, not by a time limit) until `count` connections of this test's database wait for a
/// lock, or until a request has finished (which the assertions then report).
pub(super) async fn waiting_for_locks(pool: &PgPool, count: i64, tasks: &[&AbortHandle]) {
    loop {
        if tasks.iter().any(|task| task.is_finished()) {
            return;
        }
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        tokio::task::yield_now().await;
    }
}

/// PFI-210: a Ticket write and the completion of the Ticket's Sprint, both held back at the Project lock and then
/// let go in a chosen order. Both succeed (no deadlock), and the report, the Ticket and the events agree on whether
/// the write happened before the completion.
async fn write_against_completion(pool: PgPool, write: Write, completion_first: bool) {
    let world = &World::new(pool).await;
    let (project, workflow) = new_project(world, world.workspace_id, "Order").await;
    let done = state_id(&workflow, "DONE");
    let owner = &world.owner_cookie;
    let mut tickets = Vec::new();
    for key in ["t", "u"] {
        let (status, ticket) = make_ticket(world, &project, key, json!({"title": key})).await;
        assert_eq!(status, StatusCode::CREATED, "{ticket}");
        tickets.push(ticket["id"].as_str().unwrap().to_owned());
    }
    let mut sprints = Vec::new();
    for name in ["One", "Two"] {
        let (status, sprint) = post_as(
            world,
            owner,
            &format!("/v1/projects/{project}/sprints"),
            name,
            json!({"name": name, "startsOn": "2026-11-02", "endsOn": "2026-11-13"}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{sprint}");
        sprints.push(sprint["id"].as_str().unwrap().to_owned());
    }
    for ticket in &tickets {
        let (status, body) = post_as(
            world,
            owner,
            &format!("/v1/tickets/{ticket}/commands/assign-sprint"),
            &format!("assign-{ticket}"),
            json!({"sprintId": sprints[0]}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, started) = post_as(
        world,
        owner,
        &format!("/v1/sprints/{}/commands/start", sprints[0]),
        "start",
        json!({"expectedVersion": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let (edited, finished) = (tickets[0].clone(), tickets[1].clone());
    let (status, body) = post_as(
        world,
        owner,
        &format!("/v1/tickets/{finished}/commands/change-status"),
        "finish-u",
        json!({"expectedRevision": 1, "statusId": done}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let spawn = |method: &'static str, path: String, body: Value| {
        let app = world.app.clone();
        let cookie = owner.clone();
        tokio::spawn(async move {
            let key = path.clone();
            let (status, body, _) =
                call(&app, method, &path, Some(&cookie), Some(&key), Some(body)).await;
            (status, body)
        })
    };
    let complete = || {
        spawn(
            "POST",
            format!("/v1/sprints/{}/commands/complete", sprints[0]),
            json!({"expectedVersion": 2, "carryToSprintId": sprints[1]}),
        )
    };
    let edit = || match write {
        Write::Status => spawn(
            "POST",
            format!("/v1/tickets/{edited}/commands/change-status"),
            json!({"expectedRevision": 1, "statusId": done}),
        ),
        Write::Title => spawn(
            "PATCH",
            format!("/v1/tickets/{edited}"),
            json!({"expectedRevision": 1, "title": "Edited"}),
        ),
        Write::Move => spawn(
            "POST",
            format!("/v1/tickets/{edited}/commands/move"),
            json!({"expectedRevision": 1, "statusId": done, "position": "first"}),
        ),
    };

    // The test holds the Project lock, so both requests stop at it, queued in the order they were started.
    let mut hold = world.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM penfii.projects WHERE id=$1 FOR NO KEY UPDATE")
        .bind(Uuid::parse_str(&project).unwrap())
        .execute(&mut *hold)
        .await
        .unwrap();
    let first = if completion_first { complete() } else { edit() };
    waiting_for_locks(&world.pool, 1, &[&first.abort_handle()]).await;
    let second = if completion_first { edit() } else { complete() };
    waiting_for_locks(
        &world.pool,
        2,
        &[&first.abort_handle(), &second.abort_handle()],
    )
    .await;
    hold.commit().await.unwrap();
    for task in [first, second] {
        let (status, body) = task.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    let (status, results) =
        get_as(world, owner, &format!("/v1/sprints/{}/results", sprints[0])).await;
    assert_eq!(status, StatusCode::OK, "{results}");
    let rows = results["results"].as_array().unwrap();
    let completed: Vec<&Value> = rows.iter().filter(|r| r["outcome"] == "DONE").collect();
    let carried: Vec<&Value> = rows.iter().filter(|r| !r["carriedTo"].is_null()).collect();
    assert_eq!(completed.len() + carried.len(), tickets.len(), "{results}");
    let edited_row = rows.iter().find(|r| r["ticket"]["id"] == edited).unwrap();
    let edited_done = edited_row["outcome"] == "DONE";
    assert_ne!(edited_done, !edited_row["carriedTo"].is_null(), "{results}");
    // The write was let go first only when it was started first; a title edit never completes a Ticket.
    assert_eq!(
        edited_done,
        !completion_first && write != Write::Title,
        "{results}"
    );

    let (status, velocity) =
        get_as(world, owner, &format!("/v1/projects/{project}/velocity")).await;
    assert_eq!(status, StatusCode::OK, "{velocity}");
    assert_eq!(
        velocity["sprints"][0]["completed"]["tasks"],
        completed.len(),
        "{velocity}"
    );

    // The events are in the order the two transactions ran in, which is what the report says.
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT event_kind FROM penfii.domain_events
         WHERE target_id=$1 AND event_kind IN ('ticket.updated','ticket.status_changed','ticket.sprint_changed')
         ORDER BY seq",
    )
    .bind(Uuid::parse_str(&edited).unwrap())
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let written = if write == Write::Title {
        "ticket.updated"
    } else {
        "ticket.status_changed"
    };
    let expected = if completion_first {
        ["ticket.sprint_changed", "ticket.sprint_changed", written]
    } else {
        ["ticket.sprint_changed", written, "ticket.sprint_changed"]
    };
    assert_eq!(kinds, expected);
}

macro_rules! lock_order {
    ($($name:ident: $write:expr, $completion_first:expr;)*) => {$(
        #[sqlx::test(migrator = "crate::common::GUARD")]
        async fn $name(pool: PgPool) {
            write_against_completion(pool, $write, $completion_first).await;
        }
    )*};
}

lock_order! {
    a_status_change_before_a_sprint_completion: Write::Status, false;
    a_status_change_after_a_sprint_completion: Write::Status, true;
    a_title_edit_before_a_sprint_completion: Write::Title, false;
    a_title_edit_after_a_sprint_completion: Write::Title, true;
    a_move_before_a_sprint_completion: Write::Move, false;
    a_move_after_a_sprint_completion: Write::Move, true;
}

/// A POST by the owner in its own task; the path is the Idempotency-Key.
fn spawn_post(world: &World, path: String, body: Value) -> JoinHandle<(StatusCode, Value)> {
    let app = world.app.clone();
    let cookie = world.owner_cookie.clone();
    tokio::spawn(async move {
        let key = path.clone();
        let (status, body, _) =
            call(&app, "POST", &path, Some(&cookie), Some(&key), Some(body)).await;
        (status, body)
    })
}

async fn ok(world: &World, path: String, key: &str, body: Value) -> Value {
    let (status, body) = post_as(world, &world.owner_cookie, &path, key, body).await;
    assert!(status.is_success(), "{path}: {body}");
    body
}

async fn new_ticket(world: &World, project: &str, key: &str, body: Value) -> String {
    let (status, ticket) = make_ticket(world, project, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    ticket["id"].as_str().unwrap().to_owned()
}

async fn new_sprint(world: &World, project: &str, name: &str) -> String {
    let body = json!({"name": name, "startsOn": "2026-11-02", "endsOn": "2026-11-13"});
    let sprint = ok(world, format!("/v1/projects/{project}/sprints"), name, body).await;
    sprint["id"].as_str().unwrap().to_owned()
}

async fn hold_row(pool: &PgPool, query: &'static str, id: &str) -> Transaction<'static, Postgres> {
    let mut hold = pool.begin().await.unwrap();
    sqlx::query(query)
        .bind(Uuid::parse_str(id).unwrap())
        .execute(&mut *hold)
        .await
        .unwrap();
    hold
}

/// PFI-210: the scheduled archive locks a finished Task and then its Subtasks, while a reopen of a Subtask locks the
/// Subtask and then reads the Task under a share lock. Both take the Project lock first, so the two cannot deadlock.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_scheduled_archive_and_a_subtask_reopen_do_not_deadlock(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, workflow) = new_project(world, world.workspace_id, "Archive").await;
    let (todo, done) = (
        state_id(&workflow, "NOT_STARTED"),
        state_id(&workflow, "DONE"),
    );
    let task = new_ticket(world, &project, "task", json!({"title": "Task"})).await;
    let sub = new_ticket(
        world,
        &project,
        "sub",
        json!({"title": "Sub", "hierarchyKind": "SUBTASK", "parentId": task}),
    )
    .await;
    for (ticket, key) in [(&sub, "sub-done"), (&task, "task-done")] {
        ok(
            world,
            format!("/v1/tickets/{ticket}/commands/change-status"),
            key,
            json!({"expectedRevision": 1, "statusId": done}),
        )
        .await;
    }
    let sprint = new_sprint(world, &project, "One").await;
    ok(
        world,
        format!("/v1/tickets/{task}/commands/assign-sprint"),
        "assign",
        json!({"sprintId": sprint}),
    )
    .await;
    ok(
        world,
        format!("/v1/sprints/{sprint}/commands/start"),
        "start",
        json!({"expectedVersion": 1}),
    )
    .await;
    ok(
        world,
        format!("/v1/sprints/{sprint}/commands/complete"),
        "complete",
        json!({"expectedVersion": 2, "archive": "AT", "archiveAt": "2099-01-01T00:00:00Z"}),
    )
    .await;
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now()")
        .execute(&world.pool)
        .await
        .unwrap();

    // The test holds the Subtask: the reopen stops at it first, then the archive (at the Subtask, or before it).
    let hold = hold_row(
        &world.pool,
        "SELECT id FROM penfii.tickets WHERE id=$1 FOR UPDATE",
        &sub,
    )
    .await;
    let reopen = spawn_post(
        world,
        format!("/v1/tickets/{sub}/commands/change-status"),
        json!({"expectedRevision": 2, "statusId": todo}),
    );
    waiting_for_locks(&world.pool, 1, &[&reopen.abort_handle()]).await;
    let pool = world.pool.clone();
    let archive = tokio::spawn(async move { penfii_core::planning::run_due(&pool, 10).await });
    waiting_for_locks(
        &world.pool,
        2,
        &[&reopen.abort_handle(), &archive.abort_handle()],
    )
    .await;
    hold.commit().await.unwrap();
    let (status, body) = reopen.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(archive.await.unwrap().unwrap(), 1, "the schedule ran");
    // The archive judged the Task after the reopen: a Task with an open Subtask stays.
    let archived: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE archived_at IS NOT NULL")
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(archived, 0);
}

/// Two requests held at the Project lock and let go in the order they were started.
async fn queued_at_the_project(
    world: &World,
    project: &str,
    first: (String, Value),
    second: (String, Value),
) -> [(StatusCode, Value); 2] {
    let hold = hold_row(
        &world.pool,
        "SELECT id FROM penfii.projects WHERE id=$1 FOR NO KEY UPDATE",
        project,
    )
    .await;
    let first = spawn_post(world, first.0, first.1);
    waiting_for_locks(&world.pool, 1, &[&first.abort_handle()]).await;
    let second = spawn_post(world, second.0, second.1);
    waiting_for_locks(
        &world.pool,
        2,
        &[&first.abort_handle(), &second.abort_handle()],
    )
    .await;
    hold.commit().await.unwrap();
    [first.await.unwrap(), second.await.unwrap()]
}

/// PFI-210: a Sprint command locks its Sprint's row and an assignment into that Sprint needs a key-share lock on it
/// (its foreign key). Both take the Project lock first. An assignment that comes after the completion is refused as
/// any assignment into a finished Sprint is.
async fn assign_against_completion(pool: PgPool, completion_first: bool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Assign").await;
    let ticket = new_ticket(world, &project, "t", json!({"title": "T"})).await;
    let sprint = new_sprint(world, &project, "One").await;
    ok(
        world,
        format!("/v1/sprints/{sprint}/commands/start"),
        "start",
        json!({"expectedVersion": 1}),
    )
    .await;
    let complete = (
        format!("/v1/sprints/{sprint}/commands/complete"),
        json!({"expectedVersion": 2}),
    );
    let assign = (
        format!("/v1/tickets/{ticket}/commands/assign-sprint"),
        json!({"sprintId": sprint}),
    );
    let [completed, assigned] = if completion_first {
        queued_at_the_project(world, &project, complete, assign).await
    } else {
        let [a, c] = queued_at_the_project(world, &project, assign, complete).await;
        [c, a]
    };
    assert_eq!(completed.0, StatusCode::OK, "{}", completed.1);
    let expected = if completion_first {
        StatusCode::BAD_REQUEST
    } else {
        StatusCode::OK
    };
    assert_eq!(assigned.0, expected, "{}", assigned.1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_assignment_before_the_sprint_is_completed(pool: PgPool) {
    assign_against_completion(pool, false).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_assignment_after_the_sprint_is_completed(pool: PgPool) {
    assign_against_completion(pool, true).await;
}

/// PFI-210: the same between two Sprint commands, when one is the other's carry-over target.
async fn cancel_of_the_target_against_completion(pool: PgPool, completion_first: bool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Carry").await;
    let ticket = new_ticket(world, &project, "t", json!({"title": "T"})).await;
    let one = new_sprint(world, &project, "One").await;
    let two = new_sprint(world, &project, "Two").await;
    ok(
        world,
        format!("/v1/tickets/{ticket}/commands/assign-sprint"),
        "assign",
        json!({"sprintId": one}),
    )
    .await;
    ok(
        world,
        format!("/v1/sprints/{one}/commands/start"),
        "start",
        json!({"expectedVersion": 1}),
    )
    .await;
    let complete = (
        format!("/v1/sprints/{one}/commands/complete"),
        json!({"expectedVersion": 2, "carryToSprintId": two}),
    );
    let cancel = (
        format!("/v1/sprints/{two}/commands/cancel"),
        json!({"expectedVersion": 1}),
    );
    let [completed, canceled] = if completion_first {
        queued_at_the_project(world, &project, complete, cancel).await
    } else {
        let [x, c] = queued_at_the_project(world, &project, cancel, complete).await;
        [c, x]
    };
    assert_eq!(canceled.0, StatusCode::OK, "{}", canceled.1);
    // A canceled Sprint takes no carried work.
    let expected = if completion_first {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    };
    assert_eq!(completed.0, expected, "{}", completed.1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_cancel_of_the_carry_over_target_before_the_completion(pool: PgPool) {
    cancel_of_the_target_against_completion(pool, false).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_cancel_of_the_carry_over_target_after_the_completion(pool: PgPool) {
    cancel_of_the_target_against_completion(pool, true).await;
}
