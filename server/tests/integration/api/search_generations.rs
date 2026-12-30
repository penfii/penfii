//! PFI-366 and PFI-367: which indices stay in OpenSearch, and how often they are refreshed.

use super::search::{SearchWorld, find, search_world};
use super::{World, channel, send, workspace};
use axum::http::StatusCode;
use penfii_core::search::client::Method;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::BTreeSet;
use uuid::Uuid;

async fn os(sw: &SearchWorld, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
    let client = &sw.engine.indexer.client;
    client.admin(method, path, body.as_ref()).await.unwrap()
}

/// Every index whose name begins with this test's prefix.
async fn indices(sw: &SearchWorld) -> BTreeSet<String> {
    let path = format!("/{}*/_alias", sw.prefix);
    let (status, body) = os(sw, Method::GET, &path, None).await;
    assert_eq!(status, 200, "{body}");
    body.as_object().unwrap().keys().cloned().collect()
}

async fn aliased(sw: &SearchWorld, kind: &str) -> Vec<String> {
    let path = format!("/_alias/{}-{kind}", sw.prefix);
    let (status, body) = os(sw, Method::GET, &path, None).await;
    assert_eq!(status, 200, "{body}");
    body.as_object().unwrap().keys().cloned().collect()
}

async fn live(sw: &SearchWorld) -> BTreeSet<String> {
    let states = sw.engine.indexer.states().await.unwrap();
    states.into_iter().map(|s| s.live_index.unwrap()).collect()
}

async fn create(sw: &SearchWorld, name: &str, owner: Option<&str>) {
    let meta = match owner {
        Some(owner) => json!({"mappings": {"_meta": {"owner": owner}}}),
        None => json!({}),
    };
    let (status, body) = os(sw, Method::PUT, &format!("/{name}"), Some(meta)).await;
    assert_eq!(status, 200, "{body}");
}

async fn put_alias(sw: &SearchWorld, kind: &str, index: &str) {
    let alias = format!("{}-{kind}", sw.prefix);
    let actions = json!({"actions": [{"add": {"index": index, "alias": alias}}]});
    let (status, body) = os(sw, Method::POST, "/_aliases", Some(actions)).await;
    assert_eq!(status, 200, "{body}");
}

async fn drop_all(sw: &SearchWorld) {
    os(sw, Method::DELETE, &format!("/{}*", sw.prefix), None).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rebuild_leaves_no_earlier_generation(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("gen-{}", Uuid::new_v4())).await;
    let room = channel(world, ws, "gen-room", "PUBLIC").await;
    send(
        world,
        &world.owner_cookie,
        room,
        "generationword",
        None,
        None,
    )
    .await;
    let first = live(&sw).await;
    assert_eq!(indices(&sw).await, first);

    let indexer = &sw.engine.indexer;
    indexer.request_reindex("message").await.unwrap();
    indexer.backfill_all().await.unwrap();
    let second = live(&sw).await;
    assert_eq!(second.difference(&first).count(), 1, "one kind was rebuilt");
    assert_eq!(indices(&sw).await, second);
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();
    let (status, found) = find(&sw, &world.owner_cookie, ws, "generationword", "message").await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["results"].as_array().unwrap().len(), 1, "{found}");
}

/// What an earlier version left goes; what is not certainly ours, or not certainly old, stays.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_older_indices_of_this_installation_are_removed(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let indexer = &sw.engine.indexer;
    let ours = indexer.owner_id().await.unwrap();
    let prefix = &sw.prefix;
    let left = [
        (
            format!("{prefix}-v2-ticket-20200101000000000"),
            Some(ours.as_str()),
        ),
        (format!("{prefix}-v1-ticket-20190101000000000"), None),
        (
            format!("{prefix}-v3-file-20200101000000000"),
            Some(ours.as_str()),
        ),
    ];
    let kept = [
        (
            format!("{prefix}-v2-doc-20200101000000000"),
            Some("another-database"),
        ),
        // Another installation whose prefix begins like this one's.
        (format!("{prefix}-v2-v3-ticket-20200101000000000"), None),
        (format!("{prefix}x-v3-ticket-20200101000000000"), None),
        (format!("{prefix}-v3-ticket-by-hand"), None),
        // What another process has just created and not yet written down.
        (
            format!("{prefix}-v3-ticket-29990101000000000"),
            Some(ours.as_str()),
        ),
    ];
    for (name, owner) in left.iter().chain(&kept) {
        create(&sw, name, *owner).await;
    }
    let mut expected = live(&sw).await;
    expected.extend(kept.iter().map(|(name, _)| name.clone()));

    // While a kind is being built nothing of it is touched, in whichever process.
    sqlx::query(
        "UPDATE penfii.search_index_state SET building_index = 'elsewhere' WHERE kind = 'ticket'",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    assert!(!indexer.remove_old_generations().await.unwrap());
    let there = indices(&sw).await;
    assert!(there.contains(&left[0].0) && there.contains(&left[1].0));
    assert!(
        !there.contains(&left[2].0),
        "the file index is not being built"
    );

    sqlx::query("UPDATE penfii.search_index_state SET building_index = NULL WHERE kind = 'ticket'")
        .execute(&world.pool)
        .await
        .unwrap();
    indexer.remove_old_generations().await.unwrap();
    assert_eq!(indices(&sw).await, expected);
    drop_all(&sw).await;
}

