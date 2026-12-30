//! `search-verify` (PFI-332): the index compared with PostgreSQL document by document.

use super::docs::{api, make_doc_with, para};
use super::search::{SearchWorld, index_now, search_world};
use super::{World, make_ticket, new_project, workspace};
use axum::http::StatusCode;
use penfii_core::search::client::Method;
use penfii_core::search::verify::{Difference, verify, verify_between};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// The differences of every kind, as (kind, id, difference).
pub(super) async fn differences(
    sw: &SearchWorld,
    repair: bool,
) -> Vec<(&'static str, Uuid, Difference)> {
    let mut all = Vec::new();
    for kind in penfii_core::search::mapping::KINDS {
        let report = verify(&sw.engine.indexer, kind, repair).await.unwrap();
        assert!(
            report.remaining.is_empty(),
            "{kind}: {:?}",
            report.remaining
        );
        all.extend(report.found.into_iter().map(|(id, d)| (report.kind, id, d)));
    }
    all
}

async fn ticket(world: &World, project: &str, key: &str, title: &str) -> Uuid {
    let (status, ticket) = make_ticket(world, project, key, json!({"title": title})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    ticket["id"].as_str().unwrap().parse().unwrap()
}

async fn os(sw: &SearchWorld, method: Method, path: String, body: Option<Value>) -> Value {
    let (status, body) = sw
        .engine
        .indexer
        .client
        .admin(method, &path, body.as_ref())
        .await
        .unwrap();
    assert!((200..300).contains(&status), "{status} {path} {body}");
    body
}

async fn held(sw: &SearchWorld, kind: &str, id: Uuid) -> Value {
    let alias = sw.engine.indexer.client.alias(kind);
    os(sw, Method::GET, format!("/{alias}/_doc/{id}"), None).await["_source"].take()
}

async fn sql(world: &World, sql: &str, id: Uuid) {
    let done = sqlx::query(sql)
        .bind(id)
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(done.rows_affected(), 1, "{sql}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_equal_counts_hide_is_found_and_repaired(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("sv-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (project, _) = new_project(world, ws, "Verify").await;
    // A Team has no time of its own; it is in the index with another one than a comparison builds.
    let (status, team) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/workspaces/{ws}/teams"),
        Some(json!({"name": "Verifiers", "members": [{"userId": world.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{team}");
    let team: Uuid = team["id"].as_str().unwrap().parse().unwrap();
    let lost = ticket(world, &project, "sv-1", "lost from the index").await;
    let changed = ticket(world, &project, "sv-2", "old title").await;
    let page = |title: &'static str| {
        make_doc_with(world, &owner, ws, title, json!([para("본문")]), json!({}))
    };
    let commented: Uuid = page("commented").await.parse().unwrap();
    let deleted: Uuid = page("deleted").await.parse().unwrap();
    let unindexed: Uuid = page("unindexed").await.parse().unwrap();
    let (status, comment) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{commented}/comments"),
        Some(json!({"bodyMd": "first words"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{comment}");
    index_now(&sw, ws).await;
    assert_eq!(held(&sw, "space", team).await["name"], "Verifiers");
    assert_eq!(differences(&sw, false).await, []);

    // One ticket gone and one left over, so the counts stay equal; the rest changed without an event.
    let tickets = sw.engine.indexer.client.alias("ticket");
    let ghost = Uuid::new_v4();
    let mut source = held(&sw, "ticket", lost).await;
    source["id"] = json!(ghost);
    os(
        &sw,
        Method::PUT,
        format!("/{tickets}/_doc/{ghost}"),
        Some(source),
    )
    .await;
    os(&sw, Method::DELETE, format!("/{tickets}/_doc/{lost}"), None).await;
    let docs = sw.engine.indexer.client.alias("doc");
    os(
        &sw,
        Method::DELETE,
        format!("/{docs}/_doc/{unindexed}"),
        None,
    )
    .await;
    sql(
        world,
        "UPDATE penfii.tickets SET title = 'new title' WHERE id = $1",
        changed,
    )
    .await;
    sql(
        world,
        "UPDATE penfii.doc_comments SET body_md = 'other words' WHERE page_id = $1",
        commented,
    )
    .await;
    sql(
        world,
        "UPDATE penfii.doc_pages SET deleted_at = now() WHERE id = $1",
        deleted,
    )
    .await;
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();
    let counts = penfii_core::search::drift::check(&sw.engine.indexer)
        .await
        .unwrap();
    let kind = counts.kinds.iter().find(|c| c.kind == "ticket").unwrap();
    assert_eq!(kind.expected, kind.indexed, "the counts hide it");

    let mut expected = vec![
        ("ticket", lost, Difference::Missing),
        ("ticket", ghost, Difference::LeftOver),
        ("ticket", changed, Difference::Old),
        ("doc", unindexed, Difference::Missing),
        ("doc", deleted, Difference::LeftOver),
        ("doc", commented, Difference::Old),
    ];
    // Looking changes nothing.
    assert_eq!(differences(&sw, false).await, expected);
    assert_eq!(differences(&sw, false).await, expected);
    assert_eq!(differences(&sw, true).await, expected);
    expected.clear();
    assert_eq!(differences(&sw, false).await, expected);
    assert_eq!(held(&sw, "ticket", changed).await["title"], "new title");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_made_while_a_repair_is_writing_is_kept(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("sv-c-{}", Uuid::new_v4())).await;
    let (project, _) = new_project(world, ws, "Verify").await;
    let id = ticket(world, &project, "svc-1", "indexed").await;
    index_now(&sw, ws).await;
    sql(
        world,
        "UPDATE penfii.tickets SET title = 'read by the repair' WHERE id = $1",
        id,
    )
    .await;

    // The repair has read the ticket; before it writes, a newer state is delivered to the index.
    let report = verify_between(&sw.engine.indexer, "ticket", true, || async {
        sql(
            world,
            "UPDATE penfii.tickets SET title = 'written meanwhile' WHERE id = $1",
            id,
        )
        .await;
        sw.engine.indexer.refresh("ticket", &[id]).await.unwrap();
    })
    .await
    .unwrap();
    assert_eq!(report.found, [(id, Difference::Old)]);
    assert_eq!(report.remaining, []);
    assert_eq!(held(&sw, "ticket", id).await["title"], "written meanwhile");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_prefix_another_database_uses_is_neither_read_nor_repaired(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let prefix = &sw.prefix;
    let foreign = format!("{prefix}-v0-foreign");
    os(
        &sw,
        Method::PUT,
        format!("/{foreign}"),
        Some(json!({"mappings": {"_meta": {"owner": Uuid::new_v4()}}})),
    )
    .await;
    let error = verify(&sw.engine.indexer, "ticket", true)
        .await
        .unwrap_err();
    assert!(
        matches!(
            error,
            penfii_core::CoreError::Conflict {
                code: "search_prefix_in_use",
                ..
            }
        ),
        "{error:?}"
    );
    os(&sw, Method::DELETE, format!("/{foreign}"), None).await;
}
