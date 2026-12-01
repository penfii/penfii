//! The archive and the trash a page at a time: every visible row reachable past the old 500 cap, in each sort,
//! without repeats; counts that are the reader's whole allowed list; a private channel filtered out before the
//! page is cut; a bounded number of SQL statements per page; and the refusals.

use super::{World, call, get_as, grant, make_ticket, new_project, user_id_of, viewer_cookie};
use crate::common::clone_archived;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashSet;
use uuid::Uuid;

async fn counted(world: &World, cookie: &str, path: &str) -> (StatusCode, Value, usize) {
    let ((status, body), seen) = crate::common::count_statements(get_as(world, cookie, path)).await;
    assert!(seen > 0, "no statement of {path} was seen");
    (status, body, seen)
}

/// Every page from the first, following `nextCursor`, as (ids in order, number of pages).
async fn walk(world: &World, cookie: &str, base: &str) -> (Vec<String>, usize, Value) {
    let mut ids = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    let mut first = Value::Null;
    loop {
        let path = match &cursor {
            None => base.to_owned(),
            Some(cursor) => format!("{base}&cursor={cursor}"),
        };
        let (status, page) = get_as(world, cookie, &path).await;
        assert_eq!(status, StatusCode::OK, "{path}: {page}");
        if pages == 0 {
            first = page.clone();
        }
        pages += 1;
        ids.extend(
            page["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["id"].as_str().unwrap().to_owned()),
        );
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
        assert!(pages < 100, "the pages never end");
    }
    (ids, pages, first)
}

fn key_number(key: &str) -> i64 {
    key.rsplit('-').next().unwrap().parse().unwrap()
}

async fn private_project_channel(world: &World, project_id: &str) -> Uuid {
    let (_, space) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{}/space", world.workspace_id),
    )
    .await;
    let channel = space["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["projectId"] == project_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/channels/{channel}"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"visibility": "PRIVATE"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    channel.parse().unwrap()
}

async fn archived_ticket(world: &World, project_id: &str, key: &str, body: Value) -> String {
    let (status, created) = make_ticket(world, project_id, key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap().to_owned();
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{id}/commands/archive"),
        Some(&world.owner_cookie),
        Some(&format!("{key}-archive")),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    id
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_archive_pages_through_every_ticket_the_reader_may_see_and_counts_them_all(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project_id, _) = new_project(world, world.workspace_id, "Long archive").await;
    let owner = world.owner_cookie.clone();
    let channel = private_project_channel(world, &project_id).await;
    // A Project editor who is not in the private channel.
    let member = viewer_cookie(world, world.workspace_id, "archive-reader@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "archive-reader@penfii.test").await,
        "EDITOR",
    )
    .await;

    // Titles with the characters ILIKE treats specially, to search for literally.
    let percent = archived_ticket(
        world,
        &project_id,
        "pct",
        json!({"title": "Rollout 100%_done", "hierarchyKind": "TASK"}),
    )
    .await;
    let template = archived_ticket(
        world,
        &project_id,
        "tmpl",
        json!({"title": "Template", "hierarchyKind": "TASK"}),
    )
    .await;
    let now = chrono::Utc::now();
    // 100 older Tickets anyone in the Project sees, then 520 newer ones in the private channel: the newest 500
    // are all hidden from the member, the old list cut them off before checking the channel.
    let open = clone_archived(
        &world.pool,
        template.parse().unwrap(),
        100,
        10_000,
        "open",
        None,
        now - chrono::Duration::days(30),
    )
    .await;
    let hidden = clone_archived(
        &world.pool,
        template.parse().unwrap(),
        520,
        20_000,
        "secret",
        Some(channel),
        now,
    )
    .await;
    let everyone: HashSet<String> = open
        .iter()
        .map(Uuid::to_string)
        .chain([percent.clone(), template.clone()])
        .collect();
    let all: HashSet<String> = everyone
        .iter()
        .cloned()
        .chain(hidden.iter().map(Uuid::to_string))
        .collect();
    assert_eq!(all.len(), 622);

    let archive = format!("/v1/projects/{project_id}/archive");

    // A call without parameters gets what it got before: the newest 500, newest first, and now a way on.
    let (status, first) = get_as(world, &owner, &archive).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["items"].as_array().unwrap().len(), 500);
    assert_eq!(first["total"], 622);
    assert_eq!(first["matched"], 622);
    assert!(first["nextCursor"].is_string());

    // Every sort reaches every row once, in order, page by page.
    for sort in ["recent", "oldest", "key"] {
        let (ids, pages, page) =
            walk(world, &owner, &format!("{archive}?sort={sort}&limit=97")).await;
        assert_eq!(pages, 7, "{sort}");
        assert_eq!(ids.len(), 622, "{sort}: a row is missing or repeated");
        assert_eq!(ids.iter().cloned().collect::<HashSet<_>>(), all, "{sort}");
        assert_eq!(page["total"], 622);
    }
    // The order of each sort, including the ties (two rows share each archive time) and keys by number.
    let (ids, _, _) = walk(world, &owner, &format!("{archive}?sort=key&limit=500")).await;
    let (_, full) = get_as(world, &owner, &format!("{archive}?sort=key&limit=500")).await;
    let keys: Vec<i64> = full["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| key_number(item["key"].as_str().unwrap()))
        .collect();
    assert!(keys.windows(2).all(|pair| pair[0] < pair[1]), "{keys:?}");
    assert_eq!(ids.len(), 622);
    for (sort, newest_first) in [("recent", true), ("oldest", false)] {
        let mut times = Vec::new();
        let mut cursor = String::new();
        loop {
            let (_, page) = get_as(
                world,
                &owner,
                &format!("{archive}?sort={sort}&limit=150{cursor}"),
            )
            .await;
            for item in page["items"].as_array().unwrap() {
                times.push((
                    item["archivedAt"].as_str().unwrap().to_owned(),
                    item["id"].as_str().unwrap().to_owned(),
                ));
            }
            match page["nextCursor"].as_str() {
                Some(next) => cursor = format!("&cursor={next}"),
                None => break,
            }
        }
        let parsed: Vec<(chrono::DateTime<chrono::Utc>, Uuid)> = times
            .iter()
            .map(|(at, id)| (at.parse().unwrap(), id.parse().unwrap()))
            .collect();
        let mut sorted = parsed.clone();
        sorted.sort();
        if newest_first {
            sorted.reverse();
        }
        assert_eq!(parsed, sorted, "{sort}");
    }

    // The member: the 520 private ones are left out before the page is cut, so the old ones come first and
    // nothing about the hidden ones shows, not even in a count.
    let (status, page) = get_as(world, &member, &archive).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["total"], 102);
    assert_eq!(page["matched"], 102);
    assert!(page["nextCursor"].is_null());
    let seen: HashSet<String> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(seen, everyone);
    assert!(!page.to_string().contains("secret"));
    let (_, search) = get_as(world, &member, &format!("{archive}?q=secret")).await;
    assert_eq!(search["matched"], 0);
    assert_eq!(search["total"], 102);
    assert!(search["items"].as_array().unwrap().is_empty());
    let (ids, pages, _) = walk(world, &member, &format!("{archive}?sort=key&limit=10")).await;
    assert_eq!(pages, 11);
    assert_eq!(ids.into_iter().collect::<HashSet<_>>(), everyone);

    // The list answers like the Ticket itself: listed exactly when the Ticket can be opened.
    for id in open
        .iter()
        .step_by(25)
        .chain(hidden.iter().step_by(65))
        .map(Uuid::to_string)
    {
        for (cookie, listed) in [(&owner, &all), (&member, &everyone)] {
            let (status, _) = get_as(world, cookie, &format!("/v1/tickets/{id}")).await;
            assert_eq!(status == StatusCode::OK, listed.contains(&id), "{id}");
        }
    }

    // Search over the whole list, not a loaded part: the oldest open Ticket is found by its title or its key.
    let oldest_open = "Archived 0100 open";
    let (_, found) = get_as(world, &member, &format!("{archive}?q=0100%20OPEN")).await;
    assert_eq!(found["matched"], 1, "{found}");
    assert_eq!(found["items"][0]["title"], oldest_open);
    let (_, by_key) = get_as(world, &owner, &format!("{archive}?q=-10100")).await;
    assert_eq!(by_key["matched"], 1, "{by_key}");
    // `%` and `_` are taken literally.
    let (_, literal) = get_as(world, &owner, &format!("{archive}?q=%25_d")).await;
    assert_eq!(literal["matched"], 1, "{literal}");
    assert_eq!(literal["items"][0]["id"], percent.as_str());
    let (_, underscore) = get_as(world, &owner, &format!("{archive}?q=_")).await;
    assert_eq!(underscore["matched"], 1, "{underscore}");
    // Kind: every third open copy is an Epic; the total stays the whole list.
    let (_, epics) = get_as(world, &member, &format!("{archive}?kind=EPIC&limit=5")).await;
    assert_eq!(epics["matched"], 33);
    assert_eq!(epics["total"], 102);
    assert!(
        epics["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["hierarchyKind"] == "EPIC")
    );

    // A page costs the same few statements whether it holds 5 rows or 500, and however many rows are hidden.
    let (_, small, few) = counted(world, &member, &format!("{archive}?limit=5")).await;
    let (_, large, many) = counted(world, &owner, &format!("{archive}?limit=500")).await;
    assert_eq!(small["items"].as_array().unwrap().len(), 5);
    assert_eq!(large["items"].as_array().unwrap().len(), 500);
    assert!(few > 0 && few <= 12, "{few} statements for a page");
    assert_eq!(few, many, "statements grow with the rows: {few} vs {many}");
    eprintln!("statements per archive request: 5 rows = {few}, 500 rows = {many}");

    // Refusals: a cursor that is not one (the old MCP offsets included), a cursor of another sort, an unknown
    // sort or kind, a limit out of range.
    let (_, recent) = get_as(world, &owner, &format!("{archive}?limit=3")).await;
    let recent_cursor = recent["nextCursor"].as_str().unwrap().to_owned();
    for query in [
        "cursor=20".to_owned(),
        "cursor=zz".to_owned(),
        format!("cursor={}", hex_of("[\"recent\",\"x\",\"y\"]")),
        format!("sort=key&cursor={recent_cursor}"),
        "sort=newest".to_owned(),
        "kind=BUG".to_owned(),
        "limit=0".to_owned(),
        "limit=501".to_owned(),
        "archived=maybe".to_owned(),
    ] {
        let (status, body) = get_as(world, &owner, &format!("{archive}?{query}")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}: {body}");
    }
    // Someone outside the Project does not learn it exists.
    let outsider = viewer_cookie(world, world.workspace_id, "archive-outsider@penfii.test").await;
    let (status, _) = get_as(world, &outsider, &archive).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

fn hex_of(text: &str) -> String {
    text.bytes().map(|b| format!("{b:02x}")).collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_trash_pages_through_everything_for_its_admin_and_no_one_else(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project_id, _) = new_project(world, world.workspace_id, "Long trash").await;
    let owner = world.owner_cookie.clone();
    let template = archived_ticket(
        world,
        &project_id,
        "trash-tmpl",
        json!({"title": "Template", "hierarchyKind": "TASK"}),
    )
    .await;
    let now = chrono::Utc::now();
    let archived = clone_archived(
        &world.pool,
        template.parse().unwrap(),
        260,
        10_000,
        "was-archived",
        None,
        now,
    )
    .await;
    let plain = clone_archived(
        &world.pool,
        template.parse().unwrap(),
        300,
        20_000,
        "plain",
        None,
        now,
    )
    .await;
    // Move all of them to the trash; the second batch was never archived.
    sqlx::query(
        "UPDATE penfii.tickets SET trashed_at = archived_at + interval '1 day' WHERE id = ANY($1)",
    )
    .bind(&archived)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE penfii.tickets SET trashed_at = archived_at + interval '2 days', archived_at = NULL WHERE id = ANY($1)")
        .bind(&plain)
        .execute(&world.pool)
        .await
        .unwrap();
    let trash = format!("/v1/projects/{project_id}/trash");
    let (status, first) = get_as(world, &owner, &trash).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["items"].as_array().unwrap().len(), 500);
    assert_eq!(first["total"], 560);
    for sort in ["recent", "purge", "key"] {
        let (ids, _, _) = walk(world, &owner, &format!("{trash}?sort={sort}&limit=120")).await;
        assert_eq!(ids.len(), 560, "{sort}");
        assert_eq!(ids.iter().collect::<HashSet<_>>().len(), 560, "{sort}");
    }
    let (ids, _, page) = walk(world, &owner, &format!("{trash}?archived=true&limit=100")).await;
    assert_eq!(page["matched"], 260);
    assert_eq!(page["total"], 560);
    let expected: HashSet<String> = archived.iter().map(Uuid::to_string).collect();
    assert_eq!(ids.into_iter().collect::<HashSet<_>>(), expected);
    let (_, rest) = get_as(world, &owner, &format!("{trash}?archived=false&limit=1")).await;
    assert_eq!(rest["matched"], 300);
    let (_, found) = get_as(world, &owner, &format!("{trash}?q=0001%20plain")).await;
    assert_eq!(found["matched"], 1);
    for query in ["cursor=20", "sort=oldest", "limit=0"] {
        let (status, body) = get_as(world, &owner, &format!("{trash}?{query}")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}: {body}");
    }
    // An editor is not the trash's admin.
    let editor = viewer_cookie(world, world.workspace_id, "trash-editor@penfii.test").await;
    grant(
        world,
        &project_id,
        user_id_of(world, "trash-editor@penfii.test").await,
        "EDITOR",
    )
    .await;
    let (status, _) = get_as(world, &editor, &trash).await;
    assert_ne!(status, StatusCode::OK);
}
