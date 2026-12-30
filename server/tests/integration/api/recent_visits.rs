//! Recent visits (PFI-149): one store of what a person opened, listed newest first for coming back to it.

use super::access::grant_project;
use super::docs::{api, make_doc};
use super::{World, channel, make_ticket, new_project, viewer_cookie};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn visit(world: &World, cookie: &str, kind: &str, id: &str) -> StatusCode {
    api(
        world,
        "POST",
        cookie,
        "/v1/recent-visits",
        Some(json!({"kind": kind, "targetId": id})),
    )
    .await
    .0
}

async fn list(world: &World, cookie: &str, query: &str) -> Value {
    let ws = world.workspace_id;
    let (s, v) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/workspaces/{ws}/recent-visits{query}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

fn targets(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["targetId"].as_str().unwrap().to_owned())
        .collect()
}

async fn settings(world: &World, cookie: &str) -> Value {
    let ws = world.workspace_id;
    let (s, v) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/workspaces/{ws}/recent-visits/settings"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

async fn put_settings(world: &World, cookie: &str, body: Value) -> (StatusCode, Value) {
    let ws = world.workspace_id;
    api(
        world,
        "PUT",
        cookie,
        &format!("/v1/workspaces/{ws}/recent-visits/settings"),
        Some(body),
    )
    .await
}

/// Makes the stored time of one visit older, so a test need not wait: the throttle and the retention are about time.
async fn age(world: &World, target: &str, interval: &str) {
    sqlx::query(&format!(
        "UPDATE penfii.recent_visits SET last_visited_at = now() - interval '{interval}' WHERE target_id = $1::uuid"
    ))
    .bind(target)
    .execute(&world.pool)
    .await
    .unwrap();
}

struct Seen {
    ticket: String,
    doc: String,
    channel: String,
    project: String,
}

async fn open_all(world: &World, cookie: &str) -> Seen {
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, "Visits").await;
    let (s, ticket) = make_ticket(world, &project, "rv-1", json!({"title": "Come back"})).await;
    assert_eq!(s, StatusCode::CREATED, "{ticket}");
    let ticket = ticket["id"].as_str().unwrap().to_owned();
    let doc = make_doc(world, &world.owner_cookie, ws, "Notes", json!({})).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let channel = channel(world, ws, "rv-room", "PUBLIC").await.to_string();
    for (kind, id) in [
        ("TICKET", &ticket),
        ("DOC", &doc),
        ("CONVERSATION", &channel),
        ("PROJECT", &project),
    ] {
        assert_eq!(visit(world, cookie, kind, id).await, StatusCode::NO_CONTENT);
        // The times of one test run apart so the order is the order of opening, whatever the clock's grain.
        sqlx::query("UPDATE penfii.recent_visits SET last_visited_at = last_visited_at - make_interval(secs => $2) WHERE target_id = $1::uuid")
            .bind(id)
            .bind(match kind { "TICKET" => 40.0_f64, "DOC" => 30.0, "CONVERSATION" => 20.0, _ => 10.0 })
            .execute(&world.pool)
            .await
            .unwrap();
    }
    Seen {
        ticket,
        doc,
        channel,
        project,
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn opening_each_kind_lists_newest_first_once_and_only_for_its_person(pool: PgPool) {
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let seen = open_all(world, &owner).await;

    // Newest first: the Project was opened last.
    let page = list(world, &owner, "").await;
    assert_eq!(
        targets(&page),
        vec![
            seen.project.clone(),
            seen.channel.clone(),
            seen.doc.clone(),
            seen.ticket.clone()
        ]
    );
    let by = |kind: &str| {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["kind"] == kind)
            .unwrap()
            .clone()
    };
    assert!(
        by("TICKET")["title"]
            .as_str()
            .unwrap()
            .ends_with("Come back")
    );
    assert_eq!(by("TICKET")["projectName"], "Visits");
    assert_eq!(by("DOC")["title"], "Notes");
    assert_eq!(by("CONVERSATION")["title"], "rv-room");
    assert_eq!(by("CONVERSATION")["conversationKind"], "CHANNEL");
    assert_eq!(by("PROJECT")["title"], "Visits");
    assert_eq!(by("TICKET")["archived"], false);

    // The same target again within a minute is the same row and not counted again; later it moves to the top, still one row.
    assert_eq!(
        visit(world, &owner, "TICKET", &seen.ticket).await,
        StatusCode::NO_CONTENT
    );
    let count: i32 = sqlx::query_scalar(
        "SELECT visit_count FROM penfii.recent_visits WHERE target_id = $1::uuid",
    )
    .bind(&seen.ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(count, 1);
    age(world, &seen.ticket, "5 minutes").await;
    assert_eq!(
        visit(world, &owner, "TICKET", &seen.ticket).await,
        StatusCode::NO_CONTENT
    );
    let page = list(world, &owner, "").await;
    assert_eq!(targets(&page)[0], seen.ticket);
    assert_eq!(targets(&page).len(), 4);

    // A filter by kind; an unknown kind is refused.
    let only = list(world, &owner, "?kind=CONVERSATION").await;
    assert_eq!(targets(&only), vec![seen.channel.clone()]);
    let (s, _) = api(
        world,
        "GET",
        &owner,
        &format!(
            "/v1/workspaces/{}/recent-visits?kind=MESSAGE",
            world.workspace_id
        ),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Another person's list holds none of it, and they cannot record what they cannot open.
    let other = viewer_cookie(world, world.workspace_id, "rv-other@penfii.test").await;
    assert!(targets(&list(world, &other, "").await).is_empty());
    assert_eq!(
        visit(world, &other, "TICKET", &seen.ticket).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        visit(world, &other, "PROJECT", &seen.project).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        visit(world, &other, "TICKET", &Uuid::new_v4().to_string()).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        visit(world, &other, "MESSAGE", &seen.ticket).await,
        StatusCode::BAD_REQUEST
    );
    assert!(targets(&list(world, &other, "").await).is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_can_no_longer_be_opened_is_hidden_and_shows_again_when_it_can(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let email = "rv-member@penfii.test";
    let member = viewer_cookie(world, ws, email).await;
    let (project, _) = new_project(world, ws, "Hidden").await;
    let (_, ticket) = make_ticket(world, &project, "rv-h", json!({"title": "Maybe"})).await;
    let ticket = ticket["id"].as_str().unwrap().to_owned();
    grant_project(world, &project, email, "VIEWER").await;
    assert_eq!(
        visit(world, &member, "TICKET", &ticket).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        visit(world, &member, "PROJECT", &project).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(targets(&list(world, &member, "").await).len(), 2);

    // The access goes: both are absent, the rows stay.
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id = $1::uuid")
        .bind(&project)
        .execute(&world.pool)
        .await
        .unwrap();
    assert!(targets(&list(world, &member, "").await).is_empty());
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.recent_visits WHERE kind IN ('TICKET','PROJECT')",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(kept, 2, "hiding is not deleting");
    // And the count the person sees leaves them out.
    assert_eq!(settings(world, &member).await["count"], 0);

    // The access comes back: they show again.
    grant_project(world, &project, email, "VIEWER").await;
    assert_eq!(targets(&list(world, &member, "").await).len(), 2);

    // Trash hides a Ticket, restoring shows it; archiving keeps it with the mark.
    sqlx::query("UPDATE penfii.tickets SET trashed_at = now() WHERE id = $1::uuid")
        .bind(&ticket)
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        targets(&list(world, &member, "").await),
        vec![project.clone()]
    );
    sqlx::query(
        "UPDATE penfii.tickets SET trashed_at = NULL, archived_at = now() WHERE id = $1::uuid",
    )
    .bind(&ticket)
    .execute(&world.pool)
    .await
    .unwrap();
    let page = list(world, &member, "?kind=TICKET").await;
    assert_eq!(targets(&page), vec![ticket.clone()]);
    assert_eq!(page["items"][0]["archived"], true);

    // A trashed Ticket cannot be recorded as opened.
    sqlx::query("UPDATE penfii.tickets SET trashed_at = now() WHERE id = $1::uuid")
        .bind(&ticket)
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        visit(world, &member, "TICKET", &ticket).await,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn removing_one_and_clearing_all_touch_only_the_callers_rows(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let seen = open_all(world, &owner).await;
    let other = viewer_cookie(world, ws, "rv-other2@penfii.test").await;
    let (s, _) = api(
        world,
        "POST",
        &other,
        "/v1/recent-visits",
        Some(json!({"kind": "CONVERSATION", "targetId": seen.channel})),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);

    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/workspaces/{ws}/recent-visits/TICKET/{}", seen.ticket),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    // Removing a row that is not there is not an error.
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/workspaces/{ws}/recent-visits/TICKET/{}", seen.ticket),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(targets(&list(world, &owner, "").await).len(), 3);
    assert_eq!(
        targets(&list(world, &other, "").await),
        vec![seen.channel.clone()]
    );

    // The Doc home's clear takes Docs only.
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/workspaces/{ws}/doc-views"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(targets(&list(world, &owner, "").await).len(), 2);

    let (s, v) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/workspaces/{ws}/recent-visits"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["removed"], 2);
    assert!(targets(&list(world, &owner, "").await).is_empty());
    assert_eq!(
        targets(&list(world, &other, "").await),
        vec![seen.channel.clone()],
        "another person's rows stay"
    );
    assert!(!seen.doc.is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn stopping_keeps_what_is_there_and_the_retention_removes_what_is_old(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let seen = open_all(world, &owner).await;

    let first = settings(world, &owner).await;
    assert_eq!(first["enabled"], true);
    assert_eq!(first["retentionDays"], 90);
    assert_eq!(first["count"], 4);
    assert_eq!(first["maxCount"], 500);

    // Stopping: nothing new is written, nothing is deleted; the Doc home says so.
    let (s, v) = put_settings(world, &owner, json!({"enabled": false})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["enabled"], false);
    assert_eq!(v["removed"], 0);
    age(world, &seen.ticket, "5 minutes").await;
    assert_eq!(
        visit(world, &owner, "TICKET", &seen.ticket).await,
        StatusCode::NO_CONTENT
    );
    let count: i32 = sqlx::query_scalar(
        "SELECT visit_count FROM penfii.recent_visits WHERE target_id = $1::uuid",
    )
    .bind(&seen.ticket)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(count, 1, "a stopped record writes nothing");
    assert_eq!(targets(&list(world, &owner, "").await).len(), 4);
    let (_, docs) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/recent"),
        None,
    )
    .await;
    assert_eq!(docs["recording"], false);
    // A target the person cannot open is still not found while recording is off.
    let other = viewer_cookie(world, ws, "rv-other3@penfii.test").await;
    let _ = put_settings(world, &other, json!({"enabled": false})).await;
    assert_eq!(
        visit(world, &other, "TICKET", &seen.ticket).await,
        StatusCode::NOT_FOUND
    );

    // Resuming.
    let (_, v) = put_settings(world, &owner, json!({"enabled": true})).await;
    assert_eq!(v["enabled"], true);
    let (_, docs) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/docs/recent"),
        None,
    )
    .await;
    assert_eq!(docs["recording"], true);

    // Retention: a visit older than the retention is not listed, even before anything removes it.
    age(world, &seen.ticket, "40 days").await;
    age(world, &seen.doc, "10 days").await;
    assert_eq!(
        targets(&list(world, &owner, "").await).len(),
        4,
        "90 days keeps all four"
    );
    // The preview counts what a shorter retention would remove, as the person sees it.
    let preview = |days: i32| {
        let owner = owner.clone();
        async move {
            let (s, v) = api(
                world,
                "GET",
                &owner,
                &format!("/v1/workspaces/{ws}/recent-visits/retention-preview?days={days}"),
                None,
            )
            .await;
            assert_eq!(s, StatusCode::OK, "{v}");
            v["count"].as_i64().unwrap()
        }
    };
    assert_eq!(preview(30).await, 1);
    assert_eq!(preview(7).await, 2);
    assert_eq!(preview(90).await, 0);
    let (s, _) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{ws}/recent-visits/retention-preview?days=60"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // Nothing was removed by asking.
    assert_eq!(targets(&list(world, &owner, "").await).len(), 4);

    // Shortening removes them now and for good; lengthening again brings nothing back.
    let (s, v) = put_settings(world, &owner, json!({"retentionDays": 30})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["removed"], 1);
    assert_eq!(v["count"], 3);
    let (_, v) = put_settings(world, &owner, json!({"retentionDays": 90})).await;
    assert_eq!(v["removed"], 0);
    assert_eq!(v["count"], 3);
    let (s, _) = put_settings(world, &owner, json!({"retentionDays": 365})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // The hourly sweep removes what is past each person's retention and what no longer exists.
    let (_, _) = put_settings(world, &owner, json!({"retentionDays": 7})).await;
    sqlx::query("INSERT INTO penfii.recent_visits(user_id,kind,target_id,workspace_id) VALUES($1,'TICKET',$2,$3)")
        .bind(world.owner_id).bind(Uuid::new_v4()).bind(ws).execute(&world.pool).await.unwrap();
    sqlx::query("UPDATE penfii.recent_visits SET last_visited_at = now() - interval '8 days' WHERE target_id = $1::uuid")
        .bind(&seen.channel).execute(&world.pool).await.unwrap();
    let removed = penfii_core::recent::sweep(&world.pool).await.unwrap();
    assert_eq!(
        removed, 2,
        "one past its retention, one whose target never existed"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_the_latest_five_hundred_rows_of_a_workspace_are_kept(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (project, _) = new_project(world, ws, "Cap").await;
    // 500 older rows of a Workspace, of Tickets that do not exist (the cap is about rows).
    sqlx::query(
        "INSERT INTO penfii.recent_visits(user_id,kind,target_id,workspace_id,last_visited_at)
         SELECT $1,'TICKET',gen_random_uuid(),$2, now() - make_interval(mins => g) FROM generate_series(1,500) g",
    )
    .bind(world.owner_id)
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        visit(world, &owner, "PROJECT", &project).await,
        StatusCode::NO_CONTENT
    );
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.recent_visits WHERE user_id = $1")
            .bind(world.owner_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(rows, 500);
    let oldest: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.recent_visits WHERE user_id = $1 AND last_visited_at < now() - interval '499 minutes 30 seconds'")
        .bind(world.owner_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(oldest, 0, "the oldest row went");
    assert_eq!(targets(&list(world, &owner, "").await), vec![project]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_is_filled_with_what_can_be_opened_and_continues_by_cursor(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let mut channels = Vec::new();
    for n in 0..5 {
        let id = channel(world, ws, &format!("rv-page-{n}"), "PUBLIC")
            .await
            .to_string();
        assert_eq!(
            visit(world, &owner, "CONVERSATION", &id).await,
            StatusCode::NO_CONTENT
        );
        age(world, &id, &format!("{} minutes", (5 - n) * 2)).await;
        channels.push(id);
    }
    // Rows whose target is gone sit between them and take no place on a page.
    sqlx::query("INSERT INTO penfii.recent_visits(user_id,kind,target_id,workspace_id,last_visited_at) VALUES($1,'DOC',gen_random_uuid(),$2, now() - interval '5 minutes'), ($1,'DOC',gen_random_uuid(),$2, now() - interval '7 minutes')")
        .bind(world.owner_id).bind(ws).execute(&world.pool).await.unwrap();
    let first = list(world, &owner, "?limit=2").await;
    assert_eq!(
        targets(&first),
        vec![channels[4].clone(), channels[3].clone()]
    );
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let second = list(world, &owner, &format!("?limit=2&cursor={cursor}")).await;
    assert_eq!(
        targets(&second),
        vec![channels[2].clone(), channels[1].clone()]
    );
    let third = list(
        world,
        &owner,
        &format!("?limit=2&cursor={}", second["nextCursor"].as_str().unwrap()),
    )
    .await;
    assert_eq!(targets(&third), vec![channels[0].clone()]);
    assert!(third["nextCursor"].is_null());
}

/// A Project with a Ticket, a Doc of the Project, a channel of the Project, and the person's visit to each and to the Project.
struct Place {
    project: String,
    ticket: String,
    doc: String,
    channel: String,
}

async fn project_place(world: &World, cookie: &str, name: &str) -> Place {
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, name).await;
    let (s, ticket) = make_ticket(
        world,
        &project,
        &format!("rv-p-{name}"),
        json!({"title": "Inside"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{ticket}");
    let ticket = ticket["id"].as_str().unwrap().to_owned();
    let doc = make_doc(
        world,
        &world.owner_cookie,
        ws,
        "Inside page",
        json!({"projectId": project}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (s, channel) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/channels"),
        Some(json!({"name": format!("{name}-room").to_lowercase().replace(' ', "-"), "visibility": "PUBLIC", "teamId": null, "projectId": project})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{channel}");
    let channel = channel["id"].as_str().unwrap().to_owned();
    for (kind, id) in [
        ("TICKET", &ticket),
        ("DOC", &doc),
        ("CONVERSATION", &channel),
        ("PROJECT", &project),
    ] {
        assert_eq!(visit(world, cookie, kind, id).await, StatusCode::NO_CONTENT);
    }
    Place {
        project,
        ticket,
        doc,
        channel,
    }
}

async fn command(world: &World, kind: &str, id: &str, word: &str) {
    let (s, v) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/{kind}/{id}/commands/{word}"),
        None,
    )
    .await;
    assert!(s.is_success(), "{word} {kind} {id}: {s} {v}");
}

async fn stored(world: &World) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.recent_visits")
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_project_takes_everything_in_it_out_of_the_list_and_a_restore_brings_it_back(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let cookie = world.owner_cookie.clone();
    let other = project_place(world, &cookie, "Other").await;
    let place = project_place(world, &cookie, "Closing").await;
    assert_eq!(targets(&list(world, &cookie, "").await).len(), 8);
    assert_eq!(stored(world).await, 8);

    command(world, "projects", &place.project, "trash").await;
    // Nothing of the trashed Project is listed, counted or openable; the other Project's four stay; the rows stay too.
    let page = list(world, &cookie, "").await;
    let shown = targets(&page);
    assert_eq!(shown.len(), 4, "{page}");
    for id in [&place.project, &place.ticket, &place.doc, &place.channel] {
        assert!(!shown.contains(id), "{id} is still listed");
    }
    for kind in ["TICKET", "DOC", "CONVERSATION", "PROJECT"] {
        assert_eq!(
            targets(&list(world, &cookie, &format!("?kind={kind}")).await).len(),
            1,
            "{kind}"
        );
    }
    assert_eq!(settings(world, &cookie).await["count"], 4);
    assert_eq!(stored(world).await, 8, "hiding is not deleting");
    for (kind, id) in [
        ("TICKET", &place.ticket),
        ("DOC", &place.doc),
        ("CONVERSATION", &place.channel),
        ("PROJECT", &place.project),
    ] {
        assert_eq!(
            visit(world, &cookie, kind, id).await,
            StatusCode::NOT_FOUND,
            "{kind} of a trashed Project"
        );
    }
    // The hourly sweep does not take a hidden row either.
    penfii_core::recent::sweep(&world.pool).await.unwrap();
    assert_eq!(stored(world).await, 8);

    command(world, "projects", &place.project, "restore-from-trash").await;
    let shown = targets(&list(world, &cookie, "").await);
    assert_eq!(shown.len(), 8);
    for id in [&place.project, &place.ticket, &place.doc, &place.channel] {
        assert!(shown.contains(id), "{id} did not come back");
    }
    assert_eq!(settings(world, &cookie).await["count"], 8);
    assert_eq!(
        visit(world, &cookie, "TICKET", &place.ticket).await,
        StatusCode::NO_CONTENT
    );
    // The other Project was never touched.
    assert!(shown.contains(&other.project));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_channel_is_hidden_alone_and_comes_back(pool: PgPool) {
    let world = &World::new(pool).await;
    let cookie = world.owner_cookie.clone();
    let place = project_place(world, &cookie, "Rooms").await;
    command(world, "channels", &place.channel, "trash").await;
    let shown = targets(&list(world, &cookie, "").await);
    assert!(!shown.contains(&place.channel));
    assert!(
        shown.contains(&place.project)
            && shown.contains(&place.ticket)
            && shown.contains(&place.doc)
    );
    assert_eq!(
        visit(world, &cookie, "CONVERSATION", &place.channel).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(stored(world).await, 4);
    command(world, "channels", &place.channel, "restore-from-trash").await;
    assert!(targets(&list(world, &cookie, "").await).contains(&place.channel));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_project_keeps_its_places_in_the_list_marked_archived_and_they_still_open(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let cookie = world.owner_cookie.clone();
    let place = project_place(world, &cookie, "Old").await;
    let outside = make_doc(world, &cookie, world.workspace_id, "Open page", json!({})).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        visit(world, &cookie, "DOC", &outside).await,
        StatusCode::NO_CONTENT
    );
    command(world, "projects", &place.project, "archive").await;
    let page = list(world, &cookie, "").await;
    assert_eq!(targets(&page).len(), 5, "{page}");
    for item in page["items"].as_array().unwrap() {
        let inside = item["targetId"] != outside;
        assert_eq!(
            item["archived"], inside,
            "archived mark of {} {}",
            item["kind"], item["title"]
        );
    }
    // A read-only place still opens, and is still counted.
    for (kind, id) in [
        ("TICKET", &place.ticket),
        ("DOC", &place.doc),
        ("CONVERSATION", &place.channel),
        ("PROJECT", &place.project),
    ] {
        age(world, id, "2 minutes").await;
        assert_eq!(
            visit(world, &cookie, kind, id).await,
            StatusCode::NO_CONTENT,
            "{kind}"
        );
    }
    assert_eq!(settings(world, &cookie).await["count"], 5);
    // Unarchiving removes the mark.
    command(world, "projects", &place.project, "unarchive").await;
    let page = list(world, &cookie, "").await;
    assert!(
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["archived"] == false)
    );
    // A channel archived by itself is marked on its own, nothing else is.
    command(world, "channels", &place.channel, "archive").await;
    let page = list(world, &cookie, "").await;
    for item in page["items"].as_array().unwrap() {
        assert_eq!(
            item["archived"],
            item["targetId"] == place.channel.as_str(),
            "{item}"
        );
    }
}

/// Only a new row can push the list past its length: a revisit runs no DELETE (PFI-287).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revisit_prunes_nothing(pool: PgPool) {
    let world = &World::new(pool).await;
    let cookie = world.owner_cookie.clone();
    let channel = channel(world, world.workspace_id, "rv-prune", "PUBLIC")
        .await
        .to_string();
    sqlx::raw_sql(
        "CREATE TABLE public.qa_prunes (at timestamptz DEFAULT now());
         CREATE FUNCTION public.qa_prune() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO public.qa_prunes DEFAULT VALUES; RETURN NULL; END $$;
         CREATE TRIGGER qa_prune AFTER DELETE ON penfii.recent_visits
             FOR EACH STATEMENT EXECUTE FUNCTION public.qa_prune();",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    let prunes = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM public.qa_prunes")
            .fetch_one(&world.pool)
            .await
            .unwrap()
    };
    assert_eq!(
        visit(world, &cookie, "CONVERSATION", &channel).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(prunes().await, 1, "a new row");
    age(world, &channel, "2 minutes").await;
    assert_eq!(
        visit(world, &cookie, "CONVERSATION", &channel).await,
        StatusCode::NO_CONTENT
    );
    let count: i32 = sqlx::query_scalar("SELECT visit_count FROM penfii.recent_visits")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(count, 2, "the revisit was recorded");
    assert_eq!(prunes().await, 1, "and pruned nothing");
}