/// A kind that cannot be built does not keep what the others left.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rebuild_that_fails_does_not_stop_the_clean_up(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let indexer = &sw.engine.indexer;
    let old = indexer.state("message").await.unwrap().live_index.unwrap();
    let answering = indexer.state("ticket").await.unwrap().live_index.unwrap();
    indexer.request_reindex("message").await.unwrap();
    indexer.request_reindex("ticket").await.unwrap();
    let state = indexer.state("ticket").await.unwrap();
    let building = state.building_index.unwrap();
    let (status, body) = os(&sw, Method::POST, &format!("/{building}/_close"), None).await;
    assert_eq!(status, 200, "{body}");
    assert!(indexer.backfill_all().await.is_err());
    let there = indices(&sw).await;
    assert!(!there.contains(&old), "messages were rebuilt");
    assert!(there.contains(&answering) && there.contains(&building));
    drop_all(&sw).await;
}

/// `admin-cli search-reindex` is another process. A write of the server that was on its way makes OpenSearch create the
/// index again that the command has just deleted; the server looks as soon as it sees the new one.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_server_looks_again_after_another_process_rebuilt(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let server = &sw.engine.indexer;
    server.backfill_all().await.unwrap();
    let old = server.state("message").await.unwrap().live_index.unwrap();
    let command = penfii_core::search::SearchEngine::new(world.pool.clone(), server.client.clone());
    command.indexer.request_reindex("message").await.unwrap();
    command.indexer.backfill_all().await.unwrap();
    assert!(!indices(&sw).await.contains(&old));
    create(&sw, &old, None).await;
    server.backfill_all().await.unwrap();
    assert_eq!(indices(&sw).await, live(&sw).await);
}

/// Stopped after OpenSearch switched and before the database says so: the new index answers, nothing is deleted, and the
/// next start finishes.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_switch_that_was_not_recorded_is_finished_at_the_next_start(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("crash-{}", Uuid::new_v4())).await;
    let room = channel(world, ws, "crash-room", "PUBLIC").await;
    send(world, &world.owner_cookie, room, "crashword", None, None).await;
    let indexer = &sw.engine.indexer;
    let old = indexer.state("message").await.unwrap().live_index.unwrap();
    indexer.request_reindex("message").await.unwrap();
    indexer.backfill("message").await.unwrap();
    let new = indexer.state("message").await.unwrap().live_index.unwrap();
    sqlx::query("UPDATE penfii.search_index_state SET live_index = $1, building_index = $2 WHERE kind = 'message'")
        .bind(&old)
        .bind(&new)
        .execute(&world.pool)
        .await
        .unwrap();

    indexer.remove_old_generations().await.unwrap();
    assert!(
        indices(&sw)
            .await
            .is_superset(&[old.clone(), new.clone()].into())
    );
    let answers = async || {
        penfii_core::search::refresh_all(&sw.engine).await.unwrap();
        let (_, found) = find(&sw, &world.owner_cookie, ws, "crashword", "message").await;
        found["results"].as_array().unwrap().len()
    };
    assert_eq!(answers().await, 1);
    indexer.backfill_all().await.unwrap();
    assert_eq!(aliased(&sw, "message").await, std::slice::from_ref(&new));
    assert_eq!(indices(&sw).await, live(&sw).await);
    assert!(live(&sw).await.contains(&new) && !indices(&sw).await.contains(&old));
    assert_eq!(answers().await, 1);
}

