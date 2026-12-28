//! MCP search operations against the router. Helpers: `crate::mcp_oauth` (`setup`, `setup_with`, `token_for`,
//! `modern_call`, `structured`, `error_code`, `rest`, `add_member`).

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, rest, setup_with, structured, token_for,
};

pub(crate) fn prefix_of(pool: &PgPool) -> String {
    use sha2::Digest;
    let database = pool.connect_options().get_database().unwrap().to_owned();
    let hash = sha2::Sha256::digest(database.as_bytes());
    let hex: String = hash[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("t{hex}mcp")
}

pub(crate) async fn engine_for(pool: &PgPool) -> Option<penfii_core::search::SearchEngine> {
    let url = std::env::var("PENFII_TEST_OPENSEARCH_URL")
        .ok()
        .filter(|u| !u.trim().is_empty())?;
    let config = penfii_core::search::client::OsConfig::with_prefix(&url, &prefix_of(pool));
    let client = penfii_core::search::client::OsClient::new(config).unwrap();
    let engine = penfii_core::search::SearchEngine::new(pool.clone(), client);
    let _turn = crate::common::SEARCH_INDEX_BUILD.lock().await;
    engine.indexer.delete_everything_for_tests().await;
    engine
        .indexer
        .backfill_all()
        .await
        .expect("first build of every index");
    Some(engine)
}

pub(crate) async fn index_now(engine: &penfii_core::search::SearchEngine, workspace_id: Uuid) {
    let mut registry = penfii_core::events::Registry {
        backoff_base_secs: 0,
        max_backoff_secs: 0,
        max_attempts: 5,
        workspace: Some(workspace_id),
        ..Default::default()
    };
    registry
        .external
        .push(penfii_core::search::consumer(engine));
    penfii_core::events::run_until_idle(&engine.indexer.pool, &registry)
        .await
        .unwrap();
    penfii_core::search::refresh_all(engine).await.unwrap();
}

async fn find(env: &Env, token: &str, args: Value) -> crate::common::Reply {
    modern_call(&env.app, token, "search", args).await
}

fn kinds_of(reply: &crate::common::Reply) -> Vec<String> {
    structured(reply)["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["kind"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn search_kinds_follow_scopes_and_core_visibility(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let tweak_engine = engine.clone();
    let env = setup_with(pool, move |config| config.search = Some(tweak_engine)).await;
    let ws = env.workspace_id.to_string();
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;

    // Content: a project with a Ticket, an open Doc, a restricted Doc only the owner can read.
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        Some("p1"),
        Some(json!({"name": "Zebra project", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        Some("t1"),
        Some(json!({"title": "Zebrafish ticket", "hierarchyKind": "TASK"})),
    )
    .await;
    assert!(ticket.status.is_success(), "{:?}", ticket.body);
    for (title, visibility, key) in [
        ("Zebrafish open doc", "WORKSPACE", "d1"),
        ("Zebrafish secret doc", "RESTRICTED", "d2"),
    ] {
        let mut body = json!({"title": title, "visibility": visibility});
        if visibility == "RESTRICTED" {
            body["participants"] = json!([{"userId": env.owner_id, "role": "MANAGER"}]);
        }
        let doc = rest(
            &env,
            "POST",
            &format!("/v1/workspaces/{ws}/docs"),
            &env.owner_cookie,
            Some(key),
            Some(body),
        )
        .await;
        assert!(doc.status.is_success(), "{:?}", doc.body);
    }
    index_now(&engine, env.workspace_id).await;

    // A grant with only ticket + search scopes: 'all' covers tickets (and people), docs need doc:read.
    let narrow = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read search:read ticket:read member:read",
    )
    .await;
    let all = find(
        &env,
        &narrow,
        json!({"workspaceId": ws, "query": "Zebrafish"}),
    )
    .await;
    assert_eq!(all.body["result"]["isError"], false, "{:?}", all.body);
    let kinds = kinds_of(&all);
    assert!(
        kinds.iter().all(|k| k == "ticket" || k == "person"),
        "{kinds:?}"
    );
    assert!(kinds.contains(&"ticket".to_string()));
    let denied = find(
        &env,
        &narrow,
        json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc"}),
    )
    .await;
    assert_eq!(error_code(&denied), "insufficient_scope");
    let denied = find(
        &env,
        &narrow,
        json!({"workspaceId": ws, "query": "x", "kind": "nonsense"}),
    )
    .await;
    assert_eq!(error_code(&denied), "invalid_arguments");

    // With doc:read the owner finds both Docs; 'all' now includes them.
    let wide = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read search:read ticket:read doc:read",
    )
    .await;
    let docs = find(
        &env,
        &wide,
        json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc"}),
    )
    .await;
    assert_eq!(docs.body["result"]["isError"], false, "{:?}", docs.body);
    assert_eq!(structured(&docs)["results"].as_array().unwrap().len(), 2);
    let all = find(
        &env,
        &wide,
        json!({"workspaceId": ws, "query": "Zebrafish"}),
    )
    .await;
    let kinds = kinds_of(&all);
    assert!(
        kinds.contains(&"ticket".to_string()) && kinds.contains(&"doc".to_string()),
        "{kinds:?}"
    );
    // Paging a single kind: limit 1 gives a cursor for the rest.
    let page = find(
        &env,
        &wide,
        json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc", "limit": 1}),
    )
    .await;
    assert_eq!(structured(&page)["results"].as_array().unwrap().len(), 1);
    let cursor = structured(&page)["nextCursor"]
        .as_str()
        .expect("a cursor")
        .to_string();
    let next = find(&env, &wide, json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc", "limit": 1, "cursor": cursor})).await;
    assert_eq!(structured(&next)["results"].as_array().unwrap().len(), 1);
    // A cursor cannot be mixed with several kinds that are searched one by one.
    let mixed = find(
        &env,
        &wide,
        json!({"workspaceId": ws, "query": "Zebrafish", "cursor": "abc"}),
    )
    .await;
    assert_eq!(error_code(&mixed), "invalid_arguments");

    // The member cannot see the restricted Doc through search, like the web search.
    let member = token_for(&env, &member_cookie, "workspace:read search:read doc:read").await;
    let docs = find(
        &env,
        &member,
        json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc"}),
    )
    .await;
    let titles: Vec<String> = structured(&docs)["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["title"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(titles, ["Zebrafish open doc"], "{titles:?}");
    let web = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q=Zebrafish&kind=doc"),
        &member_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["results"].as_array().unwrap().len(), 1);

    // Another Workspace's person gets not_found; a reader is not blocked from kinds they hold.
    let outsider = token_for(
        &env,
        &env.outsider_cookie,
        "workspace:read search:read doc:read",
    )
    .await;
    let denied = find(
        &env,
        &outsider,
        json!({"workspaceId": ws, "query": "Zebrafish", "kind": "doc"}),
    )
    .await;
    assert_eq!(error_code(&denied), "not_found");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn search_without_an_index_is_a_clear_error(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read search:read ticket:read",
    )
    .await;
    let reply = find(
        &env,
        &token,
        json!({"workspaceId": env.workspace_id.to_string(), "query": "x", "kind": "ticket"}),
    )
    .await;
    assert_eq!(error_code(&reply), "search_unavailable", "{:?}", reply.body);
}

/// The Web's search answer carries `normalized` and `status` (index ready/stale): without them an
/// index being rebuilt looks like "no hits" over MCP. And with `kind: all` the people hits belong to
/// the first page only, not to every page of the cursor.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn search_answers_with_the_index_status_and_people_only_on_the_first_page(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let tweak_engine = engine.clone();
    let env = setup_with(pool, move |config| config.search = Some(tweak_engine)).await;
    let ws = env.workspace_id.to_string();
    add_member(&env, "gravel@penfii.test", "MEMBER").await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        Some("p-gravel"),
        Some(json!({"name": "Gravel project", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    for n in 0..3 {
        let ticket = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project_id}/tickets"),
            &env.owner_cookie,
            Some(&format!("t-gravel-{n}")),
            Some(json!({"title": format!("Gravel ticket {n}"), "hierarchyKind": "TASK"})),
        )
        .await;
        assert!(ticket.status.is_success(), "{:?}", ticket.body);
    }
    index_now(&engine, env.workspace_id).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read search:read ticket:read member:read",
    )
    .await;
    let first = find(
        &env,
        &token,
        json!({"workspaceId": ws, "query": "Gravel", "limit": 2}),
    )
    .await;
    assert_eq!(first.body["result"]["isError"], false, "{:?}", first.body);
    let page = structured(&first);
    assert_eq!(page["status"]["ready"], true, "{page}");
    assert_eq!(page["status"]["stale"], false, "{page}");
    assert!(page["normalized"].is_object(), "{page}");
    let web = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q=Gravel&kind=ticket&limit=2"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["status"]["ready"], page["status"]["ready"]);
    let people_first = kinds_of(&first).iter().filter(|k| *k == "person").count();
    assert!(people_first > 0, "page one has the people hits: {page}");
    let cursor = page["nextCursor"].as_str().expect("a second page exists");
    let second = find(
        &env,
        &token,
        json!({"workspaceId": ws, "query": "Gravel", "limit": 2, "cursor": cursor}),
    )
    .await;
    assert_eq!(second.body["result"]["isError"], false, "{:?}", second.body);
    assert!(
        !kinds_of(&second).iter().any(|k| k == "person"),
        "people are not repeated on page two: {:?}",
        structured(&second)
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn null_optional_arguments_are_absent_and_a_nul_in_the_text_names_the_query(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let tweak_engine = engine.clone();
    let env = setup_with(pool, move |config| config.search = Some(tweak_engine)).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read member:read ticket:read doc:read conversation:read file:read search:read",
    )
    .await;
    // A client that fills every optional field of a strict schema sends null for the ones it does not use.
    let reply = find(
        &env,
        &token,
        json!({"workspaceId": env.workspace_id, "query": "anything", "cursor": null, "kind": null, "limit": null}),
    )
    .await;
    assert_ne!(reply.body["result"]["isError"], true, "{:?}", reply.body);
    // The NUL is refused with the tool's own argument name, not the HTTP parameter's.
    let reply = find(
        &env,
        &token,
        json!({"workspaceId": env.workspace_id, "query": "a\u{0}b"}),
    )
    .await;
    assert_eq!(reply.body["result"]["isError"], true, "{:?}", reply.body);
    let message = structured(&reply)["error"]["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(message.starts_with("query "), "{message}");
}

/// `timeZone` has the web's meaning: the day of `after:` and `before:` starts at midnight in that zone. A Ticket made at noon UTC on
/// 10 March is after midnight of 11 March in Kiritimati (UTC+14, where that midnight is 10:00 UTC on the 10th) and before it in UTC; MCP
/// and HTTP give the same answer for each zone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_time_zone_moves_the_day_of_a_date_filter_as_on_the_web(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let tweak_engine = engine.clone();
    let env = setup_with(pool.clone(), move |config| {
        config.search = Some(tweak_engine)
    })
    .await;
    let ws = env.workspace_id.to_string();
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read search:read ticket:read",
    )
    .await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        Some("p1"),
        Some(json!({"name": "Zonefish project", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        Some("t1"),
        Some(json!({"title": "Zonefish ticket", "hierarchyKind": "TASK"})),
    )
    .await;
    assert!(ticket.status.is_success(), "{:?}", ticket.body);
    let ticket_id: Uuid = ticket.body["id"].as_str().unwrap().parse().unwrap();
    sqlx::query("UPDATE penfii.tickets SET created_at = '2026-03-10T12:00:00Z' WHERE id = $1")
        .bind(ticket_id)
        .execute(&pool)
        .await
        .unwrap();
    index_now(&engine, env.workspace_id).await;

    let q = "Zonefish after:2026-03-11";
    for (zone, expected) in [
        (None, 0),
        (Some("UTC"), 0),
        (Some("Pacific/Kiritimati"), 1),
        (Some("Asia/Seoul"), 0),
    ] {
        let mut args = json!({"workspaceId": ws, "query": q, "kind": "ticket"});
        let mut path =
            format!("/v1/workspaces/{ws}/search?q=Zonefish%20after:2026-03-11&kind=ticket");
        if let Some(zone) = zone {
            args["timeZone"] = json!(zone);
            path.push_str(&format!("&tz={zone}"));
        }
        let mcp = find(&env, &token, args).await;
        let web = rest(&env, "GET", &path, &env.owner_cookie, None, None).await;
        assert_eq!(
            structured(&mcp)["results"].as_array().unwrap().len(),
            expected,
            "{zone:?}: {:?}",
            mcp.body
        );
        assert_eq!(
            web.body["results"].as_array().unwrap().len(),
            expected,
            "{zone:?} over HTTP: {:?}",
            web.body
        );
    }
}
