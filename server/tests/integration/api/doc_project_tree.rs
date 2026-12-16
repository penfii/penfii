//! One doc tree, one Project (PFI-074): sub-pages take their parent's Project, a different Project is
//! refused when a page is made, moved or given a Project, a root takes its whole tree along, and trees from
//! before the rule are listed and repaired one page at a time, never overwritten.

use super::docs::{api, make_doc, node_ids};
use super::inbox::member;
use super::{World, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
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

async fn grant(world: &World, project: Uuid, user: Uuid) {
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1,$2,'EDITOR')",
    )
    .bind(project)
    .bind(user)
    .execute(&world.pool)
    .await
    .unwrap();
}

async fn tree(world: &World, cookie: &str, ws: Uuid, project: Option<Uuid>) -> Vec<String> {
    let q = project
        .map(|p| format!("?projectId={p}"))
        .unwrap_or_default();
    let (s, v) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/workspaces/{ws}/docs/tree{q}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    node_ids(&v)
}

async fn project_of(world: &World, id: &str) -> Option<Uuid> {
    sqlx::query_scalar("SELECT project_id FROM penfii.doc_pages WHERE id=$1")
        .bind(id.parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sub_page_takes_its_parents_project_and_another_project_is_refused(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-create-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "PT A").await,
        project(world, ws, "PT B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    // No Project given: inherited, at every depth. The same Project given: fine.
    let child = make_doc(world, &c, ws, "Child", json!({"parentId": id(&root)})).await;
    assert_eq!(child["projectId"], json!(a));
    let grand = make_doc(
        world,
        &c,
        ws,
        "Grand",
        json!({"parentId": id(&child), "projectId": a}),
    )
    .await;
    assert_eq!(grand["projectId"], json!(a));
    let seen = tree(world, &c, ws, Some(a)).await;
    for page in [&root, &child, &grand] {
        assert!(seen.contains(&id(page)), "{seen:?}");
    }
    // Another Project, or none where the parent has one... is not a cross-Project tree: refused.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(
            json!({"title": "X", "parentId": id(&root), "projectId": b, "visibility": "WORKSPACE"}),
        ),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_project_mismatch");
    // A tree with no Project stays without one; a Project cannot be put under it.
    let open = make_doc(world, &c, ws, "Open root", json!({})).await;
    let under_open = make_doc(world, &c, ws, "Under open", json!({"parentId": id(&open)})).await;
    assert_eq!(under_open["projectId"], Value::Null);
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(
            json!({"title": "Y", "parentId": id(&open), "projectId": a, "visibility": "WORKSPACE"}),
        ),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_project_mismatch");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_a_root_changes_project_and_it_takes_its_tree_along(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-patch-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "PT A").await,
        project(world, ws, "PT B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    let child = make_doc(world, &c, ws, "Child", json!({"parentId": id(&root)})).await;
    let grand = make_doc(world, &c, ws, "Grand", json!({"parentId": id(&child)})).await;
    // A page under a parent cannot be given another Project alone.
    let (s, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{}", id(&child)),
        Some(json!({"projectId": b})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_project_mismatch");
    assert_eq!(project_of(world, &id(&child)).await, Some(a));
    // The root moves the whole tree, in place: ids, parents and order are kept.
    let (s, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{}", id(&root)),
        Some(json!({"projectId": b})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for page in [&root, &child, &grand] {
        assert_eq!(project_of(world, &id(page)).await, Some(b));
    }
    assert_eq!(tree(world, &c, ws, Some(a)).await.len(), 0);
    assert_eq!(tree(world, &c, ws, Some(b)).await.len(), 3);
    let (_, g) = api(world, "GET", &c, &format!("/v1/docs/{}", id(&grand)), None).await;
    assert_eq!(g["parentId"], json!(id(&child)));
    // And out of every Project.
    let (s, _) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{}", id(&root)),
        Some(json!({"projectId": null})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(project_of(world, &id(&grand)).await, None);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_root_does_not_change_project_over_pages_the_person_cannot_manage_or_a_mixed_tree(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-rights-{}", Uuid::new_v4())).await;
    let a = project(world, ws, "PT A").await;
    let (m1, c1) = member(world, ws, "one").await;
    let (m2, c2) = member(world, ws, "two").await;
    grant(world, a, m1).await;
    grant(world, a, m2).await;
    let root = make_doc(world, &c1, ws, "Mine", json!({})).await;
    // Someone else adds a page under it: the root's creator cannot manage that page.
    let theirs = make_doc(world, &c2, ws, "Theirs", json!({"parentId": id(&root)})).await;
    let (s, v) = api(
        world,
        "PATCH",
        &c1,
        &format!("/v1/docs/{}", id(&root)),
        Some(json!({"projectId": a})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(project_of(world, &id(&root)).await, None);
    assert_eq!(project_of(world, &id(&theirs)).await, None);
    // A tree that already mixes Projects is not overwritten.
    sqlx::query("UPDATE penfii.doc_pages SET project_id=$2 WHERE id=$1")
        .bind(id(&theirs).parse::<Uuid>().unwrap())
        .bind(a)
        .execute(&world.pool)
        .await
        .unwrap();
    let (s, v) = api(
        world,
        "PATCH",
        &world.owner_cookie,
        &format!("/v1/docs/{}", id(&root)),
        Some(json!({"projectId": a})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_project_tree_mixed");
    assert_eq!(project_of(world, &id(&root)).await, None);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_moves_only_under_a_parent_of_its_own_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-move-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "PT A").await,
        project(world, ws, "PT B").await,
    );
    let in_a = make_doc(world, &c, ws, "In A", json!({"projectId": a})).await;
    let in_a2 = make_doc(world, &c, ws, "In A 2", json!({"projectId": a})).await;
    let in_b = make_doc(world, &c, ws, "In B", json!({"projectId": b})).await;
    let loose = make_doc(world, &c, ws, "Loose", json!({})).await;
    let mv = |page: &Value, parent: &Value| {
        let (c, p, parent) = (c.clone(), id(page), parent.clone());
        async move {
            api(
                world,
                "POST",
                &c,
                &format!("/v1/docs/{p}/move"),
                Some(json!({"parentId": parent})),
            )
            .await
        }
    };
    for (page, parent) in [
        (&in_a, json!(id(&in_b))),
        (&in_a, json!(id(&loose))),
        (&loose, json!(id(&in_a))),
    ] {
        let (s, v) = mv(page, &parent).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
        assert_eq!(v["code"], "doc_project_mismatch");
    }
    let (s, v) = mv(&in_a, &json!(id(&in_a2))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // To the top level keeps the page's Project.
    let (s, v) = mv(&in_a, &Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(project_of(world, &id(&in_a)).await, Some(a));
}

async fn conflicts(world: &World, cookie: &str, ws: Uuid) -> Vec<Value> {
    let (s, v) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/workspaces/{ws}/docs/project-conflicts"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v["items"].as_array().unwrap().clone()
}

async fn repair(
    world: &World,
    cookie: &str,
    page: &str,
    parent: &str,
    action: &str,
) -> (StatusCode, Value) {
    api(
        world,
        "POST",
        cookie,
        &format!("/v1/docs/{page}/project-conflict-repair"),
        Some(json!({"parentId": parent, "action": action})),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_tree_from_before_the_rule_is_listed_and_repaired_one_page_at_a_time(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-repair-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "PT A").await,
        project(world, ws, "PT B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    // The reported shape: a sub-page (with its own sub-page) that has no Project under a page that has one.
    let lost = make_doc(world, &c, ws, "Lost", json!({"parentId": id(&root)})).await;
    let lost_child = make_doc(world, &c, ws, "Lost child", json!({"parentId": id(&lost)})).await;
    // And one with another Project of its own.
    let other = make_doc(world, &c, ws, "Other", json!({"parentId": id(&root)})).await;
    for (page, project) in [(&lost, None), (&lost_child, None), (&other, Some(b))] {
        sqlx::query("UPDATE penfii.doc_pages SET project_id=$2 WHERE id=$1")
            .bind(id(page).parse::<Uuid>().unwrap())
            .bind(project)
            .execute(&world.pool)
            .await
            .unwrap();
    }
    assert!(!tree(world, &c, ws, Some(a)).await.contains(&id(&lost)));
    let listed = conflicts(world, &c, ws).await;
    assert_eq!(listed.len(), 2, "{listed:?}");
    let entry = |page: &Value| {
        listed
            .iter()
            .find(|i| i["id"] == page["id"])
            .cloned()
            .unwrap()
    };
    assert_eq!(entry(&lost)["subtreeSize"], 2);
    assert_eq!(entry(&lost)["canAdopt"], true);
    assert_eq!(entry(&other)["canAdopt"], false);
    // Detecting changed nothing.
    assert_eq!(project_of(world, &id(&lost)).await, None);

    // A stale answer (the page is not under that parent) changes nothing.
    let (s, v) = repair(world, &c, &id(&lost), &id(&lost), "ADOPT_PARENT_PROJECT").await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["code"], "doc_project_conflict_changed");
    // A page with a Project of its own is never moved to another by adopting.
    let (s, v) = repair(world, &c, &id(&other), &id(&root), "ADOPT_PARENT_PROJECT").await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_project_explicit");
    assert_eq!(project_of(world, &id(&other)).await, Some(b));
    // Adopt: the page and what is below it take the parent's Project; the tree is whole again.
    let (s, v) = repair(world, &c, &id(&lost), &id(&root), "ADOPT_PARENT_PROJECT").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(project_of(world, &id(&lost_child)).await, Some(a));
    let seen = tree(world, &c, ws, Some(a)).await;
    assert!(
        seen.contains(&id(&lost)) && seen.contains(&id(&lost_child)),
        "{seen:?}"
    );
    // Detach: the other page leaves the tree and keeps its own Project, content and id.
    let (s, v) = repair(world, &c, &id(&other), &id(&root), "DETACH").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(project_of(world, &id(&other)).await, Some(b));
    let (_, got) = api(world, "GET", &c, &format!("/v1/docs/{}", id(&other)), None).await;
    assert_eq!(got["parentId"], Value::Null);
    assert!(tree(world, &c, ws, Some(b)).await.contains(&id(&other)));
    assert!(conflicts(world, &c, ws).await.is_empty());
    // Repaired once, so a second answer is stale.
    let (s, _) = repair(world, &c, &id(&lost), &id(&root), "ADOPT_PARENT_PROJECT").await;
    assert_eq!(s, StatusCode::CONFLICT);
    let audited: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code='doc.project_conflict_repaired'")
        .fetch_one(&world.pool).await.unwrap();
    assert_eq!(audited, 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_conflict_is_listed_and_repaired_only_for_a_person_who_manages_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-who-{}", Uuid::new_v4())).await;
    let a = project(world, ws, "PT A").await;
    let (_, outsider) = member(world, ws, "outsider").await;
    let c = world.owner_cookie.clone();
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    let secret = make_doc(
        world,
        &c,
        ws,
        "Secret",
        json!({"parentId": id(&root), "visibility": "RESTRICTED"}),
    )
    .await;
    sqlx::query("UPDATE penfii.doc_pages SET project_id=NULL WHERE id=$1")
        .bind(id(&secret).parse::<Uuid>().unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(conflicts(world, &c, ws).await.len(), 1);
    // A member who cannot read it sees nothing of it, and repairing it is "not found".
    assert!(conflicts(world, &outsider, ws).await.is_empty());
    let (s, _) = repair(world, &outsider, &id(&secret), &id(&root), "DETACH").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(project_of(world, &id(&secret)).await, None);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_can_change_the_project_of_the_whole_tree_and_the_preview_agrees(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-mvp-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "MP A").await,
        project(world, ws, "MP B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    let child = make_doc(world, &c, ws, "Child", json!({"parentId": id(&root)})).await;
    let target = make_doc(world, &c, ws, "Target", json!({"projectId": b})).await;
    let path = |page: &Value, tail: &str| format!("/v1/docs/{}/{tail}", id(page));

    // The preview says what would happen and changes nothing.
    let body = json!({"parentId": id(&target), "projectId": b});
    let (s, v) = api(
        world,
        "POST",
        &c,
        &path(&root, "move-preview"),
        Some(body.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["ok"], true);
    assert_eq!(v["plan"]["pages"], 2);
    assert_eq!(v["plan"]["changesProject"], true);
    assert_eq!(project_of(world, &id(&root)).await, Some(a));
    assert_eq!(project_of(world, &id(&child)).await, Some(a));

    // A move to a parent of another Project without projectId is refused, and the preview says the same.
    let wrong = json!({"parentId": id(&target)});
    let (s, v) = api(
        world,
        "POST",
        &c,
        &path(&root, "move-preview"),
        Some(wrong.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["ok"], false);
    assert_eq!(v["code"], "doc_project_mismatch");
    let (s, v) = api(world, "POST", &c, &path(&root, "move"), Some(wrong)).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");

    // A failed move changes nothing: the page stays where it was.
    let (s, _) = api(
        world,
        "POST",
        &c,
        &path(&root, "move"),
        Some(json!({"parentId": id(&child), "projectId": b})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(project_of(world, &id(&root)).await, Some(a));

    // The real move takes the tree to the other Project in one call.
    let (s, v) = api(world, "POST", &c, &path(&root, "move"), Some(body)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["plan"]["pages"], 2);
    assert_eq!(project_of(world, &id(&root)).await, Some(b));
    assert_eq!(project_of(world, &id(&child)).await, Some(b));
    let moved: Value = sqlx::query_scalar(
        "SELECT facts FROM penfii.domain_events WHERE target_id=$1 AND event_kind='doc.moved' ORDER BY occurred_at DESC LIMIT 1",
    )
    .bind(id(&root).parse::<Uuid>().unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(moved["oldProjectId"], json!(a));
    assert_eq!(moved["newProjectId"], json!(b));

    // To the top level of no Project: the tree has no Project afterwards.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &path(&root, "move"),
        Some(json!({"parentId": null, "projectId": null})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(project_of(world, &id(&child)).await, None);
}

/// Pages whose Project is not their root's (a mixed tree), over the whole Workspace.
async fn mixed_pages(world: &World, ws: Uuid) -> Vec<(String, Option<Uuid>, Option<Uuid>)> {
    sqlx::query_as(
        "WITH RECURSIVE up AS (
           SELECT id, id AS root FROM penfii.doc_pages WHERE workspace_id=$1 AND parent_id IS NULL AND deleted_at IS NULL
           UNION ALL
           SELECT p.id, up.root FROM penfii.doc_pages p JOIN up ON p.parent_id = up.id WHERE p.deleted_at IS NULL
         ) SELECT p.title, p.project_id, r.project_id FROM up
           JOIN penfii.doc_pages p ON p.id = up.id JOIN penfii.doc_pages r ON r.id = up.root
           WHERE p.project_id IS DISTINCT FROM r.project_id",
    )
    .bind(ws)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

/// Waits until `n` statements of this test's database wait for a lock (the order a race test arranges).
async fn lock_waiters(world: &World, n: i64) {
    for _ in 0..3000 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting >= n {
            return;
        }
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    panic!("{n} statement(s) never waited for a lock");
}

/// PFI-074 #6, PFI-085 #8: a sub-page made while its root changes Project ends in the root's Project. The order is
/// forced: the new page has read its parent and its Project and then waits (a held lock on the membership row of a
/// participant it names) while the root's change starts; then the lock is let go. No tree is left mixed.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sub_page_made_while_its_root_changes_project_ends_in_the_roots_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-race-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "Race A").await,
        project(world, ws, "Race B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    let root_id = id(&root);
    let (peer, _) = member(world, ws, "race-peer").await;

    // Something else holds the participant's membership row: the new page has read its parent but is not written yet.
    let mut hold = world.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM penfii.workspace_members WHERE workspace_id=$1 AND user_id=$2 FOR UPDATE",
    )
    .bind(ws)
    .bind(peer)
    .execute(&mut *hold)
    .await
    .unwrap();
    let create =
        tokio::spawn({
            let (app, c, root_id) = (world.app.clone(), c.clone(), root_id.clone());
            async move {
                super::call(
                &app,
                "POST",
                &format!("/v1/workspaces/{ws}/docs"),
                Some(&c),
                None,
                Some(json!({"title": "Late child", "visibility": "WORKSPACE", "parentId": root_id,
                    "participants": [{"userId": peer, "role": "VIEWER"}]})),
            )
            .await
            }
        });
    lock_waiters(world, 1).await;
    let change = tokio::spawn({
        let (app, c, root_id) = (world.app.clone(), c.clone(), root_id.clone());
        async move {
            super::call(
                &app,
                "PATCH",
                &format!("/v1/docs/{root_id}"),
                Some(&c),
                None,
                Some(json!({"projectId": b})),
            )
            .await
        }
    });
    // The change waits for the new page (it is ordered after it), or, if nothing orders them, it finishes first.
    for _ in 0..3000 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting >= 2 || change.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    hold.rollback().await.unwrap();
    let (created, changed) = (create.await.unwrap(), change.await.unwrap());
    assert_eq!(created.0, StatusCode::CREATED, "{}", created.1);
    assert!(
        changed.0 == StatusCode::OK || changed.1["code"] == "doc_project_tree_mixed",
        "{:?} {}",
        changed.0,
        changed.1
    );
    assert_eq!(
        mixed_pages(world, ws).await,
        Vec::new(),
        "no tree is left mixed"
    );
    let root_project = project_of(world, &root_id).await;
    assert_eq!(project_of(world, &id(&created.1)).await, root_project);
    assert_eq!(
        tree(world, &c, ws, root_project).await.len(),
        2,
        "the tree of the root's Project lists both pages"
    );
}

/// PFI-085 #8: two moves at once that would each be fine alone but together close a loop (X under Y, Y under X). The
/// order is forced: the first move waits for page X (held by the test) while the second one starts; then X is let go.
/// One move is refused, the tree has no loop and every page keeps its root's Project.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn crossed_moves_at_once_never_make_a_loop_or_a_mixed_tree(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-cross-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let a = project(world, ws, "Cross A").await;
    let x = make_doc(world, &c, ws, "X", json!({"projectId": a})).await;
    let y = make_doc(world, &c, ws, "Y", json!({"projectId": a})).await;
    let mv = |page: String, parent: String| {
        let (app, c) = (world.app.clone(), c.clone());
        tokio::spawn(async move {
            super::call(
                &app,
                "POST",
                &format!("/v1/docs/{page}/move"),
                Some(&c),
                None,
                Some(json!({"parentId": parent})),
            )
            .await
        })
    };
    let mut hold = world.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.doc_pages WHERE id=$1 FOR UPDATE")
        .bind(id(&x).parse::<Uuid>().unwrap())
        .execute(&mut *hold)
        .await
        .unwrap();
    let first = mv(id(&x), id(&y));
    lock_waiters(world, 1).await;
    let second = mv(id(&y), id(&x));
    for _ in 0..3000 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting >= 2 || second.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    hold.rollback().await.unwrap();
    let (one, two) = (first.await.unwrap(), second.await.unwrap());
    let ok = [one.0, two.0]
        .iter()
        .filter(|s| **s == StatusCode::OK)
        .count();
    assert_eq!(ok, 1, "{} / {}", one.1, two.1);
    let roots: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_pages WHERE workspace_id=$1 AND parent_id IS NULL AND deleted_at IS NULL",
    )
    .bind(ws)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(roots, 1, "one of X and Y is still a root: no loop");
    assert_eq!(mixed_pages(world, ws).await, Vec::new());
    let listed = tree(world, &c, ws, Some(a)).await;
    assert_eq!(listed.len(), 2, "both pages are reachable in the tree");
}

/// PFI-074 #6: creating a sub-page again with the same Idempotency-Key gives the page made the first time, even after
/// its root changed Project, and makes no second page; the same key with another body is refused.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retried_sub_page_create_returns_the_first_page_and_makes_no_second(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-retry-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "Retry A").await,
        project(world, ws, "Retry B").await,
    );
    let root = make_doc(world, &c, ws, "Root", json!({"projectId": a})).await;
    let body = json!({"title": "Once", "visibility": "WORKSPACE", "parentId": id(&root)});
    let create = |body: Value| {
        let (app, c) = (world.app.clone(), c.clone());
        async move {
            super::call(
                &app,
                "POST",
                &format!("/v1/workspaces/{ws}/docs"),
                Some(&c),
                Some("doc-create-retry"),
                Some(body),
            )
            .await
        }
    };
    let first = create(body.clone()).await;
    assert_eq!(first.0, StatusCode::CREATED, "{}", first.1);
    let (again, at_once) = tokio::join!(create(body.clone()), create(body.clone()));
    for reply in [&again, &at_once] {
        assert!(reply.0.is_success(), "{}", reply.1);
        assert_eq!(reply.1["id"], first.1["id"]);
    }
    let (s, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{}", id(&root)),
        Some(json!({"projectId": b})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let late = create(body.clone()).await;
    assert_eq!(late.1["id"], first.1["id"]);
    assert_eq!(late.1["projectId"], json!(b), "the page as it is now");
    let other =
        create(json!({"title": "Other", "visibility": "WORKSPACE", "parentId": id(&root)})).await;
    assert_eq!(other.0, StatusCode::CONFLICT, "{}", other.1);
    let pages: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_pages WHERE workspace_id=$1 AND title IN ('Once','Other')",
    )
    .bind(ws)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(pages, 1);
    assert_eq!(mixed_pages(world, ws).await, Vec::new());
}

/// PFI-103 (consumers.md, Move): a Doc move changes its place only. The body, its revision and its hash stay exactly as
/// they were, whether the page goes under another parent, to the top, or (as a root) into another Project.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_keeps_the_body_its_revision_and_hash(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("pt-body-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (a, b) = (
        project(world, ws, "PT body A").await,
        project(world, ws, "PT body B").await,
    );
    let body = "## quartz-heading\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n";
    let page = make_doc(
        world,
        &c,
        ws,
        "Moving",
        json!({"projectId": a, "contentMd": body}),
    )
    .await;
    let other = make_doc(world, &c, ws, "Other", json!({"projectId": a})).await;
    let stored = || async {
        sqlx::query_as::<_, (String, i64, String)>(
            "SELECT content_md, revision_no::bigint, content_hash FROM penfii.doc_pages WHERE id=$1",
        )
        .bind(id(&page).parse::<Uuid>().unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };
    let before = stored().await;
    assert_eq!(before.0, body);
    for (step, request) in [
        ("under another page", json!({"parentId": id(&other)})),
        ("to the top", json!({"parentId": null})),
        (
            "into another Project",
            json!({"parentId": null, "projectId": b}),
        ),
    ] {
        let (s, v) = api(
            world,
            "POST",
            &c,
            &format!("/v1/docs/{}/move", id(&page)),
            Some(request),
        )
        .await;
        assert!(s.is_success(), "{step}: {s} {v}");
        assert_eq!(stored().await, before, "{step}");
        let (s, read) = api(world, "GET", &c, &format!("/v1/docs/{}", id(&page)), None).await;
        assert_eq!(s, StatusCode::OK, "{read}");
        assert_eq!(read["contentMd"], body, "{step}");
        assert_eq!(read["revisionNo"], json!(before.1), "{step}");
    }
    assert_eq!(project_of(world, &id(&page)).await, Some(b));
}