/// A database restored from a backup names an older index than the one that answers: that one is kept until a new one has
/// taken over, and then neither of them can be found any more.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_alias_wins_over_what_a_restored_database_says(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let indexer = &sw.engine.indexer;
    let ours = indexer.owner_id().await.unwrap();
    let answering = indexer.state("ticket").await.unwrap().live_index.unwrap();
    let named = format!("{}-v3-ticket-20200101000000000", sw.prefix);
    create(&sw, &named, Some(&ours)).await;
    sqlx::query("UPDATE penfii.search_index_state SET live_index = $1 WHERE kind = 'ticket'")
        .bind(&named)
        .execute(&world.pool)
        .await
        .unwrap();

    assert!(!indexer.remove_old_generations().await.unwrap());
    assert!(
        indices(&sw)
            .await
            .is_superset(&[named.clone(), answering.clone()].into())
    );
    indexer.backfill_all().await.unwrap();
    let rebuilt = indexer.state("ticket").await.unwrap().live_index.unwrap();
    assert_eq!(aliased(&sw, "ticket").await, [rebuilt]);
    assert_eq!(indices(&sw).await, live(&sw).await);

    // v0.8.0 left the alias on both.
    create(&sw, &named, Some(&ours)).await;
    put_alias(&sw, "ticket", &named).await;
    assert!(indexer.remove_old_generations().await.unwrap());
    assert_eq!(indices(&sw).await, live(&sw).await);
}

async fn refresh_interval(sw: &SearchWorld, index: &str) -> Value {
    let path = format!("/{index}/_settings?flat_settings=true");
    let (_, body) = os(sw, Method::GET, &path, None).await;
    body[index]["settings"]["index.refresh_interval"].clone()
}

/// The interval is written on every index that answers, on one of an earlier version without building it again, and an
/// index that is being filled is not refreshed.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_live_index_says_how_often_it_is_refreshed(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let indexer = &sw.engine.indexer;
    let before = live(&sw).await;
    for index in &before {
        assert_eq!(refresh_interval(&sw, index).await, "1s", "{index}");
    }
    let set = async |kind: &str, value: Value| {
        let index = indexer.state(kind).await.unwrap().live_index.unwrap();
        let body = json!({"index": {"refresh_interval": value}});
        let (status, body) = os(&sw, Method::PUT, &format!("/{index}/_settings"), Some(body)).await;
        assert_eq!(status, 200, "{body}");
        index
    };
    let earlier = set("ticket", Value::Null).await;
    assert_eq!(refresh_interval(&sw, &earlier).await, Value::Null);
    let by_hand = set("doc", json!("5s")).await;
    // A new process: its first round of maintenance.
    let started =
        penfii_core::search::SearchEngine::new(world.pool.clone(), indexer.client.clone());
    assert_eq!(
        started.indexer.backfill_all().await.unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(refresh_interval(&sw, &earlier).await, "1s");
    assert_eq!(
        refresh_interval(&sw, &by_hand).await,
        "5s",
        "an operator's own"
    );
    assert_eq!(live(&sw).await, before, "nothing was built again");

    indexer.request_reindex("view").await.unwrap();
    let building = indexer.state("view").await.unwrap().building_index.unwrap();
    assert_eq!(refresh_interval(&sw, &building).await, "-1");
    indexer.backfill_all().await.unwrap();
    assert_eq!(refresh_interval(&sw, &building).await, "1s");
}

/// The search words that the query-insights plugin of earlier images recorded go with the plugin; a cluster that has it
/// keeps its own.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn recorded_search_words_go_when_the_plugin_is_gone(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let (_, plugins) = os(
        &sw,
        Method::GET,
        "/_cat/plugins?format=json&h=component",
        None,
    )
    .await;
    let has_plugin = plugins.to_string().contains("query-insights");
    // Tests run beside each other on one OpenSearch: a number of its own, far in the past.
    let number = world.owner_id.as_u128() % 100_000;
    let recorded = format!("top_queries-2001.01.01-{number:05}");
    let other = format!("top_queries-{}", sw.prefix);
    create(&sw, &recorded, None).await;
    create(&sw, &other, None).await;
    sw.engine.indexer.remove_recorded_queries().await.unwrap();
    let there = async |name: &str| os(&sw, Method::HEAD, &format!("/{name}"), None).await.0 == 200;
    assert_eq!(there(&recorded).await, has_plugin);
    assert!(there(&other).await, "not one of the plugin's");
    for name in [&recorded, &other] {
        os(&sw, Method::DELETE, &format!("/{name}"), None).await;
    }
}
