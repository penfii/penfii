//! The doc home (PFI-078..080): my own recent activity, the Workspace's doc activity, counts and key docs.

use super::docs::{api, make_doc};
use super::inbox::member;
use super::{World, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

async fn project(world: &World, ws: Uuid, name: &str) -> Uuid {
    let (s, v) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v["id"].as_str().unwrap().parse().unwrap()
}

async fn grant(world: &World, project: Uuid, user: Uuid, role: &str) {
    sqlx::query("INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1,$2,$3)")
        .bind(project)
        .bind(user)
        .bind(role)
        .execute(&world.pool)
        .await
        .unwrap();
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_owned()
}

async fn get(world: &World, cookie: &str, path: &str) -> Value {
    let (s, v) = api(world, "GET", cookie, path, None).await;
    assert_eq!(s, StatusCode::OK, "{path} {v}");
    v
}

fn doc_ids(list: &Value) -> Vec<String> {
    list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["docId"].as_str().unwrap().to_owned())
        .collect()
}

async fn view(world: &World, cookie: &str, page: &str) -> StatusCode {
    api(
        world,
        "POST",
        cookie,
        &format!("/v1/docs/{page}/view"),
        None,
    )
    .await
    .0
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn my_recent_docs_hold_only_my_real_activity_and_only_pages_i_can_read_now(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-recent-{}", Uuid::new_v4())).await;
    let (_, alice) = member(world, ws, "alice").await;
    let (_, bob) = member(world, ws, "bob").await;
    let mine = make_doc(world, &alice, ws, "Alice made", json!({})).await;
    let theirs = make_doc(world, &bob, ws, "Bob made", json!({})).await;
    let secret = make_doc(
        world,
        &bob,
        ws,
        "Secret",
        json!({"visibility": "RESTRICTED"}),
    )
    .await;
    let base = format!("/v1/workspaces/{ws}/docs/recent");

    // Alice made one page: that is an edit of hers. Nothing she did not do is in her list.
    let list = get(world, &alice, &base).await;
    assert_eq!(doc_ids(&list), vec![id(&mine)]);
    assert_eq!(list["items"][0]["kinds"][0]["kind"], "EDITED");

    // Opening: a page she cannot read is not found and records nothing.
    assert_eq!(
        view(world, &alice, &id(&secret)).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        view(world, &alice, &id(&theirs)).await,
        StatusCode::NO_CONTENT
    );
    let before: Value = api(
        world,
        "GET",
        &alice,
        &format!("/v1/docs/{}", id(&theirs)),
        None,
    )
    .await
    .1;
    let list = get(world, &alice, &base).await;
    assert_eq!(doc_ids(&list)[0], id(&theirs));
    assert_eq!(list["items"][0]["kinds"][0]["kind"], "VIEWED");
    // The page itself did not change by being opened.
    assert_eq!(before["revisionNo"], 1);
    assert_eq!(
        before["updatedAt"],
        api(
            world,
            "GET",
            &bob,
            &format!("/v1/docs/{}", id(&theirs)),
            None
        )
        .await
        .1["updatedAt"]
    );
    // A second open within a minute is not counted again.
    assert_eq!(
        view(world, &alice, &id(&theirs)).await,
        StatusCode::NO_CONTENT
    );
    let count: i32 = sqlx::query_scalar(
        "SELECT visit_count FROM penfii.recent_visits WHERE kind='DOC' AND target_id=$1",
    )
    .bind(id(&theirs).parse::<Uuid>().unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(count, 1);

    // Bob's list has his pages, never Alice's opening of one.
    let bobs = get(world, &bob, &base).await;
    assert!(!doc_ids(&bobs).contains(&id(&mine)));
    assert!(bobs["items"].as_array().unwrap().iter().all(|i| {
        i["kinds"]
            .as_array()
            .unwrap()
            .iter()
            .all(|k| k["kind"] != "VIEWED")
    }));

    // A comment of hers adds COMMENTED to that page.
    let (s, _) = api(
        world,
        "POST",
        &alice,
        &format!("/v1/docs/{}/comments", id(&theirs)),
        Some(json!({"bodyMd": "hi"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let list = get(world, &alice, &base).await;
    let kinds: Vec<&str> = list["items"][0]["kinds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["kind"].as_str().unwrap())
        .collect();
    assert!(
        kinds.contains(&"VIEWED") && kinds.contains(&"COMMENTED"),
        "{kinds:?}"
    );
    // The kind filter narrows it.
    let only = get(world, &alice, &format!("{base}?kind=EDITED")).await;
    assert_eq!(doc_ids(&only), vec![id(&mine)]);

    // Losing access removes the row at once; deleting the page too.
    sqlx::query("UPDATE penfii.doc_pages SET visibility='RESTRICTED' WHERE id=$1")
        .bind(id(&theirs).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    assert!(!doc_ids(&get(world, &alice, &base).await).contains(&id(&theirs)));
    let (s, _) = api(
        world,
        "DELETE",
        &alice,
        &format!("/v1/docs/{}", id(&mine)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(
        get(world, &alice, &base).await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Removing my record of opening changes nothing else.
    sqlx::query("UPDATE penfii.doc_pages SET visibility='WORKSPACE' WHERE id=$1")
        .bind(id(&theirs).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (s, _) = api(
        world,
        "DELETE",
        &alice,
        &format!("/v1/docs/{}/view", id(&theirs)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let after = get(world, &alice, &base).await;
    let kinds: Vec<&str> = after["items"][0]["kinds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, vec!["COMMENTED"]);
    let (s, _) = api(
        world,
        "DELETE",
        &alice,
        &format!("/v1/workspaces/{ws}/doc-views"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn my_view_history_is_kept_short_and_pages_by_cursor(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-keep-{}", Uuid::new_v4())).await;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let (_, bob) = member(world, ws, "bob").await;
    let mut pages = Vec::new();
    for n in 0..4 {
        pages.push(id(&make_doc(
            world,
            &bob,
            ws,
            &format!("Page {n}"),
            json!({}),
        )
        .await));
    }
    for (n, page) in pages.iter().enumerate() {
        sqlx::query("INSERT INTO penfii.recent_visits(user_id,kind,target_id,workspace_id,last_visited_at) VALUES($1,'DOC',$2,$3, now() - make_interval(mins => $4))")
            .bind(alice_id).bind(page.parse::<Uuid>().unwrap()).bind(ws).bind(n as i32 * 10).execute(&world.pool).await.unwrap();
    }
    // Rows older than the limit go on the next write.
    sqlx::query(
        "UPDATE penfii.recent_visits SET last_visited_at = now() - interval '200 days' WHERE kind='DOC' AND target_id=$1",
    )
    .bind(pages[3].parse::<Uuid>().unwrap())
    .execute(&world.pool)
    .await
    .unwrap();
    let fresh = id(&make_doc(world, &bob, ws, "Fresh", json!({})).await);
    assert_eq!(view(world, &alice, &fresh).await, StatusCode::NO_CONTENT);
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.recent_visits WHERE user_id=$1")
            .bind(alice_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(left, 4);
    // Pages by cursor, newest first, with no repeat and none lost.
    let base = format!("/v1/workspaces/{ws}/docs/recent?kind=VIEWED&limit=2");
    let first = get(world, &alice, &base).await;
    assert_eq!(doc_ids(&first).len(), 2);
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let second = get(world, &alice, &format!("{base}&cursor={cursor}")).await;
    let mut all = doc_ids(&first);
    all.extend(doc_ids(&second));
    assert_eq!(
        all,
        vec![
            fresh.clone(),
            pages[0].clone(),
            pages[1].clone(),
            pages[2].clone()
        ][..all.len()]
            .to_vec()
    );
    assert_eq!(all.len(), 4);
    assert_eq!(second["nextCursor"], Value::Null);
    let (s, _) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/workspaces/{ws}/docs/recent?cursor=nope"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

async fn event(
    world: &World,
    ws: Uuid,
    page: &str,
    kind: &str,
    actor: Uuid,
    facts: Value,
    minutes_ago: i32,
) {
    sqlx::query("INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,actor_user_id,command_id,facts,occurred_at)
                 VALUES($1,$2,'DOC',$3,$4,'USER',$5,$6,$7, now() - make_interval(mins => $8))")
        .bind(Uuid::new_v4()).bind(ws).bind(page.parse::<Uuid>().unwrap()).bind(kind).bind(actor).bind(Uuid::new_v4()).bind(facts).bind(minutes_ago)
        .execute(&world.pool).await.unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_activity_feed_shows_real_changes_grouped_and_only_what_the_reader_may_read_now(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-feed-{}", Uuid::new_v4())).await;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let (bob_id, bob) = member(world, ws, "bob").await;
    let open = make_doc(world, &alice, ws, "Open page", json!({})).await;
    let secret = make_doc(
        world,
        &alice,
        ws,
        "Secret page",
        json!({"visibility": "RESTRICTED"}),
    )
    .await;
    // Collaborative autosaves by Alice: three within 30 minutes, then one an hour before them.
    for m in [5, 12, 20, 120] {
        event(
            world,
            ws,
            &id(&open),
            "doc.updated",
            alice_id,
            json!({"source": "materialize", "editorIds": [alice_id]}),
            m,
        )
        .await;
    }
    // Changes that are not content edits never show.
    for source in ["title", "project"] {
        event(
            world,
            ws,
            &id(&open),
            "doc.updated",
            alice_id,
            json!({"source": source, "editorIds": [alice_id]}),
            1,
        )
        .await;
    }
    event(
        world,
        ws,
        &id(&open),
        "doc.layout_changed",
        alice_id,
        json!({"fullWidth": true}),
        1,
    )
    .await;
    event(
        world,
        ws,
        &id(&open),
        "doc.visibility_changed",
        alice_id,
        json!({}),
        1,
    )
    .await;
    event(world, ws, &id(&open), "doc.moved", alice_id, json!({}), 1).await;
    // A comment of Bob's (the real endpoint) and a version of Alice's.
    let (s, c) = api(
        world,
        "POST",
        &bob,
        &format!("/v1/docs/{}/comments", id(&open)),
        Some(json!({"bodyMd": "secret words"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{c}");
    let (s, v) = api(
        world,
        "POST",
        &alice,
        &format!("/v1/docs/{}/versions", id(&open)),
        Some(json!({"expectedRevisionNo": 1})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    let feed = get(world, &bob, &format!("/v1/workspaces/{ws}/docs/activity")).await;
    let items = feed["items"].as_array().unwrap();
    let kinds: Vec<(&str, i64)> = items
        .iter()
        .map(|i| (i["kind"].as_str().unwrap(), i["count"].as_i64().unwrap()))
        .collect();
    // Newest first: version, comment, then the grouped edits (3), the lone older edit, and the creation.
    assert!(kinds.contains(&("EDITED", 3)), "{kinds:?}");
    assert_eq!(
        kinds.iter().filter(|(k, _)| *k == "EDITED").count(),
        2,
        "{kinds:?}"
    );
    assert!(
        kinds.contains(&("VERSION", 1))
            && kinds.contains(&("COMMENTED", 1))
            && kinds.contains(&("CREATED", 1)),
        "{kinds:?}"
    );
    assert!(
        !feed.to_string().contains("secret words"),
        "a comment's text is never in the feed"
    );
    assert!(
        !feed.to_string().contains(&id(&secret)),
        "a page Bob cannot read is not in it"
    );
    assert!(!feed.to_string().contains("Secret page"));
    // Alice (a manager of the restricted page) sees its creation.
    let hers = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/docs/activity?kind=CREATED"),
    )
    .await;
    assert!(doc_ids(&hers).contains(&id(&secret)));
    // The actor's name is shown; kinds filter.
    assert!(items.iter().any(|i| i["actorId"] == json!(alice_id)));
    let only = get(
        world,
        &bob,
        &format!("/v1/workspaces/{ws}/docs/activity?kind=COMMENTED"),
    )
    .await;
    assert_eq!(only["items"].as_array().unwrap().len(), 1);
    assert_eq!(only["items"][0]["actorId"], json!(bob_id));
    // Deleting the comment removes its row; losing read access removes the page's rows.
    let comment = c["id"].as_str().unwrap();
    let (s, _) = api(
        world,
        "DELETE",
        &bob,
        &format!("/v1/docs/{}/comments/{comment}", id(&open)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(
        get(
            world,
            &bob,
            &format!("/v1/workspaces/{ws}/docs/activity?kind=COMMENTED")
        )
        .await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    sqlx::query("UPDATE penfii.doc_pages SET visibility='RESTRICTED' WHERE id=$1")
        .bind(id(&open).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.doc_page_participants WHERE page_id=$1 AND user_id=$2")
        .bind(id(&open).parse::<Uuid>().unwrap())
        .bind(bob_id)
        .execute(&world.pool)
        .await
        .unwrap();
    assert!(
        get(world, &bob, &format!("/v1/workspaces/{ws}/docs/activity")).await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Pages by cursor with nothing repeated.
    let one = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/docs/activity?limit=1"),
    )
    .await;
    let next = one["nextCursor"].as_str().unwrap();
    let two = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/docs/activity?limit=1&cursor={next}"),
    )
    .await;
    assert_ne!(one["items"][0]["at"], two["items"][0]["at"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_feed_and_home_follow_the_project_scope_and_count_only_what_the_person_may_read(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-scope-{}", Uuid::new_v4())).await;
    let (a_id, alice) = member(world, ws, "alice").await;
    let p1 = project(world, ws, "Home One").await;
    let p2 = project(world, ws, "Home Two").await;
    grant(world, p1, a_id, "EDITOR").await;
    let owner = world.owner_cookie.clone();
    let one = make_doc(world, &owner, ws, "In one", json!({"projectId": p1})).await;
    let _hidden = make_doc(
        world,
        &owner,
        ws,
        "Hidden in one",
        json!({"projectId": p1, "visibility": "RESTRICTED"}),
    )
    .await;
    let _two = make_doc(world, &owner, ws, "In two", json!({"projectId": p2})).await;
    let _loose = make_doc(world, &owner, ws, "In none", json!({})).await;

    let home = get(world, &alice, &format!("/v1/workspaces/{ws}/docs/home")).await;
    let projects = home["projects"].as_array().unwrap();
    // Only the Project Alice takes part in, with only the page she can read; the other Project is nowhere.
    assert_eq!(projects.len(), 1, "{home}");
    assert_eq!(projects[0]["projectId"], json!(p1));
    assert_eq!(projects[0]["docCount"], 1);
    assert_eq!(projects[0]["latest"]["docId"], json!(id(&one)));
    assert_eq!(home["unassigned"]["docCount"], 1);
    assert!(!home.to_string().contains("In two") && !home.to_string().contains("Hidden in one"));
    // One Project's home and feed.
    let scoped = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/docs/home?projectId={p1}"),
    )
    .await;
    assert!(scoped["unassigned"].is_null());
    let feed = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/docs/activity?projectId={p1}"),
    )
    .await;
    assert_eq!(doc_ids(&feed), vec![id(&one)]);
    let (s, _) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/workspaces/{ws}/docs/activity?projectId={p2}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/workspaces/{ws}/docs/home?projectId={p2}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn key_docs_are_project_pins_that_need_manage_a_readable_page_in_the_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-pins-{}", Uuid::new_v4())).await;
    let (a_id, alice) = member(world, ws, "alice").await;
    let (b_id, bob) = member(world, ws, "bob").await;
    let p1 = project(world, ws, "Pins One").await;
    let p2 = project(world, ws, "Pins Two").await;
    grant(world, p1, a_id, "EDITOR").await;
    grant(world, p1, b_id, "EDITOR").await;
    let owner = world.owner_cookie.clone();
    let d1 = make_doc(world, &owner, ws, "Key one", json!({"projectId": p1})).await;
    let d2 = make_doc(world, &owner, ws, "Key two", json!({"projectId": p1})).await;
    let other = make_doc(world, &owner, ws, "Other project", json!({"projectId": p2})).await;
    let pins = format!("/v1/projects/{p1}/pins");
    // An ordinary editor cannot pin for everyone.
    let (s, _) = api(
        world,
        "POST",
        &alice,
        &pins,
        Some(json!({"docId": id(&d1)})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    // The admin pins two pages; a page of another Project, a missing page, and two kinds at once are refused.
    let (s, v) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": id(&d1)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(v["pins"][0]["kind"], "DOC");
    assert_eq!(v["pins"][0]["doc"]["title"], "Key one");
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": id(&d2)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": id(&other)})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": Uuid::new_v4()})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": id(&d1)})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &pins,
        Some(json!({"docId": id(&d1), "url": "https://example.com"})),
    )
    .await;
    assert!(s.is_client_error(), "two kinds at once: {s}");
    // The home lists them in order, to a reader; ordering needs manage too.
    let list = get(world, &bob, &pins).await;
    let pin_of = |title: &str| {
        list["pins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["title"] == title)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (second, first) = (pin_of("Key two"), pin_of("Key one"));
    let (s, _) = api(
        world,
        "POST",
        &bob,
        &format!("{pins}/order"),
        Some(json!({"pinId": second, "beforePinId": first})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = api(
        world,
        "POST",
        &owner,
        &format!("{pins}/order"),
        Some(json!({"pinId": second, "beforePinId": first})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let titles: Vec<&str> = v["pins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["Key two", "Key one"]);
    let home = get(
        world,
        &bob,
        &format!("/v1/workspaces/{ws}/docs/home?projectId={p1}"),
    )
    .await;
    assert_eq!(home["projects"][0]["keyDocs"].as_array().unwrap().len(), 2);
    // A reader who cannot read a page does not see its pin or title.
    sqlx::query("UPDATE penfii.doc_pages SET visibility='RESTRICTED' WHERE id=$1")
        .bind(id(&d1).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let list = get(world, &bob, &pins).await;
    assert_eq!(list["pins"].as_array().unwrap().len(), 1);
    assert!(!list.to_string().contains("Key one"));
    sqlx::query("UPDATE penfii.doc_pages SET visibility='WORKSPACE' WHERE id=$1")
        .bind(id(&d1).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    // Leaving the Project (the whole tree moves) or being deleted takes the pin along.
    let (s, v) = api(
        world,
        "PATCH",
        &owner,
        &format!("/v1/docs/{}", id(&d1)),
        Some(json!({"projectId": p2})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        get(world, &bob, &pins).await["pins"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/docs/{}", id(&d2)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(
        get(world, &bob, &pins).await["pins"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.project_pins WHERE kind='DOC'")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_template_can_be_previewed_by_a_member_and_not_by_an_outsider(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-tpl-{}", Uuid::new_v4())).await;
    let other_ws = workspace(world, &format!("dh-tpl-other-{}", Uuid::new_v4())).await;
    let (_, alice) = member(world, ws, "alice").await;
    let source = make_doc(world, &alice, ws, "Meeting notes", json!({})).await;
    let (s, t) = api(
        world,
        "POST",
        &alice,
        &format!("/v1/workspaces/{ws}/doc-templates"),
        Some(json!({"name": "Weekly", "fromDocId": id(&source)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{t}");
    let tid = id(&t);
    let v = get(
        world,
        &alice,
        &format!("/v1/workspaces/{ws}/doc-templates/{tid}"),
    )
    .await;
    assert_eq!(v["name"], "Weekly");
    assert_eq!(v["contentMd"], "Meeting notes", "{v}");
    // Another Workspace cannot read it by id, nor can a missing template be read.
    let (s, _) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/workspaces/{other_ws}/doc-templates/{tid}"),
        None,
    )
    .await;
    assert!(
        s == StatusCode::NOT_FOUND || s == StatusCode::FORBIDDEN,
        "{s}"
    );
    let (s, _) = api(
        world,
        "GET",
        &alice,
        &format!("/v1/workspaces/{ws}/doc-templates/{}", Uuid::new_v4()),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

/// The plan Postgres keeps for a prepared statement after a few runs: no value of a parameter is known.
async fn generic_plan(world: &World, sql: &str) -> String {
    let rows = sqlx::raw_sql(&format!("EXPLAIN (GENERIC_PLAN) {sql}"))
        .fetch_all(&world.pool)
        .await
        .unwrap();
    rows.iter()
        .map(|r| r.get::<String, _>(0))
        .collect::<Vec<_>>()
        .join("\n")
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_home_reads_events_by_their_indexes_whatever_the_parameters(pool: PgPool) {
    let world = &World::new(pool).await;
    use penfii_core::docs::home::{MY_RECENT_SQL, PROJECT_FEED_SQL, WORKSPACE_FEED_SQL};
    // A Workspace shaped like the one measured with 2M events (docs/design/doc-home.md), a hundred times smaller: 40
    // people, 2,000 pages, 40,000 events over 120 days, mostly saves. There a sequential scan of the events took
    // 130-200 ms per pass, and a feed narrowed to a Project or a kind ran six passes.
    let ws = workspace(world, &format!("dh-plan-{}", Uuid::new_v4())).await;
    let author: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.users ORDER BY created_at LIMIT 1")
            .fetch_one(&world.pool)
            .await
            .unwrap();
    sqlx::raw_sql(&format!(
        "CREATE TEMP TABLE people AS SELECT g, gen_random_uuid() AS id FROM generate_series(0, 39) g;
         INSERT INTO penfii.users(id,email,email_key,display_name)
           SELECT id, 'plan-'||id||'@penfii.test', 'plan-'||id||'@penfii.test', 'plan' FROM people;
         CREATE TEMP TABLE pages AS SELECT g, gen_random_uuid() AS id FROM generate_series(0, 1999) g;
         INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content_hash,content_md,created_by)
           SELECT id, '{ws}', 'Plan '||g, 'WORKSPACE', md5(g::text), 'Plan', '{author}' FROM pages;
         INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,actor_user_id,command_id,facts,occurred_at)
           SELECT gen_random_uuid(), '{ws}', 'DOC', d.id,
                  CASE WHEN n % 20 = 0 THEN 'doc.created' WHEN n % 20 < 3 THEN 'doc.comment_created' ELSE 'doc.updated' END,
                  'USER', u.id, gen_random_uuid(),
                  CASE WHEN n % 20 >= 3 THEN jsonb_build_object('source','save','editorIds',jsonb_build_array(u.id)) ELSE '{{}}' END,
                  now() - (n::float8 / 40000) * interval '120 days'
             FROM generate_series(0, 39999) n JOIN people u ON u.g = n % 40 JOIN pages d ON d.g = (n * 7) % 2000;
         ANALYZE penfii.users, penfii.doc_pages, penfii.domain_events;"
    ))
    .execute(&world.pool)
    .await
    .unwrap();

    let feed = generic_plan(world, WORKSPACE_FEED_SQL).await;
    // The cursor bounds the walk (an index condition), it is not a filter over the rows after it.
    let walk = feed
        .lines()
        .skip_while(|l| !l.contains("Index Scan using domain_events_doc_feed_idx"))
        .nth(1)
        .unwrap_or_default();
    assert!(
        walk.contains("Index Cond") && walk.contains("occurred_at <= $3"),
        "{feed}"
    );
    let project = generic_plan(world, PROJECT_FEED_SQL).await;
    assert!(
        project.contains("domain_events_doc_target_feed_idx")
            && !project.contains("domain_events_doc_feed_idx"),
        "{project}"
    );
    let mine = generic_plan(world, MY_RECENT_SQL).await;
    assert!(
        mine.contains("domain_events_doc_editors_idx")
            && mine.contains("domain_events_doc_creator_idx"),
        "{mine}"
    );
    for plan in [&feed, &project, &mine] {
        assert!(!plan.contains("Seq Scan on domain_events"), "{plan}");
    }
}

/// `count` saves of `page` by `actor`, one a second, the newest `minutes_ago` minutes ago.
async fn saves(world: &World, ws: Uuid, page: &str, actor: Uuid, minutes_ago: i32, count: i32) {
    sqlx::query("INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,actor_user_id,command_id,facts,occurred_at)
                 SELECT gen_random_uuid(),$1,'DOC',$2,'doc.updated','USER',$3,gen_random_uuid(),
                        jsonb_build_object('source','save','editorIds',jsonb_build_array($3)), now() - make_interval(mins => $4, secs => g)
                   FROM generate_series(0, $5 - 1) g")
        .bind(ws).bind(page.parse::<Uuid>().unwrap()).bind(actor).bind(minutes_ago).bind(count)
        .execute(&world.pool).await.unwrap();
}

/// Follows the cursors of a list to its end; returns every page's items and the number of requests.
async fn every_page(world: &World, cookie: &str, path: &str) -> (Vec<Value>, usize) {
    let mut items = Vec::new();
    let mut requests = 0;
    let mut cursor: Option<String> = None;
    loop {
        let sep = if path.contains('?') { '&' } else { '?' };
        let url = match &cursor {
            Some(c) => format!("{path}{sep}cursor={c}"),
            None => path.to_owned(),
        };
        let page = get(world, cookie, &url).await;
        requests += 1;
        items.extend(page["items"].as_array().unwrap().iter().cloned());
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => return (items, requests),
        }
        assert!(requests < 50, "the list does not end");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_long_run_of_rows_the_reader_may_not_see_ends_a_page_not_the_list(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-gap-{}", Uuid::new_v4())).await;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let (bob_id, bob) = member(world, ws, "bob").await;
    let open = make_doc(world, &alice, ws, "Open page", json!({})).await;
    let secret = make_doc(
        world,
        &alice,
        ws,
        "Secret page",
        json!({"visibility": "RESTRICTED"}),
    )
    .await;
    // Bob edited the open page two hours ago; since then Alice saved the secret page 650 times. One request reads at
    // most six batches of 100 events.
    saves(world, ws, &id(&open), bob_id, 120, 1).await;
    saves(world, ws, &id(&secret), alice_id, 5, 650).await;
    let path = format!("/v1/workspaces/{ws}/docs/activity?kind=EDITED&limit=5");
    let first = get(world, &bob, &path).await;
    assert!(first["items"].as_array().unwrap().is_empty(), "{first}");
    assert!(
        first["nextCursor"].is_string(),
        "a short page still says there is more: {first}"
    );
    let (items, requests) = every_page(world, &bob, &path).await;
    assert_eq!(doc_ids(&json!({"items": items})), vec![id(&open)]);
    assert_eq!(items[0]["actorId"], json!(bob_id));
    assert!(requests >= 2);
    // Alice reads both: the 650 saves are one row per thirty minutes of hers, then Bob's edit.
    let (hers, _) = every_page(world, &alice, &path).await;
    assert_eq!(
        doc_ids(&json!({"items": hers})).last(),
        Some(&id(&open)),
        "{hers:?}"
    );

    // The same in my own list: Bob edited 650 pages that he can no longer read, after the open page.
    sqlx::query(
        "INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content_hash,content_md,created_by)
         SELECT gen_random_uuid(),$1,'Lost '||g,'RESTRICTED',md5(g::text),'Lost',$2 FROM generate_series(1,650) g",
    )
    .bind(ws)
    .bind(alice_id)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,actor_user_id,command_id,facts,occurred_at)
                 SELECT gen_random_uuid(),$1,'DOC',p.id,'doc.updated','USER',$2,gen_random_uuid(),$3, now() - interval '1 minute'
                   FROM penfii.doc_pages p WHERE p.workspace_id=$1 AND p.title LIKE 'Lost %'")
        .bind(ws).bind(bob_id).bind(json!({"source": "save", "editorIds": [bob_id]}))
        .execute(&world.pool).await.unwrap();
    let mine = format!("/v1/workspaces/{ws}/docs/recent?kind=EDITED&limit=5");
    let first = get(world, &bob, &mine).await;
    assert!(first["items"].as_array().unwrap().is_empty(), "{first}");
    assert!(first["nextCursor"].is_string(), "{first}");
    let (items, _) = every_page(world, &bob, &mine).await;
    assert_eq!(doc_ids(&json!({"items": items})), vec![id(&open)]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn my_edits_are_the_content_changes_that_name_me_as_a_writer(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-edits-{}", Uuid::new_v4())).await;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let (_, bob) = member(world, ws, "bob").await;
    let (carol_id, carol) = member(world, ws, "carol").await;
    let saved = make_doc(world, &alice, ws, "Saved by Bob", json!({})).await;
    let together = make_doc(world, &alice, ws, "Written together", json!({})).await;
    let renamed = make_doc(world, &alice, ws, "Renamed by Bob", json!({})).await;
    // Bob saves a page (the real endpoint) and renames another (not a content change).
    let (s, v) = api(
        world,
        "PUT",
        &bob,
        &format!("/v1/docs/{}/content", id(&saved)),
        Some(json!({"expectedRevisionNo": 1, "title": "Saved by Bob", "contentMd": "Bob's words"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = api(
        world,
        "PATCH",
        &bob,
        &format!("/v1/docs/{}", id(&renamed)),
        Some(json!({"title": "Renamed"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // A co-edit of v0.5.4 and before: the first writer is the actor, every writer is named.
    event(
        world,
        ws,
        &id(&together),
        "doc.updated",
        alice_id,
        json!({"source": "materialize", "editorIds": [alice_id, carol_id]}),
        3,
    )
    .await;
    let base = format!("/v1/workspaces/{ws}/docs/recent?kind=EDITED");
    assert_eq!(doc_ids(&get(world, &bob, &base).await), vec![id(&saved)]);
    assert_eq!(
        doc_ids(&get(world, &carol, &base).await),
        vec![id(&together)]
    );
    let hers = doc_ids(&get(world, &alice, &base).await);
    assert_eq!(
        hers.len(),
        3,
        "she made all three and co-wrote one: {hers:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_feed_merges_its_pages_newest_first_and_pages_by_cursor(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("dh-pfeed-{}", Uuid::new_v4())).await;
    let (a_id, alice) = member(world, ws, "alice").await;
    let p1 = project(world, ws, "Feed One").await;
    let p2 = project(world, ws, "Feed Two").await;
    grant(world, p1, a_id, "EDITOR").await;
    grant(world, p2, a_id, "EDITOR").await;
    let owner = world.owner_cookie.clone();
    let pages = [
        make_doc(world, &owner, ws, "One a", json!({"projectId": p1})).await,
        make_doc(world, &owner, ws, "One b", json!({"projectId": p1})).await,
        make_doc(world, &owner, ws, "One c", json!({"projectId": p1})).await,
    ];
    let elsewhere = make_doc(world, &owner, ws, "Two a", json!({"projectId": p2})).await;
    // Comments interleaved over the three pages and the other Project's page, an hour apart, oldest first.
    let mut expected = Vec::new();
    for round in 0..4 {
        for (i, page) in pages.iter().chain([&elsewhere]).enumerate() {
            let minutes = 600 - (round * 4 + i as i32) * 60;
            let comment = Uuid::new_v4();
            sqlx::query("INSERT INTO penfii.doc_comments(id,page_id,author_id,body_md,created_at) VALUES($1,$2,$3,'c', now() - make_interval(mins => $4))")
                .bind(comment).bind(id(page).parse::<Uuid>().unwrap()).bind(a_id).bind(minutes)
                .execute(&world.pool).await.unwrap();
            event(
                world,
                ws,
                &id(page),
                "doc.comment_created",
                a_id,
                json!({"commentId": comment}),
                minutes,
            )
            .await;
            if i < 3 {
                expected.push(id(page));
            }
        }
    }
    expected.reverse();
    let path = format!("/v1/workspaces/{ws}/docs/activity?projectId={p1}&kind=COMMENTED&limit=5");
    let (items, requests) = every_page(world, &alice, &path).await;
    assert_eq!(doc_ids(&json!({"items": items})), expected);
    assert_eq!(requests, 3);
    let times: Vec<&str> = items.iter().map(|i| i["at"].as_str().unwrap()).collect();
    assert!(times.windows(2).all(|w| w[0] > w[1]), "{times:?}");
    // A page moved out of the Project and a deleted page leave its feed.
    sqlx::query("UPDATE penfii.doc_pages SET project_id=$2 WHERE id=$1")
        .bind(id(&pages[0]).parse::<Uuid>().unwrap())
        .bind(p2)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.doc_pages SET deleted_at=now() WHERE id=$1")
        .bind(id(&pages[1]).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let (items, _) = every_page(world, &alice, &path).await;
    assert_eq!(doc_ids(&json!({"items": items})), vec![id(&pages[2]); 4]);
}
