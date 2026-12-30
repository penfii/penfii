//! PFI-306: a composed read runs in a read-only transaction, which refuses a row lock and a write. These reads had
//! branches no other test ran, so each is run here with the data that reaches them.

use axum::http::StatusCode;
use penfii_core::{CoreError, docs, inbox, space_lifecycle, watch, work};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::docs::{api, make_doc};
use super::{World, channel, invite_member, make_ticket, new_project, workspace};

async fn created(world: &World, project: &str, body: Value) -> Uuid {
    let (status, ticket) = make_ticket(world, project, &Uuid::new_v4().to_string(), body).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    ticket["id"].as_str().unwrap().parse().unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_branches_of_composed_reads_run_in_their_snapshot(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "qa-branches").await;
    let owner = world.owner_id;
    let cookie = world.owner_cookie.clone();
    let (member, member_cookie) = invite_member(world, ws, "MEMBER").await;
    let (project, _) = new_project(world, ws, "Branches").await;
    let project_id: Uuid = project.parse().unwrap();

    // Transition options over defined transitions: two named ways into one State, each with every kind of restriction.
    let parent = created(world, &project, json!({"title": "Parent"})).await;
    let child = created(
        world,
        &project,
        json!({"title": "Child", "hierarchyKind": "SUBTASK", "parentId": parent}),
    )
    .await;
    let done: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 AND category='DONE' LIMIT 1",
    )
    .bind(project_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let rules = [
        json!([{"kind":"ROLE","atLeast":"ADMIN"},{"kind":"CREATOR"}]),
        json!([{"kind":"REQUESTER"},{"kind":"ASSIGNEE"},{"kind":"INPUT","fields":["assignee"],"comment":true}]),
    ];
    for (name, rules) in ["Finish", "Close"].into_iter().zip(rules) {
        sqlx::query("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) SELECT $1,status_id,$2,$3,$4 FROM penfii.tickets WHERE id=$5")
            .bind(project_id)
            .bind(done)
            .bind(name)
            .bind(rules)
            .bind(parent)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    for ticket in [parent, child] {
        for to in [None, Some(done)] {
            let options = work::transition_options(&world.pool, owner, ticket, to).await;
            let options = serde_json::to_string(&options.unwrap()).unwrap();
            assert!(options.contains("Finish"), "{options}");
        }
    }
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1,$2,'VIEWER')",
    )
    .bind(project_id)
    .bind(member)
    .execute(&world.pool)
    .await
    .unwrap();
    for path in ["workflow", "board"] {
        let path = format!("/v1/projects/{project}/{path}");
        let (status, body) = api(world, "GET", &member_cookie, &path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }

    let definition = work::workflow_definition::definition(&world.pool, project_id, member).await;
    assert!(
        definition
            .unwrap()
            .transitions
            .iter()
            .all(|t| t.rules.is_empty())
    );

    // Backlinks of a Ticket: a Doc and another Ticket name it, and a page of them ends in a cursor.
    let naming = format!("see [the ticket](penfii:ticket/{parent})");
    for title in ["qa-first", "qa-second"] {
        make_doc(world, &cookie, ws, title, json!({"contentMd": naming})).await;
    }
    let path = format!("/v1/tickets/{parent}/references?limit=1");
    let (status, first) = api(world, "GET", &cookie, &path, None).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["items"].as_array().unwrap().len(), 1, "{first}");
    let path = format!("{path}&cursor={}", first["nextCursor"].as_str().unwrap());
    let (status, second) = api(world, "GET", &cookie, &path, None).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["items"].as_array().unwrap().len(), 1, "{second}");

    // The reads nothing calls over HTTP.
    let counted = inbox::unread_count(&world.pool, member, ws).await;
    assert_eq!(counted.unwrap().0, 0);
    assert!(
        space_lifecycle::can_open_trash(&world.pool, owner, ws)
            .await
            .unwrap()
    );
    assert!(
        !space_lifecycle::can_open_trash(&world.pool, member, ws)
            .await
            .unwrap()
    );
    let unknown = docs::check_content_files(&world.pool, owner, None, &[Uuid::new_v4()]).await;
    assert!(
        format!("{unknown:?}").contains("file_unusable"),
        "{unknown:?}"
    );

    // A person's subscriptions of a Project and of a message.
    let public = channel(world, ws, "qa-open", "PUBLIC").await;
    for (kind, id) in [("PROJECT", project_id), ("THREAD", Uuid::new_v4())] {
        sqlx::query("INSERT INTO penfii.subscriptions(user_id,workspace_id,target_kind,target_id,mode) VALUES($1,$2,$3,$4,'EXPLICIT')")
            .bind(owner)
            .bind(ws)
            .bind(kind)
            .bind(id)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    let listed = watch::list(&world.pool, owner, ws, None).await.unwrap();
    assert!(listed.iter().any(|s| s.target_id == project_id));

    // A channel in the trash, and a channel of a Project in the trash.
    let inside = channel(world, ws, "qa-inside", "PUBLIC").await;
    sqlx::query("UPDATE penfii.channels SET project_id=$2 WHERE id=$1")
        .bind(inside)
        .bind(project_id)
        .execute(&world.pool)
        .await
        .unwrap();
    for (path, state) in [
        (format!("/v1/channels/{public}/commands/trash"), "ACTIVE"),
        (format!("/v1/projects/{project}/commands/trash"), "ACTIVE"),
    ] {
        let body = Some(json!({"expectedState": state}));
        let (status, _, _) = super::call(
            &world.app,
            "POST",
            &path,
            Some(&cookie),
            Some(&Uuid::new_v4().to_string()),
            body,
        )
        .await;
        assert!(status.is_success(), "{path}: {status}");
    }
    for channel in [public, inside] {
        let state = space_lifecycle::channel_state(&world.pool, owner, channel).await;
        assert!(state.unwrap().trashed.is_some());
        let hidden = space_lifecycle::channel_state(&world.pool, member, channel).await;
        assert!(matches!(hidden, Err(CoreError::NotFound)), "{hidden:?}");
    }
}
