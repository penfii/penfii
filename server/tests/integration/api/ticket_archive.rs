//! Ticket archive: the lifecycle, read-only behaviour, the Trash combination, Sprint-completion
//! archive (now or scheduled), and bulk archive/trash with partial failure.

use super::tickets::state_id;
use super::{
    World, call, get_as, grant, make_ticket, new_project, post_as, user_id_of, viewer_cookie,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn ticket(world: &World, project: &str, key: &str, body: Value) -> String {
    let (status, value) = make_ticket(world, project, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value["id"].as_str().unwrap().to_owned()
}

async fn set_state(world: &World, id: &str, state: &str, revision: i64, key: &str) {
    let (status, value) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}/commands/change-status"),
        key,
        json!({"expectedRevision":revision,"statusId":state}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
}

async fn command(
    world: &World,
    cookie: &str,
    id: &str,
    name: &str,
    key: &str,
) -> (StatusCode, Value) {
    post_as(
        world,
        cookie,
        &format!("/v1/tickets/{id}/commands/{name}"),
        key,
        json!({}),
    )
    .await
}

async fn archived_at(world: &World, id: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    sqlx::query_scalar("SELECT archived_at FROM penfii.tickets WHERE id=$1")
        .bind(Uuid::parse_str(id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn archive_is_admin_only_read_only_and_independent_of_the_trash(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "Archive").await;
    let done = state_id(&workflow, "DONE");
    let editor = viewer_cookie(world, workspace_id, "arch-editor@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "arch-editor@penfii.test").await,
        "EDITOR",
    )
    .await;
    let parent = ticket(
        world,
        &project_id,
        "ar-p",
        json!({"title":"Parent","hierarchyKind":"TASK"}),
    )
    .await;
    let child = ticket(
        world,
        &project_id,
        "ar-c",
        json!({"title":"Child","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;

    // An open child keeps its parent from being archived.
    let (status, body) = command(world, &world.owner_cookie, &parent, "archive", "ar-1").await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::CONFLICT, Some("open_children")),
        "{body}"
    );
    // The refusal says how many unfinished children there are (PFI-192), for the disabled menu entry and the confirmation.
    assert_eq!(body["openChildren"], 1, "{body}");
    // Only the Project admin archives; an editor is refused and the anonymous caller is not signed in.
    assert_eq!(
        command(world, &editor, &child, "archive", "ar-2").await.0,
        StatusCode::FORBIDDEN
    );
    let (status, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{child}/commands/archive"),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        command(world, &world.owner_cookie, &child, "archive", "ar-3")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    // Archiving again changes nothing.
    assert_eq!(
        command(world, &world.owner_cookie, &child, "archive", "ar-4")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let audits: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code='ticket.archived' AND target_id=$1")
        .bind(Uuid::parse_str(&child).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(audits, 1);

    // Out of the board, the parent's open count drops; but the Ticket still opens, read-only.
    let (_, board) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/board"),
    )
    .await;
    assert!(!board.to_string().contains("\"Child\""), "{board}");
    let (status, shown) = get_as(world, &editor, &format!("/v1/tickets/{child}")).await;
    assert_eq!(status, StatusCode::OK, "{shown}");
    assert!(shown["archivedAt"].is_string(), "{shown}");
    let (status, _) = get_as(world, &editor, &format!("/v1/tickets/{child}/comments")).await;
    assert_eq!(status, StatusCode::OK);
    // Its attachments, activity and dependencies stay readable.
    let child_id = Uuid::parse_str(&child).unwrap();
    let file_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'spec.pdf',9,'application/pdf','AVAILABLE',$4)")
        .bind(file_id).bind(workspace_id).bind(format!("ar/{file_id}")).bind(world.owner_id)
        .execute(&world.pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,file_id,attached_by) VALUES($1,$2,$3,$4)")
        .bind(Uuid::new_v4()).bind(child_id).bind(file_id).bind(world.owner_id)
        .execute(&world.pool).await.unwrap();
    for path in [
        "attachments",
        "activity",
        "dependencies",
        "children",
        "revisions",
    ] {
        let (status, body) = get_as(world, &editor, &format!("/v1/tickets/{child}/{path}")).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }
    let (_, files) = get_as(world, &editor, &format!("/v1/tickets/{child}/attachments")).await;
    assert!(files.to_string().contains("spec.pdf"), "{files}");
    // Every write is refused, for the admin too.
    let (status, _) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{child}/comments"),
        "ar-cm",
        json!({"bodyMd": crate::common::md_doc(&json!({"type":"doc","content":[]}), false)}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{child}/commands/change-status"),
        "ar-st",
        json!({"expectedRevision":1,"statusId":done}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{child}"),
        Some(&world.owner_cookie),
        Some("ar-pt"),
        Some(json!({"expectedRevision":1,"title":"changed"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // The archive list is readable by a member and shows it.
    let (status, list) = get_as(
        world,
        &editor,
        &format!("/v1/projects/{project_id}/archive"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["items"][0]["title"], "Child");
    // The parent can now be archived (its only child is archived).
    assert_eq!(
        command(world, &world.owner_cookie, &parent, "archive", "ar-5")
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    // Trash and archive are independent: an archived Ticket can be trashed, and restoring it keeps the archive.
    assert_eq!(
        command(world, &world.owner_cookie, &child, "trash", "ar-6")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let (status, body) = command(world, &world.owner_cookie, &child, "unarchive", "ar-7").await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::CONFLICT, Some("ticket_trashed")),
        "{body}"
    );
    assert_eq!(
        command(
            world,
            &world.owner_cookie,
            &child,
            "restore-from-trash",
            "ar-8"
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert!(archived_at(world, &child).await.is_some());
    // Unarchive is admin only and brings it back to the board.
    assert_eq!(
        command(world, &editor, &child, "unarchive", "ar-9").await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        command(world, &world.owner_cookie, &child, "unarchive", "ar-10")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert!(archived_at(world, &child).await.is_none());
    let (status, body) = command(world, &world.owner_cookie, &child, "unarchive", "ar-11").await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::CONFLICT, Some("not_archived"))
    );
    let (_, board) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/board"),
    )
    .await;
    assert!(board.to_string().contains("\"Child\""), "{board}");
    // A trashed Ticket cannot be archived.
    assert_eq!(
        command(world, &world.owner_cookie, &child, "trash", "ar-12")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let (status, body) = command(world, &world.owner_cookie, &child, "archive", "ar-13").await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::CONFLICT, Some("ticket_trashed"))
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn completing_a_sprint_archives_finished_work_now_or_on_schedule(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "SprintArchive").await;
    let (done, canceled, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "CANCELED"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let owner = world.owner_cookie.clone();
    let mk_sprint =
        |name: &'static str, start: &'static str, end: &'static str, key: &'static str| {
            let (owner, project_id) = (owner.clone(), project_id.clone());
            async move {
                let (s, v, _) = call(
                    &world.app,
                    "POST",
                    &format!("/v1/projects/{project_id}/sprints"),
                    Some(&owner),
                    Some(key),
                    Some(json!({"name":name,"startsOn":start,"endsOn":end})),
                )
                .await;
                assert_eq!(s, StatusCode::CREATED, "{v}");
                v["id"].as_str().unwrap().to_owned()
            }
        };
    let s1 = mk_sprint("S1", "2026-11-02", "2026-11-13", "sa-s1").await;
    let s2 = mk_sprint("S2", "2026-11-16", "2026-11-27", "sa-s2").await;
    let s3 = mk_sprint("S3", "2026-11-30", "2026-12-11", "sa-s3").await;
    let s4 = mk_sprint("S4", "2026-12-14", "2026-12-25", "sa-s4").await;
    let mut tasks = Vec::new();
    for n in 0..4 {
        tasks.push(
            ticket(
                world,
                &project_id,
                &format!("sa-t{n}"),
                json!({"title":format!("T{n}"),"hierarchyKind":"TASK"}),
            )
            .await,
        );
    }
    let sub = ticket(
        world,
        &project_id,
        "sa-sub",
        json!({"title":"Sub","hierarchyKind":"SUBTASK","parentId":tasks[0]}),
    )
    .await;
    set_state(world, &sub, &done, 1, "sa-sub-done").await;
    for (n, sprint) in [(0, &s1), (1, &s1), (2, &s1), (3, &s3)] {
        let (s, v) = post_as(
            world,
            &owner,
            &format!("/v1/tickets/{}/commands/assign-sprint", tasks[n]),
            &format!("sa-as{n}"),
            json!({"sprintId":sprint}),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
    }
    let start = |id: String, key: &'static str, v: i64| {
        let owner = owner.clone();
        async move {
            let (s, b) = post_as(
                world,
                &owner,
                &format!("/v1/sprints/{id}/commands/start"),
                key,
                json!({"expectedVersion":v}),
            )
            .await;
            assert_eq!(s, StatusCode::OK, "{b}");
        }
    };
    start(s1.clone(), "sa-start1", 1).await;
    start(s3.clone(), "sa-start3", 1).await;
    set_state(world, &tasks[0], &done, 1, "sa-d0").await;
    set_state(world, &tasks[1], &doing, 1, "sa-d1").await;
    set_state(world, &tasks[2], &canceled, 1, "sa-d2").await;

    // A past time is refused before anything changes.
    let (s, past) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{s1}/commands/complete"),
        "sa-past",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":"2020-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(
        (s, past["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("validation")),
        "{past}"
    );
    // Complete with an immediate archive and the existing carry-over of unfinished work.
    let (s, completed) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{s1}/commands/complete"),
        "sa-c1",
        json!({"expectedVersion":2,"carryToSprintId":s2,"archive":"IMMEDIATE"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{completed}");
    assert!(
        archived_at(world, &tasks[0]).await.is_some(),
        "done task archived"
    );
    assert!(
        archived_at(world, &sub).await.is_some(),
        "its finished subtask goes with it"
    );
    assert!(
        archived_at(world, &tasks[2]).await.is_some(),
        "canceled task archived"
    );
    assert!(
        archived_at(world, &tasks[1]).await.is_none(),
        "in-progress task stays"
    );
    let carried: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.sprint_assignments WHERE ticket_id=$1 AND sprint_id=$2 AND ended_at IS NULL")
        .bind(Uuid::parse_str(&tasks[1]).unwrap())
        .bind(Uuid::parse_str(&s2).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        carried, 1,
        "the existing carry-over still moves unfinished work"
    );
    // The Sprint's history keeps the archived work.
    let (s, results) = get_as(world, &owner, &format!("/v1/sprints/{s1}/results")).await;
    assert_eq!(s, StatusCode::OK, "{results}");
    assert!(results.to_string().contains("T0"), "{results}");

    // Scheduled: nothing changes until the time; it is re-judged then.
    set_state(world, &tasks[3], &done, 1, "sa-d3").await;
    let at = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
    let (s, completed) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{s3}/commands/complete"),
        "sa-c3",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{completed}");
    assert!(archived_at(world, &tasks[3]).await.is_none());
    let (s, schedule) = get_as(world, &owner, &format!("/v1/sprints/{s3}/archive-schedule")).await;
    assert_eq!(s, StatusCode::OK, "{schedule}");
    assert_eq!(schedule["schedule"]["state"], "SCHEDULED");
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        0
    );
    // It can be moved (not into the past) and canceled.
    let version = schedule["schedule"]["version"].as_i64().unwrap();
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/sprints/{s3}/archive-schedule"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":version,"archiveAt":"2020-01-01T00:00:00Z"})),
    )
    .await;
    assert_ne!(s, StatusCode::OK);
    let later = (chrono::Utc::now() + chrono::Duration::hours(5)).to_rfc3339();
    let (s, moved, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/sprints/{s3}/archive-schedule"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":version,"archiveAt":later})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{moved}");
    // A reopened Ticket is left alone when the time comes; after a "restart" (no run at the due time) it still runs.
    set_state(world, &tasks[3], &doing, 2, "sa-reopen").await;
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour' WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&s3).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        1
    );
    assert!(
        archived_at(world, &tasks[3]).await.is_none(),
        "reopened work is not archived"
    );
    let (_, after) = get_as(world, &owner, &format!("/v1/sprints/{s3}/archive-schedule")).await;
    assert_eq!(
        (
            after["schedule"]["state"].as_str(),
            after["schedule"]["skippedCount"].as_i64()
        ),
        (Some("DONE"), Some(1)),
        "{after}"
    );
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        0,
        "runs once"
    );

    // A canceled schedule never runs.
    let t5 = ticket(
        world,
        &project_id,
        "sa-t5",
        json!({"title":"T5","hierarchyKind":"TASK"}),
    )
    .await;
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{t5}/commands/assign-sprint"),
        "sa-as5",
        json!({"sprintId":s4}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    start(s4.clone(), "sa-start4", 1).await;
    set_state(world, &t5, &done, 1, "sa-d5").await;
    let at = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{s4}/commands/complete"),
        "sa-c4",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, sched) = get_as(world, &owner, &format!("/v1/sprints/{s4}/archive-schedule")).await;
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/sprints/{s4}/archive-schedule"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":sched["schedule"]["version"]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour' WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&s4).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        0
    );
    assert!(archived_at(world, &t5).await.is_none());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn bulk_archive_and_trash_report_every_ticket(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "BulkArchive").await;
    let done = state_id(&workflow, "DONE");
    let editor = viewer_cookie(world, workspace_id, "bulk-arch-editor@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "bulk-arch-editor@penfii.test").await,
        "EDITOR",
    )
    .await;
    let a = ticket(world, &project_id, "ba-a", json!({"title":"A"})).await;
    let b = ticket(world, &project_id, "ba-b", json!({"title":"B"})).await;
    let parent = ticket(
        world,
        &project_id,
        "ba-p",
        json!({"title":"P","hierarchyKind":"TASK"}),
    )
    .await;
    let _open = ticket(
        world,
        &project_id,
        "ba-o",
        json!({"title":"O","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    for (id, key) in [(&a, "ba-da"), (&b, "ba-db")] {
        set_state(world, id, &done, 1, key).await;
    }
    let path = format!("/v1/workspaces/{workspace_id}/tickets/bulk");
    // An editor may not archive: every ticket is reported as refused.
    let (s, v) = post_as(
        world,
        &editor,
        &path,
        "ba-1",
        json!({"ticketIds":[a,b],"change":{"type":"ARCHIVE"}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        (v["succeeded"].as_i64(), v["failed"].as_i64()),
        (Some(0), Some(2)),
        "{v}"
    );
    assert!(archived_at(world, &a).await.is_none());
    // The admin archives; the parent with an open child fails with its own reason and the rest still go through.
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "ba-2",
        json!({"ticketIds":[a,b,parent],"change":{"type":"ARCHIVE"}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        (v["succeeded"].as_i64(), v["failed"].as_i64()),
        (Some(2), Some(1)),
        "{v}"
    );
    let failed = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["ok"] == false)
        .unwrap();
    assert_eq!(failed["code"], "open_children");
    assert!(archived_at(world, &a).await.is_some() && archived_at(world, &parent).await.is_none());
    // Trash goes through the same path; an archived Ticket can be trashed.
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "ba-3",
        json!({"ticketIds":[a,b],"change":{"type":"TRASH"}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["succeeded"], 2, "{v}");
    let trashed: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE trashed_at IS NOT NULL AND archived_at IS NOT NULL")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(trashed, 2);
}

/// FEA-125: the bulk archive may ask for finished work only, and the server then decides under the Ticket's lock.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_bulk_archive_that_asks_for_finished_work_refuses_a_ticket_reopened_before_it_runs(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "OnlyFinished").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let kept = ticket(world, &project_id, "of-a", json!({"title":"Stays done"})).await;
    let reopened = ticket(world, &project_id, "of-b", json!({"title":"Reopened"})).await;
    let plain = ticket(
        world,
        &project_id,
        "of-c",
        json!({"title":"Open, archived the old way"}),
    )
    .await;
    for (id, key) in [(&kept, "of-da"), (&reopened, "of-db")] {
        set_state(world, id, &done, 1, key).await;
    }
    // Someone reopens it after the screen chose it: the revision moves on, the State is no longer finished.
    set_state(world, &reopened, &doing, 2, "of-reopen").await;
    let path = format!("/v1/workspaces/{workspace_id}/tickets/bulk");
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "of-1",
        json!({"ticketIds":[kept,reopened],"change":{"type":"ARCHIVE","onlyFinished":true}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // Only that Ticket is refused, with its own reason; the other one is counted as the success it is.
    assert_eq!(
        (v["succeeded"].as_i64(), v["failed"].as_i64()),
        (Some(1), Some(1)),
        "{v}"
    );
    let refused = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["ok"] == false)
        .unwrap();
    assert_eq!(
        (refused["ticketId"].as_str(), refused["code"].as_str()),
        (Some(reopened.as_str()), Some("not_finished"))
    );
    assert!(archived_at(world, &kept).await.is_some());
    assert!(archived_at(world, &reopened).await.is_none());
    // Sending the same request again repeats the recorded result: nothing is archived twice and nothing new is refused or taken.
    let (s, again) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "of-1",
        json!({"ticketIds":[kept,reopened],"change":{"type":"ARCHIVE","onlyFinished":true}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{again}");
    assert_eq!(again["items"], v["items"]);
    // Without the condition the bulk archive keeps accepting any State, like the single archive (other callers do not change).
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "of-2",
        json!({"ticketIds":[plain],"change":{"type":"ARCHIVE"}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["succeeded"], 1, "{v}");
    assert!(archived_at(world, &plain).await.is_some());
    let (s, v) = command(
        world,
        &world.owner_cookie,
        &reopened,
        "archive",
        "of-single",
    )
    .await;
    assert!(
        s.is_success(),
        "the single archive has no State rule: {s} {v}"
    );
    assert!(archived_at(world, &reopened).await.is_some());
    // An already archived Ticket is a success even for the checked archive: a repeat does not turn into a refusal.
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "of-3",
        json!({"ticketIds":[reopened],"change":{"type":"ARCHIVE","onlyFinished":true}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["succeeded"], 1, "{v}");
    // The condition must be a boolean.
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &path,
        "of-4",
        json!({"ticketIds":[kept],"change":{"type":"ARCHIVE","onlyFinished":"yes"}}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
}

/// FEA-125: reopening and archiving at the same moment never leaves an archived Ticket that is not finished. A reopen that
/// wins makes the checked archive refuse; an archive that wins makes the reopen fail on the (now read-only) Ticket.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reopen_racing_a_checked_bulk_archive_never_leaves_an_archived_open_ticket(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "Race").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let mut ids = Vec::new();
    for n in 0..8 {
        let id = ticket(
            world,
            &project_id,
            &format!("race-{n}"),
            json!({"title":format!("T{n}")}),
        )
        .await;
        set_state(world, &id, &done, 1, &format!("race-d{n}")).await;
        ids.push(id);
    }
    let path = format!("/v1/workspaces/{workspace_id}/tickets/bulk");
    let archive = post_as(
        world,
        &world.owner_cookie,
        &path,
        "race-bulk",
        json!({"ticketIds":ids,"change":{"type":"ARCHIVE","onlyFinished":true}}),
    );
    let reopens = futures_util::future::join_all(ids.iter().enumerate().map(|(n, id)| {
        let (url, key, doing) = (
            format!("/v1/tickets/{id}/commands/change-status"),
            format!("race-r{n}"),
            doing.clone(),
        );
        async move {
            post_as(
                world,
                &world.owner_cookie,
                &url,
                &key,
                json!({"expectedRevision":2,"statusId":doing}),
            )
            .await
        }
    }));
    let ((s, v), reopened) = futures_util::future::join(archive, reopens).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let open_but_archived: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id
         WHERE t.archived_at IS NOT NULL AND s.category NOT IN ('DONE','CANCELED')",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        open_but_archived,
        0,
        "bulk {v}, reopens {:?}",
        reopened.iter().map(|(s, _)| s.as_u16()).collect::<Vec<_>>()
    );
    // The counts agree with what happened: every archived Ticket was reported as a success, every refused one is still live.
    let archived: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE archived_at IS NOT NULL")
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(v["succeeded"].as_i64(), Some(archived), "{v}");
}

/// FEA-125: an unfinished child added to a parent at the moment the parent is archived is never left under an archived parent: the
/// two steps take the parent's row lock one after the other, so the archive either sees the new child (and refuses with
/// `open_children`) or the add finds the parent archived (and is refused). Only the added child is raced here. Reopening an
/// already finished child of an archived parent is allowed with or without a race (the child is a Ticket of its own and stays
/// live), so that is not an outcome this archive guards.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_child_added_while_the_parent_is_archived_is_never_left_open_under_an_archived_parent(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "ChildRace").await;
    let done = state_id(&workflow, "DONE");
    let path = format!("/v1/workspaces/{workspace_id}/tickets/bulk");
    let mut parents = Vec::new();
    for n in 0..6 {
        let parent = ticket(
            world,
            &project_id,
            &format!("cr-p{n}"),
            json!({"title":format!("P{n}"),"hierarchyKind":"TASK"}),
        )
        .await;
        let child = ticket(
            world,
            &project_id,
            &format!("cr-c{n}"),
            json!({"title":format!("C{n}"),"hierarchyKind":"SUBTASK","parentId":parent}),
        )
        .await;
        set_state(world, &child, &done, 1, &format!("cr-dc{n}")).await;
        set_state(world, &parent, &done, 1, &format!("cr-dp{n}")).await;
        parents.push((parent, child));
    }
    let ids: Vec<String> = parents.iter().map(|(p, _)| p.clone()).collect();
    let archive = post_as(
        world,
        &world.owner_cookie,
        &path,
        "cr-bulk",
        json!({"ticketIds":ids,"change":{"type":"ARCHIVE","onlyFinished":true}}),
    );
    let racers =
        futures_util::future::join_all(parents.iter().enumerate().map(|(n, (parent, _))| {
            let (add_url, add_key, parent) = (
                format!("/v1/projects/{project_id}/tickets"),
                format!("cr-add{n}"),
                parent.clone(),
            );
            async move {
                post_as(
                    world,
                    &world.owner_cookie,
                    &add_url,
                    &add_key,
                    json!({"title":"late child","hierarchyKind":"SUBTASK","parentId":parent}),
                )
                .await
            }
        }));
    let ((s, v), _) = futures_util::future::join(archive, racers).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let open_under_archived: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets c
         JOIN penfii.tickets p ON p.id = c.parent_id
         JOIN penfii.workflow_statuses s ON s.id = c.status_id
         WHERE p.archived_at IS NOT NULL AND c.archived_at IS NULL AND c.trashed_at IS NULL
           AND s.category NOT IN ('DONE','CANCELED')",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(open_under_archived, 0, "{v}");
}

/// FEA-126: the parent's Done and the parent's archive are different things, and so is what may happen to a child below each.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_child_of_a_done_parent_can_be_reopened_and_the_parent_stays_done(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "DoneParent").await;
    let (done, doing, todo) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "NOT_STARTED"),
    );
    let parent = ticket(
        world,
        &project_id,
        "dp-p",
        json!({"title":"P","hierarchyKind":"TASK"}),
    )
    .await;
    let a = ticket(
        world,
        &project_id,
        "dp-a",
        json!({"title":"A","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let b = ticket(
        world,
        &project_id,
        "dp-b",
        json!({"title":"B","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    set_state(world, &a, &done, 1, "dp-da").await;
    set_state(world, &b, &done, 1, "dp-db").await;
    set_state(world, &parent, &done, 1, "dp-dp").await;
    // Reopening one child is allowed: the parent is not touched (still Done, same revision), and the count says one is open.
    set_state(world, &a, &doing, 2, "dp-ra").await;
    let (_, p) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{parent}")).await;
    assert_eq!(p["statusId"], done.as_str(), "{p}");
    assert_eq!(
        p["revisionNo"], 2,
        "the parent was not changed by the reopen: {p}"
    );
    assert_eq!(
        (
            p["childSummary"]["total"].as_i64(),
            p["childSummary"]["done"].as_i64(),
            p["childSummary"]["canceled"].as_i64()
        ),
        (Some(2), Some(1), Some(0)),
        "{p}"
    );
    // Another State change of the open child is allowed too, and so is reopening the second one; the count follows.
    set_state(world, &a, &todo, 3, "dp-ta").await;
    set_state(world, &b, &todo, 2, "dp-rb").await;
    let (_, p) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{parent}")).await;
    assert_eq!(p["childSummary"]["done"], 0, "{p}");
    // The parent cannot be completed again while a child is open (an open Task leaves and returns: the server decides).
    set_state(world, &parent, &doing, 2, "dp-pre").await;
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{parent}/commands/change-status"),
        "dp-redo",
        json!({"expectedRevision":3,"statusId":done}),
    )
    .await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("unfinished_subtasks")),
        "{v}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_child_of_an_archived_parent_cannot_be_reopened_until_the_parent_is_unarchived(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "ArchivedParent").await;
    let (done, doing, canceled) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
        state_id(&workflow, "CANCELED"),
    );
    let editor_email = "arch-parent-editor@penfii.test";
    let editor = viewer_cookie(world, workspace_id, editor_email).await;
    grant(
        world,
        &project_id,
        user_id_of(world, editor_email).await,
        "EDITOR",
    )
    .await;
    let parent = ticket(
        world,
        &project_id,
        "ap-p",
        json!({"title":"P","hierarchyKind":"TASK"}),
    )
    .await;
    let a = ticket(
        world,
        &project_id,
        "ap-a",
        json!({"title":"A","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let b = ticket(
        world,
        &project_id,
        "ap-b",
        json!({"title":"B","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    for (id, key) in [(&a, "ap-da"), (&b, "ap-db")] {
        set_state(world, id, &done, 1, key).await;
    }
    set_state(world, &parent, &done, 1, "ap-dp").await;
    let (s, _) = command(world, &world.owner_cookie, &parent, "archive", "ap-arch").await;
    assert!(s.is_success());
    let change = |who: &str, id: &str, revision: i64, to: &str, key: &str| {
        let (who, id, to, key) = (who.to_owned(), id.to_owned(), to.to_owned(), key.to_owned());
        async move {
            post_as(
                world,
                &who,
                &format!("/v1/tickets/{id}/commands/change-status"),
                &key,
                json!({"expectedRevision":revision,"statusId":to}),
            )
            .await
        }
    };
    // Every way to reopen is refused, for the admin and for an editor alike, with the reason the screen needs.
    for (n, who) in [world.owner_cookie.clone(), editor.clone()]
        .iter()
        .enumerate()
    {
        let (s, v) = change(who, &a, 2, &doing, &format!("ap-r{n}")).await;
        assert_eq!(
            (s, v["code"].as_str()),
            (StatusCode::CONFLICT, Some("parent_archived")),
            "{v}"
        );
    }
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{a}/commands/move"),
        "ap-move",
        json!({"expectedRevision":2,"statusId":doing}),
    )
    .await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("parent_archived")),
        "the drag path: {v}"
    );
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{workspace_id}/tickets/bulk"),
        "ap-bulk",
        json!({"ticketIds":[a,b],"change":{"type":"STATUS","statusId":doing}}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        (v["succeeded"].as_i64(), v["failed"].as_i64()),
        (Some(0), Some(2)),
        "{v}"
    );
    assert!(
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["code"] == "parent_archived"),
        "{v}"
    );
    // Finishing or canceling below an archived parent is not reopening: it stays possible, and so does the same State again.
    let (s, v) = change(&world.owner_cookie, &a, 2, &canceled, "ap-cancel").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = change(&world.owner_cookie, &b, 2, &done, "ap-same").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // The unarchive is the admin's: an editor cannot, and nothing about the parent's State changes with it.
    let (s, _) = command(world, &editor, &parent, "unarchive", "ap-un-e").await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = command(world, &world.owner_cookie, &parent, "unarchive", "ap-un").await;
    assert!(s.is_success());
    let (_, p) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{parent}")).await;
    assert_eq!(
        p["statusId"],
        done.as_str(),
        "unarchiving does not reopen the parent: {p}"
    );
    // Now the reopen goes through (for the editor too), and the parent is still Done.
    let (s, v) = change(&editor, &b, 2, &doing, "ap-after").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, p) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{parent}")).await;
    assert_eq!(p["statusId"], done.as_str(), "{p}");
    // A repeat of the refused request with its own key repeats the refusal; a replay of the accepted one repeats its answer.
    let (s, v) = change(&editor, &b, 2, &doing, "ap-after").await;
    assert_eq!(s, StatusCode::OK, "{v}");
}

/// FEA-126: reopening a child at the moment its parent is archived: the two take the parent's row one after the other, so either
/// the archive sees the reopened child (`open_children`) or the reopen sees the archived parent (`parent_archived`). The old
/// outcome, an open child under an archived parent, no longer happens.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reopen_racing_the_archive_of_its_parent_never_leaves_an_open_child_under_an_archived_parent(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "ReopenRace").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let path = format!("/v1/workspaces/{workspace_id}/tickets/bulk");
    let mut pairs = Vec::new();
    for n in 0..8 {
        let parent = ticket(
            world,
            &project_id,
            &format!("rr-p{n}"),
            json!({"title":format!("P{n}"),"hierarchyKind":"TASK"}),
        )
        .await;
        let child = ticket(
            world,
            &project_id,
            &format!("rr-c{n}"),
            json!({"title":format!("C{n}"),"hierarchyKind":"SUBTASK","parentId":parent}),
        )
        .await;
        set_state(world, &child, &done, 1, &format!("rr-dc{n}")).await;
        set_state(world, &parent, &done, 1, &format!("rr-dp{n}")).await;
        pairs.push((parent, child));
    }
    let ids: Vec<String> = pairs.iter().map(|(p, _)| p.clone()).collect();
    let archive = post_as(
        world,
        &world.owner_cookie,
        &path,
        "rr-bulk",
        json!({"ticketIds":ids,"change":{"type":"ARCHIVE","onlyFinished":true}}),
    );
    let reopens =
        futures_util::future::join_all(pairs.iter().enumerate().map(|(n, (_, child))| {
            let (url, key, doing) = (
                format!("/v1/tickets/{child}/commands/change-status"),
                format!("rr-ro{n}"),
                doing.clone(),
            );
            async move {
                post_as(
                    world,
                    &world.owner_cookie,
                    &url,
                    &key,
                    json!({"expectedRevision":2,"statusId":doing}),
                )
                .await
            }
        }));
    let ((s, v), results) = futures_util::future::join(archive, reopens).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let open_under_archived: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets c
         JOIN penfii.tickets p ON p.id = c.parent_id
         JOIN penfii.workflow_statuses s ON s.id = c.status_id
         WHERE p.archived_at IS NOT NULL AND c.archived_at IS NULL AND c.trashed_at IS NULL
           AND s.category NOT IN ('DONE','CANCELED')",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        open_under_archived,
        0,
        "bulk {v}; reopens {:?}",
        results
            .iter()
            .map(|(s, v)| (s.as_u16(), v["code"].clone()))
            .collect::<Vec<_>>()
    );
    // Every answer is one of the allowed outcomes, nothing else (no 5xx, no half result).
    for (s, v) in &results {
        assert!(
            *s == StatusCode::OK || (*s == StatusCode::CONFLICT && v["code"] == "parent_archived"),
            "{s} {v}"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_write_path_refuses_an_archived_ticket_and_dependencies_follow_the_policy(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "ReadOnly").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let owner = world.owner_cookie.clone();
    let target = ticket(
        world,
        &project_id,
        "ro-t",
        json!({"title":"Frozen","hierarchyKind":"TASK"}),
    )
    .await;
    let other = ticket(
        world,
        &project_id,
        "ro-o",
        json!({"title":"Live other","hierarchyKind":"TASK"}),
    )
    .await;
    let pred = ticket(
        world,
        &project_id,
        "ro-p",
        json!({"title":"Predecessor","hierarchyKind":"TASK"}),
    )
    .await;
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{other}/dependencies"),
        "ro-d1",
        json!({"predecessorId":pred,"kind":"BLOCKS"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    set_state(world, &target, &done, 1, "ro-done").await;
    let (_, sprint, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/sprints"),
        Some(&owner),
        Some("ro-sp"),
        Some(json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"})),
    )
    .await;
    let sprint_id = sprint["id"].as_str().unwrap().to_owned();
    let (_, milestone, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/milestones"),
        Some(&owner),
        Some("ro-ms"),
        Some(json!({"name":"M"})),
    )
    .await;
    let file_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'x.txt',1,'text/plain','AVAILABLE',$4)")
        .bind(file_id).bind(workspace_id).bind(format!("ro/{file_id}")).bind(world.owner_id)
        .execute(&world.pool).await.unwrap();
    assert_eq!(
        command(world, &owner, &target, "archive", "ro-ar").await.0,
        StatusCode::NO_CONTENT
    );

    // Every write a Ticket has is refused. (Each body is valid, so the refusal is the lifecycle's.)
    let writes: Vec<(&str, String, Value)> = vec![
        (
            "PATCH",
            format!("/v1/tickets/{target}"),
            json!({"expectedRevision":2,"title":"x"}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/commands/change-status"),
            json!({"expectedRevision":2,"statusId":doing}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/commands/move"),
            json!({"position":"first"}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/commands/assign-sprint"),
            json!({"sprintId":sprint_id}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/commands/set-milestones"),
            json!({"milestoneIds":[milestone["id"]]}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/commands/restore"),
            json!({"expectedRevision":2,"sourceRevision":1,"fields":["title"]}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/comments"),
            json!({"bodyMd": crate::common::md_doc(&json!({"type":"doc","content":[]}), false)}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/attachments"),
            json!({"fileId":file_id}),
        ),
        (
            "POST",
            format!("/v1/tickets/{target}/dependencies"),
            json!({"predecessorId":other,"kind":"BLOCKS"}),
        ),
        (
            "POST",
            format!("/v1/tickets/{other}/dependencies"),
            json!({"predecessorId":target,"kind":"RELATED"}),
        ),
        (
            "POST",
            format!("/v1/projects/{project_id}/tickets"),
            json!({"title":"child","hierarchyKind":"SUBTASK","parentId":target}),
        ),
    ];
    for (n, (method, path, body)) in writes.into_iter().enumerate() {
        let (status, _, _) = call(
            &world.app,
            method,
            &path,
            Some(&owner),
            Some(&format!("ro-w{n}")),
            Some(body),
        )
        .await;
        assert!(
            matches!(
                status,
                StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::FORBIDDEN
            ),
            "{method} {path} was not refused: {status}"
        );
    }
    let revision: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(Uuid::parse_str(&target).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(revision, 2, "nothing changed it");

    // Dependencies: an archived predecessor stays in the list, but no longer blocks its successor.
    let (s, deps) = get_as(world, &owner, &format!("/v1/tickets/{other}/dependencies")).await;
    assert_eq!(s, StatusCode::OK, "{deps}");
    assert_eq!(
        deps["blockedBy"].as_array().map(Vec::len),
        Some(1),
        "{deps}"
    );
    assert_eq!(
        command(world, &owner, &pred, "archive", "ro-arp").await.0,
        StatusCode::NO_CONTENT
    );
    let (_, deps) = get_as(world, &owner, &format!("/v1/tickets/{other}/dependencies")).await;
    assert_eq!(
        deps["blockedBy"].as_array().map(Vec::len),
        Some(1),
        "still listed: {deps}"
    );
    let (_, shown) = get_as(world, &owner, &format!("/v1/tickets/{other}")).await;
    assert_eq!(shown["dependencies"]["openBlockers"], 0, "{shown}");
    set_state(world, &other, &done, 1, "ro-other-done").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn trashed_children_do_not_hold_a_parent_from_completing(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "Subtasks").await;
    let done = state_id(&workflow, "DONE");
    let parent = ticket(
        world,
        &project_id,
        "su-p",
        json!({"title":"P","hierarchyKind":"TASK"}),
    )
    .await;
    let child = ticket(
        world,
        &project_id,
        "su-c",
        json!({"title":"C","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{parent}/commands/change-status"),
        "su-1",
        json!({"expectedRevision":1,"statusId":done}),
    )
    .await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::CONFLICT, Some("unfinished_subtasks")),
        "{v}"
    );
    assert_eq!(
        command(world, &world.owner_cookie, &child, "trash", "su-t")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{parent}/commands/change-status"),
        "su-2",
        json!({"expectedRevision":1,"statusId":done}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_trash_shows_archived_and_expiry_and_expired_tickets_are_purged_automatically(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, _) = new_project(world, world.workspace_id, "Trash").await;
    let owner = world.owner_cookie.clone();
    let parent = ticket(
        world,
        &project_id,
        "tr-p",
        json!({"title":"Parent","hierarchyKind":"TASK"}),
    )
    .await;
    let child = ticket(
        world,
        &project_id,
        "tr-c",
        json!({"title":"Child","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let plain = ticket(world, &project_id, "tr-x", json!({"title":"Plain"})).await;
    let archived = ticket(world, &project_id, "tr-a", json!({"title":"Archived one"})).await;
    let restored = ticket(world, &project_id, "tr-r", json!({"title":"Restored"})).await;
    let live = ticket(world, &project_id, "tr-l", json!({"title":"Live"})).await;
    assert_eq!(
        command(world, &owner, &archived, "archive", "tr-1").await.0,
        StatusCode::NO_CONTENT
    );
    for (n, id) in [&parent, &child, &plain, &archived, &restored]
        .into_iter()
        .enumerate()
    {
        assert_eq!(
            command(world, &owner, id, "trash", &format!("tr-t{n}"))
                .await
                .0,
            StatusCode::NO_CONTENT
        );
    }
    let (s, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/trash")).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    let row = |title: &str| {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["title"] == title)
            .unwrap()
            .clone()
    };
    assert_eq!(row("Archived one")["archived"], true);
    assert_eq!(row("Plain")["archived"], false);
    // The automatic purge is off unless PENFII_TRASH_RETENTION_DAYS is set, so there is no purge date.
    assert!(row("Plain")["purgeAt"].is_null(), "{list}");
    assert_eq!(row("Parent")["purgeBlocked"], "children");
    assert!(row("Plain")["purgeBlocked"].is_null());

    // Nothing is due yet; with the sweep off nothing happens either.
    assert_eq!(
        penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 30, 100)
            .await
            .unwrap()
            .purged,
        0
    );
    sqlx::query(
        "UPDATE penfii.tickets SET trashed_at = now() - interval '31 days' WHERE title <> 'Live'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 0, 100)
            .await
            .unwrap()
            .purged,
        0
    );
    // Restored meanwhile: left alone.
    assert_eq!(
        command(world, &owner, &restored, "restore-from-trash", "tr-rs")
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    let sweep = penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 30, 100)
        .await
        .unwrap();
    // Plain, the archived one and the Subtask go; so does its Task, in the same pass (children first).
    assert_eq!((sweep.purged, sweep.held), (4, 0), "{sweep:?}");
    let state = |id: &str| {
        let pool = world.pool.clone();
        let id = Uuid::parse_str(id).unwrap();
        async move {
            sqlx::query_as::<_, (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>, String)>(
                "SELECT purged_at, purged_by, title FROM penfii.tickets WHERE id=$1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    for id in [&plain, &archived, &child, &parent] {
        let (purged_at, purged_by, title) = state(id).await;
        assert!(
            purged_at.is_some() && purged_by.is_none() && title == "[purged]",
            "{id}"
        );
    }
    assert!(state(&restored).await.0.is_none() && state(&live).await.0.is_none());
    // The audit entry names no person and says it was automatic; the marker row keeps the key.
    let (actor, automatic): (Option<Uuid>, bool) = sqlx::query_as("SELECT actor_user_id, (data->>'automatic')::boolean FROM penfii.audit_entries WHERE action_code='ticket.purged' AND target_id=$1")
        .bind(Uuid::parse_str(&archived).unwrap()).fetch_one(&world.pool).await.unwrap();
    assert!(actor.is_none() && automatic);
    // A second pass has nothing to do.
    assert_eq!(
        penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 30, 100)
            .await
            .unwrap(),
        Default::default()
    );
    let (s, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/trash")).await;
    assert_eq!(
        (s, list["items"].as_array().map(Vec::len)),
        (StatusCode::OK, Some(0)),
        "{list}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_expired_ticket_with_a_dependency_is_held_and_a_manual_purge_of_an_archived_one_keeps_history(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "Held").await;
    let done = state_id(&workflow, "DONE");
    let owner = world.owner_cookie.clone();
    let a = ticket(world, &project_id, "he-a", json!({"title":"A"})).await;
    let b = ticket(world, &project_id, "he-b", json!({"title":"B"})).await;
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{b}/dependencies"),
        "he-d",
        json!({"predecessorId":a,"kind":"RELATED"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (_, deps) = get_as(world, &owner, &format!("/v1/tickets/{b}/dependencies")).await;
    let dep_id = deps["related"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        command(world, &owner, &a, "trash", "he-t").await.0,
        StatusCode::NO_CONTENT
    );
    sqlx::query("UPDATE penfii.tickets SET trashed_at = now() - interval '40 days' WHERE id=$1")
        .bind(Uuid::parse_str(&a).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let sweep = penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 30, 100)
        .await
        .unwrap();
    assert_eq!((sweep.purged, sweep.held), (0, 1), "kept for the next pass");
    let (_, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/trash")).await;
    assert_eq!(list["items"][0]["purgeBlocked"], "dependencies", "{list}");
    // Once the dependency is gone, the next pass takes it.
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/dependencies/{dep_id}"),
        Some(&owner),
        Some("he-rm"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(
        penfii_core::ticket_lifecycle::purge_expired(&world.pool, None, 30, 100)
            .await
            .unwrap()
            .purged,
        1
    );

    // Archive -> trash -> manual purge: the Sprint history keeps its row and the key survives as the marker.
    let (_, sprint, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/sprints"),
        Some(&owner),
        Some("he-sp"),
        Some(json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"})),
    )
    .await;
    let sprint_id = sprint["id"].as_str().unwrap().to_owned();
    let c = ticket(
        world,
        &project_id,
        "he-c",
        json!({"title":"C","hierarchyKind":"TASK"}),
    )
    .await;
    post_as(
        world,
        &owner,
        &format!("/v1/tickets/{c}/commands/assign-sprint"),
        "he-as",
        json!({"sprintId":sprint_id}),
    )
    .await;
    post_as(
        world,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/start"),
        "he-st",
        json!({"expectedVersion":1}),
    )
    .await;
    set_state(world, &c, &done, 1, "he-cd").await;
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/complete"),
        "he-cp",
        json!({"expectedVersion":2,"archive":"IMMEDIATE"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(archived_at(world, &c).await.is_some());
    assert_eq!(
        command(world, &owner, &c, "trash", "he-ct").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        command(world, &owner, &c, "purge", "he-cx").await.0,
        StatusCode::NO_CONTENT
    );
    let (s, results) = get_as(world, &owner, &format!("/v1/sprints/{sprint_id}/results")).await;
    assert_eq!(s, StatusCode::OK, "{results}");
    // The closed Sprint keeps its counters and baseline; the purged work itself is erased from the results
    // (a purge is irreversible, the marker row keeps only the key).
    assert_eq!(results["baselineCount"], 1, "{results}");
    assert_eq!(results["sprint"]["state"], "COMPLETED");
    let marker: String = sqlx::query_scalar("SELECT public_key FROM penfii.tickets WHERE id=$1")
        .bind(Uuid::parse_str(&c).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert!(!marker.is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn one_failing_schedule_does_not_keep_another_from_running(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "Poison").await;
    let done = state_id(&workflow, "DONE");
    let owner = world.owner_cookie.clone();
    // A trigger makes archiving the ticket titled "Poison" fail with an error that is not a conflict.
    sqlx::query("CREATE FUNCTION penfii.poison() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'Poison' AND NEW.archived_at IS NOT NULL THEN RAISE EXCEPTION 'poisoned'; END IF; RETURN NEW; END $$")
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER poison BEFORE UPDATE ON penfii.tickets FOR EACH ROW EXECUTE FUNCTION penfii.poison()")
        .execute(&world.pool)
        .await
        .unwrap();
    let mut sprints = Vec::new();
    for (n, (title, start, end)) in [
        ("Poison", "2026-11-02", "2026-11-13"),
        ("Fine", "2026-11-16", "2026-11-27"),
    ]
    .into_iter()
    .enumerate()
    {
        let (_, sprint, _) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{project_id}/sprints"),
            Some(&owner),
            Some(&format!("po-s{n}")),
            Some(json!({"name":title,"startsOn":start,"endsOn":end})),
        )
        .await;
        let sprint_id = sprint["id"].as_str().unwrap().to_owned();
        let task = ticket(
            world,
            &project_id,
            &format!("po-t{n}"),
            json!({"title":title,"hierarchyKind":"TASK"}),
        )
        .await;
        post_as(
            world,
            &owner,
            &format!("/v1/tickets/{task}/commands/assign-sprint"),
            &format!("po-a{n}"),
            json!({"sprintId":sprint_id}),
        )
        .await;
        post_as(
            world,
            &owner,
            &format!("/v1/sprints/{sprint_id}/commands/start"),
            &format!("po-st{n}"),
            json!({"expectedVersion":1}),
        )
        .await;
        set_state(world, &task, &done, 1, &format!("po-d{n}")).await;
        let at = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let (s, v) = post_as(
            world,
            &owner,
            &format!("/v1/sprints/{sprint_id}/commands/complete"),
            &format!("po-c{n}"),
            json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        sprints.push((sprint_id, task));
    }
    // The failing one is due first.
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '2 hours' WHERE sprint_id=$1").bind(Uuid::parse_str(&sprints[0].0).unwrap()).execute(&world.pool).await.unwrap();
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour' WHERE sprint_id=$1").bind(Uuid::parse_str(&sprints[1].0).unwrap()).execute(&world.pool).await.unwrap();
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        1,
        "the other one still ran"
    );
    assert!(archived_at(world, &sprints[1].1).await.is_some());
    assert!(archived_at(world, &sprints[0].1).await.is_none());
    let state = |sprint: &str| {
        let pool = world.pool.clone();
        let id = Uuid::parse_str(sprint).unwrap();
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT state FROM penfii.sprint_archive_schedules WHERE sprint_id=$1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(
        state(&sprints[0].0).await,
        "SCHEDULED",
        "kept for the next pass"
    );
    assert_eq!(state(&sprints[1].0).await, "DONE");
    // Once the cause is gone, the next pass takes it.
    sqlx::query("DROP TRIGGER poison ON penfii.tickets")
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        penfii_core::planning::run_due(&world.pool, 10)
            .await
            .unwrap(),
        1
    );
    assert!(archived_at(world, &sprints[0].1).await.is_some());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn lifecycle_is_a_project_power_and_does_not_change_who_can_see_a_private_channels_tickets(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, workflow) = new_project(world, workspace_id, "Private").await;
    let done = state_id(&workflow, "DONE");
    let owner = world.owner_cookie.clone();
    let (s, channel, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{workspace_id}/channels"),
        Some(&owner),
        None,
        Some(json!({"name":"arch secret","visibility":"PRIVATE","projectId":project_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{channel}");
    let secret = ticket(
        world,
        &project_id,
        "pc-1",
        json!({"title":"Secret","channelId":channel["id"]}),
    )
    .await;
    // A Project admin who is not in the private channel.
    let admin = viewer_cookie(world, workspace_id, "arch-admin2@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "arch-admin2@penfii.test").await,
        "ADMIN",
    )
    .await;
    let sees = |cookie: &str, id: &str| {
        let (cookie, path) = (cookie.to_owned(), format!("/v1/tickets/{id}"));
        async move { get_as(world, &cookie, &path).await.0 }
    };
    assert_eq!(
        sees(&admin, &secret).await,
        StatusCode::NOT_FOUND,
        "the admin cannot see it"
    );

    // Archive and unarchive are the admin's to do, whether or not they can see the ticket ...
    assert_eq!(
        command(world, &admin, &secret, "archive", "pc-a").await.0,
        StatusCode::NO_CONTENT
    );
    assert!(archived_at(world, &secret).await.is_some());
    // ... and they change nothing about who can see it: still hidden from the admin, open (read-only) for the channel.
    assert_eq!(sees(&admin, &secret).await, StatusCode::NOT_FOUND);
    let (s, shown) = get_as(world, &owner, &format!("/v1/tickets/{secret}")).await;
    assert_eq!(s, StatusCode::OK, "{shown}");
    assert!(shown["archivedAt"].is_string());
    let titles = |list: &Value| -> Vec<String> {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["title"].as_str().unwrap().to_owned())
            .collect()
    };
    let (_, list) = get_as(world, &admin, &format!("/v1/projects/{project_id}/archive")).await;
    assert!(
        titles(&list).is_empty(),
        "the archive list keeps the read gate: {list}"
    );
    let (_, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/archive")).await;
    assert_eq!(titles(&list), vec!["Secret"]);
    assert_eq!(
        command(world, &admin, &secret, "unarchive", "pc-b").await.0,
        StatusCode::NO_CONTENT
    );
    assert!(archived_at(world, &secret).await.is_none());
    assert_eq!(sees(&admin, &secret).await, StatusCode::NOT_FOUND);
    // Ordinary work on the ticket still needs the channel, for the admin too.
    let (s, _) = post_as(
        world,
        &admin,
        &format!("/v1/tickets/{secret}/commands/change-status"),
        "pc-c",
        json!({"expectedRevision":1,"statusId":done}),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Completing a Sprint archives finished work the same way: the admin's completion reaches the private one.
    let open = ticket(
        world,
        &project_id,
        "pc-2",
        json!({"title":"Open","hierarchyKind":"TASK"}),
    )
    .await;
    let secret_task = ticket(
        world,
        &project_id,
        "pc-3",
        json!({"title":"Secret task","hierarchyKind":"TASK","channelId":channel["id"]}),
    )
    .await;
    let (_, sprint, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/sprints"),
        Some(&owner),
        Some("pc-sp"),
        Some(json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"})),
    )
    .await;
    let sprint_id = sprint["id"].as_str().unwrap().to_owned();
    for (n, id) in [&open, &secret_task].into_iter().enumerate() {
        post_as(
            world,
            &owner,
            &format!("/v1/tickets/{id}/commands/assign-sprint"),
            &format!("pc-as{n}"),
            json!({"sprintId":sprint_id}),
        )
        .await;
    }
    post_as(
        world,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/start"),
        "pc-st",
        json!({"expectedVersion":1}),
    )
    .await;
    set_state(world, &open, &done, 1, "pc-d1").await;
    set_state(world, &secret_task, &done, 1, "pc-d2").await;
    let (s, v) = post_as(
        world,
        &admin,
        &format!("/v1/sprints/{sprint_id}/commands/complete"),
        "pc-cp",
        json!({"expectedVersion":2,"archive":"IMMEDIATE"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(archived_at(world, &open).await.is_some());
    assert!(
        archived_at(world, &secret_task).await.is_some(),
        "the Sprint archives it too"
    );
    assert_eq!(
        sees(&admin, &secret_task).await,
        StatusCode::NOT_FOUND,
        "still hidden from the admin"
    );
    let (_, list) = get_as(world, &admin, &format!("/v1/projects/{project_id}/archive")).await;
    assert_eq!(titles(&list), vec!["Open"]);
    let (_, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/archive")).await;
    assert_eq!(titles(&list).len(), 2, "{list}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_reopened_while_the_schedule_runs_is_not_archived(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "Race").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let owner = world.owner_cookie.clone();
    let (_, sprint, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/sprints"),
        Some(&owner),
        Some("ra-sp"),
        Some(json!({"name":"S","startsOn":"2026-11-02","endsOn":"2026-11-13"})),
    )
    .await;
    let sprint_id = sprint["id"].as_str().unwrap().to_owned();
    let task = ticket(
        world,
        &project_id,
        "ra-t",
        json!({"title":"Task","hierarchyKind":"TASK"}),
    )
    .await;
    post_as(
        world,
        &owner,
        &format!("/v1/tickets/{task}/commands/assign-sprint"),
        "ra-as",
        json!({"sprintId":sprint_id}),
    )
    .await;
    post_as(
        world,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/start"),
        "ra-st",
        json!({"expectedVersion":1}),
    )
    .await;
    set_state(world, &task, &done, 1, "ra-d").await;
    let at = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let (s, v) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{sprint_id}/commands/complete"),
        "ra-c",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 minute' WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&sprint_id).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();

    // Someone reopens the ticket: their transaction holds the ticket's row lock and has not committed yet.
    let task_id = Uuid::parse_str(&task).unwrap();
    let mut reopening = world.pool.begin().await.unwrap();
    sqlx::query("UPDATE penfii.tickets SET status_id=$2 WHERE id=$1")
        .bind(task_id)
        .bind(Uuid::parse_str(&doing).unwrap())
        .execute(&mut *reopening)
        .await
        .unwrap();
    // The schedule runs now and has to wait for that lock.
    let pool = world.pool.clone();
    let run = tokio::spawn(async move { penfii_core::planning::run_due(&pool, 10).await });
    let mut waiting = 0_i64;
    for _ in 0..100 {
        waiting = sqlx::query_scalar("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")
            .fetch_one(&world.pool)
            .await
            .unwrap();
        if waiting > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        waiting > 0,
        "the run never reached the ticket's lock, so the test proves nothing"
    );
    reopening.commit().await.unwrap();
    assert_eq!(run.await.unwrap().unwrap(), 1);

    // It was judged after the reopen, not before: the reopened ticket is left alone and counted as skipped.
    assert!(
        archived_at(world, &task).await.is_none(),
        "a reopened ticket must not be archived"
    );
    let (archived, skipped): (Option<i32>, Option<i32>) = sqlx::query_as("SELECT archived_count, skipped_count FROM penfii.sprint_archive_schedules WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&sprint_id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!((archived, skipped), (Some(0), Some(1)));
}

fn comment_body(text: &str) -> Value {
    json!({"bodyMd": crate::common::md_doc(&json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}), false)})
}

/// Every read of a trashed Ticket's content, for one signed-in person: the answers in the order of the paths.
async fn trashed_reads(world: &World, cookie: &str, id: &str) -> Vec<(String, StatusCode)> {
    let mut out = Vec::new();
    for path in [
        format!("/v1/tickets/{id}"),
        format!("/v1/tickets/{id}/comments"),
        format!("/v1/tickets/{id}/children"),
        format!("/v1/tickets/{id}/activity"),
        format!("/v1/tickets/{id}/revisions"),
        format!("/v1/tickets/{id}/revisions/1"),
    ] {
        let (status, _) = get_as(world, cookie, &path).await;
        out.push((path, status));
    }
    out
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_ticket_and_what_hangs_on_it_is_closed_to_everyone_but_the_admins_trash_list_shows_only_its_key_and_title(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, _) = new_project(world, workspace_id, "Trash access").await;
    let viewer = viewer_cookie(world, workspace_id, "trash-viewer@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "trash-viewer@penfii.test").await,
        "EDITOR",
    )
    .await;
    let owner = world.owner_cookie.clone();
    let parent = ticket(
        world,
        &project_id,
        "ta-p",
        json!({"title":"Secret parent","hierarchyKind":"TASK"}),
    )
    .await;
    ticket(
        world,
        &project_id,
        "ta-c",
        json!({"title":"Secret child","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{parent}/comments"),
        Some(&owner),
        None,
        Some(comment_body("secret comment text")),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    // Live: both read all of it.
    for cookie in [&owner, &viewer] {
        for (path, status) in trashed_reads(world, cookie, &parent).await {
            assert_eq!(status, StatusCode::OK, "{path}");
        }
    }
    let (_, feed) = get_as(
        world,
        &viewer,
        &format!("/v1/projects/{project_id}/activity"),
    )
    .await;
    assert!(feed.to_string().contains(&parent), "{feed}");

    // Trashed: the viewer (an editor) and the admin who trashed it both get "not found" for the
    // ticket, its comments, children, activity and history, and the project's activity feed drops it.
    assert_eq!(
        command(world, &owner, &parent, "trash", "ta-trash").await.0,
        StatusCode::NO_CONTENT
    );
    for cookie in [&owner, &viewer] {
        for (path, status) in trashed_reads(world, cookie, &parent).await {
            assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        }
        let (status, feed) = get_as(
            world,
            cookie,
            &format!("/v1/projects/{project_id}/activity"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{feed}");
        assert!(!feed.to_string().contains(&parent), "{feed}");
    }

    // The admin's recovery list has the key, title, time and who, and nothing of the content; an
    // editor does not get the list at all.
    let (status, list) = get_as(world, &owner, &format!("/v1/projects/{project_id}/trash")).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let row = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == parent.as_str())
        .unwrap_or_else(|| panic!("{list}"));
    assert_eq!(row["title"], "Secret parent");
    assert!(
        row["key"].is_string() && row["trashedAt"].is_string() && row["trashedByName"].is_string()
    );
    for hidden in ["secret comment text", "description", "comments"] {
        assert!(!row.to_string().contains(hidden), "{row}");
    }
    assert_eq!(
        get_as(world, &viewer, &format!("/v1/projects/{project_id}/trash"))
            .await
            .0,
        StatusCode::FORBIDDEN
    );

    // Restoring brings everything back to those who could read it.
    assert_eq!(
        command(world, &owner, &parent, "restore-from-trash", "ta-restore")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    for cookie in [&owner, &viewer] {
        for (path, status) in trashed_reads(world, cookie, &parent).await {
            assert_eq!(status, StatusCode::OK, "{path}");
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_trash_list_of_a_private_channel_ticket_opens_no_content_to_an_admin_outside_the_channel(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, _) = new_project(world, workspace_id, "Trash private").await;
    let owner = world.owner_cookie.clone();
    let outside_admin = viewer_cookie(world, workspace_id, "trash-admin@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "trash-admin@penfii.test").await,
        "ADMIN",
    )
    .await;
    let (_, space) = get_as(
        world,
        &owner,
        &format!("/v1/workspaces/{workspace_id}/space"),
    )
    .await;
    let channel = space["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["projectId"] == project_id.as_str())
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/channels/{channel}"),
        Some(&owner),
        None,
        Some(json!({"visibility":"PRIVATE"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let private = ticket(
        world,
        &project_id,
        "tp-1",
        json!({"title":"Private secret","hierarchyKind":"TASK","channelId":channel}),
    )
    .await;
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{private}/comments"),
        Some(&owner),
        None,
        Some(comment_body("private channel comment")),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    // The admin outside the channel reads none of it, before the trash and after.
    for (path, status) in trashed_reads(world, &outside_admin, &private).await {
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    assert_eq!(
        command(world, &outside_admin, &private, "trash", "tp-trash")
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    for (path, status) in trashed_reads(world, &outside_admin, &private).await {
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    // The recovery list is the admin's: key, title, time, who. No content comes with it.
    let (status, list) = get_as(
        world,
        &outside_admin,
        &format!("/v1/projects/{project_id}/trash"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let rows = list["items"].as_array().unwrap();
    let row = rows
        .iter()
        .find(|item| item["id"] == private.as_str())
        .unwrap();
    assert_eq!(row["title"], "Private secret");
    assert!(
        !row.to_string().contains("private channel comment"),
        "{row}"
    );
    // The channel's reader (the owner) is refused too, until restore.
    for (path, status) in trashed_reads(world, &owner, &private).await {
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    // Restoring changes nobody's access to the channel.
    assert_eq!(
        command(
            world,
            &outside_admin,
            &private,
            "restore-from-trash",
            "tp-restore"
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    for (path, status) in trashed_reads(world, &outside_admin, &private).await {
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    for (path, status) in trashed_reads(world, &owner, &private).await {
        assert_eq!(status, StatusCode::OK, "{path}");
    }
}

/// PFI-103 (consumers.md, Trash): a purge empties every stored Markdown body of the Ticket, not only its title: the
/// description, each comment, and the description kept in its revision snapshots.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_purge_empties_the_description_every_comment_and_the_revision_snapshots(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let (project_id, _) = new_project(world, world.workspace_id, "Purged bodies").await;
    let id = ticket(
        world,
        &project_id,
        "pb-t",
        json!({"title":"Plan","hierarchyKind":"TASK","descriptionMd":"## quartz-description\n\n- secret step"}),
    )
    .await;
    // A second revision, so a snapshot holds the first description.
    let (s, v, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{id}"),
        Some(&owner),
        Some("pb-e"),
        Some(json!({"expectedRevision":1,"descriptionMd":"quartz-description, edited"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for (n, text) in ["quartz-comment one", "**quartz-comment** two"]
        .iter()
        .enumerate()
    {
        let (s, v) = post_as(
            world,
            &owner,
            &format!("/v1/tickets/{id}/comments"),
            &format!("pb-c{n}"),
            json!({"bodyMd": text}),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }
    let stored = |sql: &'static str| {
        let pool = world.pool.clone();
        let id = Uuid::parse_str(&id).unwrap();
        async move {
            sqlx::query_scalar::<_, String>(sql)
                .bind(id)
                .fetch_all(&pool)
                .await
                .unwrap()
        }
    };
    let snapshots = "SELECT snapshot::text FROM penfii.ticket_revisions WHERE ticket_id=$1";
    // The bodies are there before the purge, so the checks below see a change.
    assert!(
        stored(snapshots)
            .await
            .iter()
            .any(|s| s.contains("quartz-description"))
    );
    assert_eq!(
        stored("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .await
            .len(),
        2
    );

    assert_eq!(
        command(world, &owner, &id, "trash", "pb-tr").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        command(world, &owner, &id, "purge", "pb-px").await.0,
        StatusCode::NO_CONTENT
    );

    assert_eq!(
        stored("SELECT description_md FROM penfii.tickets WHERE id=$1").await,
        vec![String::new()]
    );
    let comments = stored("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1").await;
    assert_eq!(
        comments,
        vec![String::new(), String::new()],
        "every comment body is emptied"
    );
    let after = stored(snapshots).await;
    assert!(!after.is_empty());
    assert!(after.iter().all(|s| !s.contains("quartz")), "{after:?}");
}

/// PFI-192: the trash keeps a Ticket's State, its parent link, its archive flag and its mirror placements, and a restore
/// returns all four. A child can be restored while its parent is still in the trash (the link stays), and the trash list
/// says the automatic purge waits while the Project is archived.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_restore_returns_state_parent_link_archive_flag_and_mirrors_and_an_archived_project_holds_the_purge(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (project, workflow) = new_project(world, ws, "Keep").await;
    let (other, other_flow) = new_project(world, ws, "Elsewhere").await;
    let done = state_id(&workflow, "DONE");
    let parent = ticket(
        world,
        &project,
        "rs-p",
        json!({"title":"Parent","hierarchyKind":"TASK"}),
    )
    .await;
    let child = ticket(
        world,
        &project,
        "rs-c",
        json!({"title":"Child","hierarchyKind":"SUBTASK","parentId":parent}),
    )
    .await;
    let (_, detail) = get_as(world, &owner, &format!("/v1/tickets/{child}")).await;
    set_state(
        world,
        &child,
        &done,
        detail["revisionNo"].as_i64().unwrap(),
        "rs-done",
    )
    .await;
    let initial = other_flow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, mirror) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{child}/mirrors"),
        "rs-mirror",
        json!({"projectId": other, "statusId": initial}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{mirror}");
    // The child is archived and then both go to the trash, the parent first.
    assert_eq!(
        command(world, &owner, &child, "archive", "rs-a").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        command(world, &owner, &parent, "trash", "rs-t1").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        command(world, &owner, &child, "trash", "rs-t2").await.0,
        StatusCode::NO_CONTENT
    );
    // A trashed Ticket's placement is hidden on the other Project's board, not removed.
    let placements = |ticket: String| {
        let pool = world.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id = $1",
            )
            .bind(Uuid::parse_str(&ticket).unwrap())
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(placements(child.clone()).await, 1);
    let (_, board) = get_as(world, &owner, &format!("/v1/projects/{other}/board")).await;
    assert!(
        !board.to_string().contains(&child),
        "a trashed Ticket is not on the other board: {board}"
    );

    // The child comes back while its parent is still in the trash, archived as it was, in its State, with its link and mirror.
    let (status, body) = command(world, &owner, &child, "restore-from-trash", "rs-r").await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert!(
        archived_at(world, &child).await.is_some(),
        "restore returns it archived; unarchiving is a separate step"
    );
    let row: (Option<Uuid>, Uuid, bool) = sqlx::query_as(
        "SELECT parent_id, status_id, trashed_at IS NULL FROM penfii.tickets WHERE id = $1",
    )
    .bind(Uuid::parse_str(&child).unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        (
            Some(Uuid::parse_str(&parent).unwrap()),
            Uuid::parse_str(&done).unwrap(),
            true
        )
    );
    assert_eq!(placements(child.clone()).await, 1);
    // Restored but still archived: it is a read-only record, so it is on no board yet.
    let (_, board) = get_as(world, &owner, &format!("/v1/projects/{other}/board")).await;
    assert!(
        !board.to_string().contains(&child),
        "an archived Ticket is on no board: {board}"
    );
    // Restoring before unarchiving is the only order. Unarchiving brings the placement back.
    let (status, _) = command(world, &owner, &child, "unarchive", "rs-u").await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(archived_at(world, &child).await.is_none());
    let (_, board) = get_as(world, &owner, &format!("/v1/projects/{other}/board")).await;
    assert!(
        board.to_string().contains(&child),
        "its placement is back on the other board: {board}"
    );

    // With the Project archived, the trash list says the purge is held for that reason, whatever else holds it.
    let (s, list) = get_as(world, &owner, &format!("/v1/projects/{project}/trash")).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    assert_eq!(list["items"][0]["purgeBlocked"], "children", "{list}");
    let (status, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project}/commands/archive"),
        Some(&owner),
        Some("rs-project"),
        Some(json!({})),
    )
    .await;
    assert!(status.is_success());
    let (s, list) = get_as(world, &owner, &format!("/v1/projects/{project}/trash")).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    assert_eq!(
        list["items"][0]["purgeBlocked"], "project_archived",
        "{list}"
    );
}

/// PFI-173 item 3: the one full read of a Project that is left after a Sprint's scheduled archive is the notice of the
/// sweep, and it is sent only when the sweep archived Tickets, once for the Project however many it archived.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_scheduled_sprint_archive_tells_open_boards_once_and_only_when_it_archived_something(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, workflow) = new_project(world, world.workspace_id, "SweepNotice").await;
    let (done, doing) = (
        state_id(&workflow, "DONE"),
        state_id(&workflow, "IN_PROGRESS"),
    );
    let owner = world.owner_cookie.clone();
    let project = Uuid::parse_str(&project_id).unwrap();
    let mut sprints = Vec::new();
    for (n, (start, end)) in [("2026-11-02", "2026-11-13"), ("2026-11-16", "2026-11-27")]
        .into_iter()
        .enumerate()
    {
        let (s, v, _) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{project_id}/sprints"),
            Some(&owner),
            Some(&format!("sn-s{n}")),
            Some(json!({"name":format!("N{n}"),"startsOn":start,"endsOn":end})),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        sprints.push(v["id"].as_str().unwrap().to_owned());
    }
    // Sprint 0 holds two finished Tickets, sprint 1 one that is reopened before its schedule runs.
    let mut tickets = Vec::new();
    for (n, sprint) in [0, 0, 1].into_iter().enumerate() {
        let id = ticket(
            world,
            &project_id,
            &format!("sn-t{n}"),
            json!({"title":format!("N{n}"),"hierarchyKind":"TASK"}),
        )
        .await;
        let (s, v) = post_as(
            world,
            &owner,
            &format!("/v1/tickets/{id}/commands/assign-sprint"),
            &format!("sn-as{n}"),
            json!({"sprintId":sprints[sprint]}),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        tickets.push(id);
    }
    // Only one Sprint can run: the first is started, its work finished and the Sprint completed before the second starts.
    let (s, b) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{}/commands/start", sprints[0]),
        "sn-start0",
        json!({"expectedVersion":1}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    for (t, id) in tickets.iter().take(2).enumerate() {
        set_state(world, id, &done, 1, &format!("sn-d{t}")).await;
    }
    let at = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
    let (s, b) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{}/commands/complete", sprints[0]),
        "sn-c0",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, b) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{}/commands/start", sprints[1]),
        "sn-start1",
        json!({"expectedVersion":1}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    set_state(world, &tickets[2], &done, 1, "sn-d2").await;
    set_state(world, &tickets[2], &doing, 2, "sn-d2-reopen").await;
    let at = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
    let (s, b) = post_as(
        world,
        &owner,
        &format!("/v1/sprints/{}/commands/complete", sprints[1]),
        "sn-c1",
        json!({"expectedVersion":2,"archive":"AT","archiveAt":at}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{b}");

    // Not due yet: nothing handled, nothing announced.
    let (handled, notices) = penfii_core::planning::run_due_notices(&world.pool, 10)
        .await
        .unwrap();
    assert_eq!((handled, notices.len()), (0, 0));

    // The schedule of sprint 1 runs first and archives nothing (its only Ticket is open again): handled, not announced.
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour' WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&sprints[1]).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (handled, notices) = penfii_core::planning::run_due_notices(&world.pool, 10)
        .await
        .unwrap();
    assert_eq!(handled, 1);
    assert!(notices.is_empty(), "{notices:?}");
    assert!(archived_at(world, &tickets[2]).await.is_none());

    // Sprint 0 archives two Tickets: one notice, for this Project, not one per Ticket.
    sqlx::query("UPDATE penfii.sprint_archive_schedules SET due_at = now() - interval '1 hour' WHERE sprint_id=$1")
        .bind(Uuid::parse_str(&sprints[0]).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (handled, notices) = penfii_core::planning::run_due_notices(&world.pool, 10)
        .await
        .unwrap();
    assert_eq!(handled, 1);
    assert!(archived_at(world, &tickets[0]).await.is_some());
    assert!(archived_at(world, &tickets[1]).await.is_some());
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(
        matches!(&notices[0], penfii_core::ChangeNotice::Project { project_id, .. } if *project_id == project),
        "{notices:?}"
    );
    // Run again: nothing is due, nothing is announced.
    let (handled, notices) = penfii_core::planning::run_due_notices(&world.pool, 10)
        .await
        .unwrap();
    assert_eq!((handled, notices.len()), (0, 0));
}
