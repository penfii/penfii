//! Docs (the wiki): the tree, restricted pages, comments, versions and references.

use super::inbox::{attention_now, inbox, kinds, member};
use super::search::SearchWorld;
use super::{World, call, invite_member, workspace};
use crate::common::doc;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) async fn api(
    world: &World,
    method: &str,
    cookie: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, value, _) = call(&world.app, method, path, Some(cookie), None, body).await;
    (status, value)
}

/// The legacy JSON document of one paragraph (what the data migration reads).
pub(super) fn page_content(text: &str) -> Value {
    json!({"schema":"penfii.doc","version":1,"blocks":[
        {"id":Uuid::new_v4().to_string(),"type":"paragraph","props":{},"content":[{"type":"text","text":text,"styles":{}}],"children":[]}]})
}

/// A page body as Markdown: one paragraph, the text escaped so it reads literally.
pub(super) fn page_md(text: &str) -> Value {
    json!(penfii_core::legacy_markdown::escape_plain(text))
}

pub(super) async fn make_doc(
    world: &World,
    cookie: &str,
    ws: Uuid,
    title: &str,
    extra: Value,
) -> Value {
    let mut body = json!({"title": title, "visibility": "WORKSPACE", "contentMd": page_md(title)});
    if let (Some(map), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
        for (k, v) in extra {
            map.insert(k.clone(), v.clone());
        }
    }
    let (s, v) = api(
        world,
        "POST",
        cookie,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(body),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v
}

pub(super) fn node_ids(tree: &Value) -> Vec<String> {
    tree["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn t44_t46_docs_tree_refuses_cycles_deletes_subtrees_and_templates_are_copies(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p63-tree-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let a = make_doc(world, &c, ws, "A", json!({})).await;
    let a_id = a["id"].as_str().unwrap().to_owned();
    let b = make_doc(world, &c, ws, "B", json!({"parentId": a_id})).await;
    let b_id = b["id"].as_str().unwrap().to_owned();
    let cc = make_doc(world, &c, ws, "C", json!({"parentId": b_id})).await;
    let c_id = cc["id"].as_str().unwrap().to_owned();

    // Moving A under its own descendant is refused as a rule, and nothing changes.
    for target in [&b_id, &c_id, &a_id] {
        let (s, v) = api(
            world,
            "POST",
            &c,
            &format!("/v1/docs/{a_id}/move"),
            Some(json!({"parentId": target})),
        )
        .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
        assert_eq!(v["code"], "doc_cycle");
    }
    let (_, tree) = api(
        world,
        "GET",
        &c,
        &format!("/v1/workspaces/{ws}/docs/tree"),
        None,
    )
    .await;
    let node = |id: &str| {
        tree["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(node(&a_id)["parentId"], Value::Null);
    assert_eq!(node(&b_id)["parentId"], json!(a_id));
    // A legal move: C goes to the top, before A.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{c_id}/move"),
        Some(json!({"parentId": null, "beforeId": a_id})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, tree) = api(
        world,
        "GET",
        &c,
        &format!("/v1/workspaces/{ws}/docs/tree"),
        None,
    )
    .await;
    let node = |id: &str| {
        tree["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(node(&c_id)["parentId"], Value::Null);
    assert!(node(&c_id)["position"].as_i64() < node(&a_id)["position"].as_i64());

    // Deleting A removes A and B from the tree at once; C was moved out and stays.
    let (s, _) = api(world, "DELETE", &c, &format!("/v1/docs/{a_id}"), None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, tree) = api(
        world,
        "GET",
        &c,
        &format!("/v1/workspaces/{ws}/docs/tree"),
        None,
    )
    .await;
    assert_eq!(node_ids(&tree), vec![c_id.clone()]);
    // The pages are in the trash: not in the tree, and read-only for the person who may still read them.
    for gone in [&a_id, &b_id] {
        let (s, page) = api(world, "GET", &c, &format!("/v1/docs/{gone}"), None).await;
        assert_eq!(s, StatusCode::OK, "{page}");
        assert_eq!(page["rights"]["edit"], false);
        assert!(page["trash"].is_object(), "{page}");
    }
    let deleted: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_pages WHERE workspace_id=$1 AND deleted_at IS NOT NULL",
    )
    .bind(ws)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(deleted, 2, "the trash keeps the rows");

    // T46: a template is a copy of the content at that moment.
    let (s, tpl) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/doc-templates"),
        Some(json!({"name":"주간 회의", "fromDocId": c_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{tpl}");
    let tpl_id = tpl["id"].as_str().unwrap().to_owned();
    let (s, page) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(json!({"title":"From template","visibility":"WORKSPACE","templateId": tpl_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{page}");
    assert_eq!(page["contentMd"], "C");
    // Changing the source page's stored content later changes neither the template nor the copy.
    sqlx::query("UPDATE penfii.doc_pages SET content_md = 'changed' WHERE id=$1")
        .bind(Uuid::parse_str(&c_id).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let stored: String =
        sqlx::query_scalar("SELECT content_md FROM penfii.doc_templates WHERE id=$1")
            .bind(Uuid::parse_str(&tpl_id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(stored, "C");
    let (_, again) = api(
        world,
        "GET",
        &c,
        &format!("/v1/docs/{}", page["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(again["contentMd"], "C");
    let (s, list) = api(
        world,
        "GET",
        &c,
        &format!("/v1/workspaces/{ws}/doc-templates"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 1);
    // template xor content
    let (s, _) = api(world, "POST", &c, &format!("/v1/workspaces/{ws}/docs"), Some(json!({"title":"x","visibility":"WORKSPACE","templateId": tpl_id, "contentMd": page_md("y")}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // Bad content is a rule violation with the code of the rule (CONTRACT 5): a NUL character here.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(json!({"title":"x","visibility":"WORKSPACE","contentMd": "a\u{0}b"})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "body_invalid_character");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn t8_t9_t10_restricted_docs_are_visible_to_participants_only(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p63-restricted-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (admin_id, admin) = invite_member(world, ws, "ADMIN").await;
    let (bob_id, bob) = member(world, ws, "bob").await;
    let (carol_id, carol) = member(world, ws, "carol").await;
    let _ = (admin_id, carol_id);
    // A member creates a restricted page and takes bob in.
    let page = make_doc(
        world,
        &carol,
        ws,
        "비공개 계획",
        json!({
        "visibility": "RESTRICTED", "participants": [{"userId": bob_id, "role": "EDITOR"}]}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_owned();
    assert_eq!(page["myRole"], "MANAGER");
    for (who, cookie) in [("carol", &carol), ("bob", &bob)] {
        let (s, v) = api(world, "GET", cookie, &format!("/v1/docs/{id}"), None).await;
        assert_eq!(s, StatusCode::OK, "{who} {v}");
    }
    // Not a participant: a plain member, the Workspace admin and the Workspace owner all get 404.
    for (who, cookie) in [("owner", &owner), ("admin", &admin)] {
        let (s, _) = api(world, "GET", cookie, &format!("/v1/docs/{id}"), None).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{who}");
        let (_, tree) = api(
            world,
            "GET",
            cookie,
            &format!("/v1/workspaces/{ws}/docs/tree"),
            None,
        )
        .await;
        assert!(
            !node_ids(&tree).contains(&id),
            "{who} must not see it in the tree"
        );
        let (s, _) = api(
            world,
            "GET",
            cookie,
            &format!("/v1/docs/{id}/comments"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = api(
            world,
            "PUT",
            cookie,
            &format!("/v1/docs/{id}/participants"),
            Some(json!({"participants":[{"userId": admin_id, "role":"MANAGER"}]})),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::NOT_FOUND,
            "{who} cannot take over a restricted page"
        );
        let (s, _) = api(world, "DELETE", cookie, &format!("/v1/docs/{id}"), None).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
    }
    // A reference to it resolves to nothing for them and to a title for participants.
    let (_, resolved) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/workspaces/{ws}/references/resolve"),
        Some(json!({"items":[{"kind":"DOC","id": id}]})),
    )
    .await;
    assert_eq!(
        resolved["items"][0],
        json!({"kind":"DOC","id": id,"available": false})
    );
    let (_, resolved) = api(
        world,
        "POST",
        &bob,
        &format!("/v1/workspaces/{ws}/references/resolve"),
        Some(json!({"items":[{"kind":"DOC","id": id}]})),
    )
    .await;
    assert_eq!(resolved["items"][0]["title"], "비공개 계획");

    // T9: removing bob takes effect at once.
    let (s, v) = api(
        world,
        "PUT",
        &carol,
        &format!("/v1/docs/{id}/participants"),
        Some(json!({"participants":[{"userId": carol_id, "role":"MANAGER"}]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, _) = api(world, "GET", &bob, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // A restricted page must keep a manager.
    let (s, v) = api(
        world,
        "PUT",
        &carol,
        &format!("/v1/docs/{id}/participants"),
        Some(json!({"participants":[{"userId": bob_id, "role":"EDITOR"}],
            "expectedParticipants":[{"userId": carol_id, "role":"MANAGER"}]})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_manager_required");

    // A page that is open to the Workspace is managed by the owner/admin too, and closing it to
    // RESTRICTED needs a manager participant. Members read it; a stranger from another
    // Workspace never does.
    let open = make_doc(world, &carol, ws, "열린 문서", json!({})).await;
    let open_id = open["id"].as_str().unwrap().to_owned();
    let (s, _) = api(world, "GET", &bob, &format!("/v1/docs/{open_id}"), None).await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = api(
        world,
        "PUT",
        &admin,
        &format!("/v1/docs/{open_id}/visibility"),
        Some(json!({"visibility":"RESTRICTED"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "admin manages an open page: {v}");
    // The admin just closed it on carol (the creator is a MANAGER participant); admin is out now.
    let (s, _) = api(world, "GET", &admin, &format!("/v1/docs/{open_id}"), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND, "no automatic read after closing");
    let (s, _) = api(world, "GET", &bob, &format!("/v1/docs/{open_id}"), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let other_ws = workspace(world, &format!("p63-other-{}", Uuid::new_v4())).await;
    let (s, _) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{other_ws}/docs/tree"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (_, other_tree) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/workspaces/{other_ws}/docs/tree"),
        None,
    )
    .await;
    assert!(node_ids(&other_tree).is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn t4_t33_page_metadata_never_fails_on_a_version_and_content_has_no_rest_write(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p63-meta-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let page = make_doc(world, &c, ws, "Draft", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    assert_eq!(page["revisionNo"], 1);
    // Two renames, both from a client that knows nothing about the current state.
    let (s, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"title":"One"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"title":"Two"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        v["revisionNo"], 3,
        "each changing title is one materialized revision"
    );
    // The same title again changes nothing and bumps nothing.
    let (_, v) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"title":"Two"})),
    )
    .await;
    assert_eq!(v["revisionNo"], 3);
    // Moving and visibility changes do not touch revision_no.
    let (_, other) = (0, make_doc(world, &c, ws, "Other", json!({})).await);
    api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/move"),
        Some(json!({"parentId": other["id"]})),
    )
    .await;
    let (_, v) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(v["revisionNo"], 3);
    // There is no content write, and an expectedRevision is not an accepted field.
    for body in [
        json!({"contentMd": page_md("x")}),
        json!({"title":"x","expectedRevision": 1}),
        json!({"revisionNo": 1}),
    ] {
        let (s, v) = api(world, "PATCH", &c, &format!("/v1/docs/{id}"), Some(body)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    let (s, _) = api(
        world,
        "PUT",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"contentMd": page_md("x")})),
    )
    .await;
    assert_eq!(s, StatusCode::METHOD_NOT_ALLOWED);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn t24_a_doc_comment_notifies_only_mentioned_people_who_can_read_the_page(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p63-comment-{}", Uuid::new_v4())).await;
    let (alice_id, alice) = member(world, ws, "alice").await;
    let (bob_id, bob) = member(world, ws, "bob").await;
    let (carol_id, carol) = member(world, ws, "carol").await;
    let page = make_doc(
        world,
        &alice,
        ws,
        "회의록",
        json!({
        "visibility": "RESTRICTED", "participants": [{"userId": bob_id, "role": "EDITOR"}]}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_owned();
    // carol cannot read the page, so she cannot comment on it.
    let (s, _) = api(
        world,
        "POST",
        &carol,
        &format!("/v1/docs/{id}/comments"),
        Some(json!({"bodyMd": "hi"})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // alice mentions bob (can read), carol (cannot) and herself.
    let body = json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"mention","attrs":{"occurrenceId":Uuid::new_v4(),"kind":"USER","userId":bob_id}},
        {"type":"mention","attrs":{"occurrenceId":Uuid::new_v4(),"kind":"USER","userId":carol_id}},
        {"type":"mention","attrs":{"occurrenceId":Uuid::new_v4(),"kind":"USER","userId":alice_id}},
        {"type":"text","text":" 확인 부탁"}]}]});
    let (s, comment) = api(
        world,
        "POST",
        &alice,
        &format!("/v1/docs/{id}/comments"),
        Some(json!({"bodyMd": crate::common::md_doc(&(body), false)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{comment}");
    attention_now(ws, world).await;
    let bob_inbox = inbox(world, &bob, ws, "").await;
    assert_eq!(kinds(&bob_inbox), vec!["mention.user"], "{bob_inbox}");
    assert_eq!(bob_inbox["items"][0]["subject"]["kind"], "DOC");
    assert_eq!(bob_inbox["items"][0]["subject"]["title"], "회의록");
    assert_eq!(bob_inbox["items"][0]["link"]["docId"], json!(id));
    assert!(
        kinds(&inbox(world, &carol, ws, "").await).is_empty(),
        "carol cannot read the page"
    );
    assert!(
        kinds(&inbox(world, &alice, ws, "").await).is_empty(),
        "no notice for yourself"
    );
    // Handling the event again adds nothing.
    sqlx::query("UPDATE penfii.consumer_receipts SET state='PENDING' WHERE consumer='inbox' AND event_id IN (SELECT event_id FROM penfii.domain_events WHERE workspace_id=$1 AND event_kind='doc.comment_created')").bind(ws).execute(&world.pool).await.unwrap();
    attention_now(ws, world).await;
    assert_eq!(kinds(&inbox(world, &bob, ws, "").await).len(), 1);
    // Listing, editing and deleting.
    let (s, list) = api(world, "GET", &bob, &format!("/v1/docs/{id}/comments"), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    let cid = comment["id"].as_str().unwrap().to_owned();
    let (s, _) = api(
        world,
        "PATCH",
        &bob,
        &format!("/v1/docs/{id}/comments/{cid}"),
        Some(json!({"bodyMd": "hijack"})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "only the author edits");
    let (s, _) = api(
        world,
        "PATCH",
        &alice,
        &format!("/v1/docs/{id}/comments/{cid}"),
        Some(doc("edited")),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::BAD_REQUEST,
        "the body must be wrapped as {{body}}"
    );
    let (s, v) = api(
        world,
        "PATCH",
        &alice,
        &format!("/v1/docs/{id}/comments/{cid}"),
        Some(json!({"bodyMd": "edited"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, _) = api(
        world,
        "DELETE",
        &bob,
        &format!("/v1/docs/{id}/comments/{cid}"),
        None,
    )
    .await;
    assert_eq!(
        s,
        StatusCode::FORBIDDEN,
        "a participant who is not a manager cannot delete"
    );
    let (s, _) = api(
        world,
        "DELETE",
        &alice,
        &format!("/v1/docs/{id}/comments/{cid}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, list) = api(world, "GET", &bob, &format!("/v1/docs/{id}/comments"), None).await;
    assert!(list["items"].as_array().unwrap().is_empty());
}

//  the `doc` kind
pub(super) fn doc_with(blocks: Value) -> Value {
    json!({"schema":"penfii.doc","version":1,"blocks": blocks})
}

pub(super) fn para(text: &str) -> Value {
    json!({"id": Uuid::new_v4().to_string(), "type":"paragraph", "props":{}, "content":[{"type":"text","text":text,"styles":{}}], "children":[]})
}

pub(super) async fn make_doc_with(
    world: &World,
    cookie: &str,
    ws: Uuid,
    title: &str,
    blocks: Value,
    extra: Value,
) -> String {
    let mut body = json!({"title": title, "visibility": "WORKSPACE", "contentMd": crate::common::md_doc(&(doc_with(blocks)), true)});
    if let (Some(map), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
        for (k, v) in extra {
            map.insert(k.clone(), v.clone());
        }
    }
    let (s, v) = api(
        world,
        "POST",
        cookie,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(body),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v["id"].as_str().unwrap().to_owned()
}

pub(super) async fn indexed_count(sw: &SearchWorld, kind: &str, workspace_id: Uuid) -> i64 {
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();
    let (_, body) = sw
        .engine
        .indexer
        .client
        .admin(
            penfii_core::search::client::Method::GET,
            &format!("/{}/_count", sw.engine.indexer.client.alias(kind)),
            Some(&json!({"query":{"term":{"workspaceId": workspace_id}}})),
        )
        .await
        .unwrap();
    body["count"].as_i64().unwrap_or(-1)
}

pub(super) async fn events_of(pool: &PgPool, target: Uuid) -> Vec<penfii_core::events::EventRow> {
    use sqlx::Row;
    sqlx::query("SELECT event_id,seq,workspace_id,target_kind,target_id,target_version,event_kind,actor_user_id,command_id,facts,security_context,occurred_at FROM penfii.domain_events WHERE target_id=$1 ORDER BY seq")
        .bind(target)
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .map(|r| penfii_core::events::EventRow {
            event_id: r.get("event_id"), seq: r.get("seq"), workspace_id: r.get("workspace_id"),
            target_kind: r.get("target_kind"), target_id: r.get("target_id"), target_version: r.get("target_version"),
            kind: r.get("event_kind"), actor_user_id: r.get("actor_user_id"), command_id: r.get("command_id"),
            facts: r.get("facts"), security_context: r.get("security_context"), occurred_at: r.get("occurred_at"),
        })
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_lists_readable_docs_that_reference_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("doc-refs-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (carol_id, carol) = member(world, ws, "carol").await;
    let (_, bob) = member(world, ws, "bob").await;
    let target = make_doc(world, &owner, ws, "대상", json!({})).await;
    let target_id = target["id"].as_str().unwrap();
    let link = || {
        json!({"contentMd": crate::common::md_doc(&(doc_with(json!([{
            "id":"r","type":"paragraph","props":{},
            "content":[{"type":"text","text":"see ","styles":{}},{"type":"reference","props":{"kind":"DOC","id": target_id}}],
            "children":[]
        }]))), true)})
    };
    let public_source = make_doc(world, &owner, ws, "공개 출처", link()).await;
    let hidden = make_doc(
        world,
        &carol,
        ws,
        "숨은 출처",
        json!({
            "visibility": "RESTRICTED",
            "participants": [{"userId": carol_id, "role": "EDITOR"}],
            "contentMd": link()["contentMd"].clone(),
        }),
    )
    .await;
    let _ = make_doc(
        world,
        &owner,
        ws,
        "티켓만",
        json!({"contentMd": crate::common::md_doc(&(doc_with(json!([para("no doc link")]))), true)}),
    )
    .await;

    let (s, listed) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{target_id}/references"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{listed}");
    let titles: Vec<&str> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["공개 출처"], "{listed}");
    assert_eq!(listed["items"][0]["sourceId"], public_source["id"]);
    assert_eq!(listed["items"][0]["sourceKind"], "DOC");

    let (s, seen) = api(
        world,
        "GET",
        &carol,
        &format!("/v1/docs/{target_id}/references"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    let carol_titles: Vec<&str> = seen["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap())
        .collect();
    assert!(carol_titles.contains(&"공개 출처"), "{seen}");
    assert!(carol_titles.contains(&"숨은 출처"), "{seen}");
    assert!(!titles.contains(&"숨은 출처"));

    let secret = make_doc(
        world,
        &carol,
        ws,
        "비공개 대상",
        json!({"visibility":"RESTRICTED","participants":[{"userId": carol_id, "role":"MANAGER"}]}),
    )
    .await;
    let secret_id = secret["id"].as_str().unwrap();
    let (s, _) = api(
        world,
        "GET",
        &bob,
        &format!("/v1/docs/{secret_id}/references"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let _ = hidden;
}

// Wiki Save and Versions
pub(super) async fn save_doc(
    world: &World,
    cookie: &str,
    id: &str,
    revision: i64,
    title: &str,
    text: &str,
) -> (StatusCode, Value) {
    api(
        world,
        "PUT",
        cookie,
        &format!("/v1/docs/{id}/content"),
        Some(
            json!({"expectedRevisionNo": revision, "title": title, "contentMd": penfii_core::legacy_markdown::escape_plain(text)}),
        ),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_title_is_required_to_create_rename_and_save(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-title-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    for title in ["", "   "] {
        let (s, v) = api(
            world,
            "POST",
            &c,
            &format!("/v1/workspaces/{ws}/docs"),
            Some(json!({"title": title, "visibility": "WORKSPACE"})),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    let page = make_doc(world, &c, ws, "Named", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    let (s, _) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"title": " "})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = save_doc(world, &c, &id, 1, "  ", "x").await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (_, v) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(
        (v["title"].as_str(), v["revisionNo"].as_i64()),
        (Some("Named"), Some(1)),
        "a refused Save changes nothing"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_save_replaces_the_page_checks_the_revision_and_creates_no_version(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-save-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let (_, bob_cookie) = invite_member(world, ws, "MEMBER").await;
    let page = make_doc(world, &c, ws, "Plan", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    assert_eq!(page["revisionNo"], 1);
    assert_eq!(page["latestVersionNo"], Value::Null);
    assert_eq!(page["hasUnversionedChanges"], true);

    let (s, v) = save_doc(world, &c, &id, 1, "Plan v2", "first").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        (v["title"].as_str(), v["revisionNo"].as_i64()),
        (Some("Plan v2"), Some(2))
    );
    assert_eq!(v["contentMd"].as_str().unwrap_or_default(), "first");
    // Saving the same thing again is a no-op: no revision, no change.
    let (_, v) = save_doc(world, &c, &id, 2, "Plan v2", "first").await;
    assert_eq!(v["revisionNo"], 2);
    // A second person who still holds revision 1 is refused and told the current one.
    let (s, v) = save_doc(world, &bob_cookie, &id, 1, "Plan v2", "bob").await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["code"], "version_conflict");
    assert_eq!(v["currentRevision"], 2);
    let (_, v) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(v["contentMd"].as_str().unwrap_or_default(), "first");
    // Saves are not History.
    let (s, v) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions"), None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(v["items"].as_array().unwrap().is_empty(), "{v}");
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_versions WHERE page_id=$1")
            .bind(Uuid::parse_str(&id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(count, 0);

    // A person who cannot read the page learns nothing; the title and content are untouched.
    let restricted = make_doc(world, &c, ws, "Secret", json!({"visibility":"RESTRICTED"})).await;
    let rid = restricted["id"].as_str().unwrap().to_owned();
    let (s, _) = save_doc(world, &bob_cookie, &rid, 1, "Hacked", "x").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = api(
        world,
        "POST",
        &bob_cookie,
        &format!("/v1/docs/{rid}/versions"),
        Some(json!({"expectedRevisionNo": 1})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_versions_are_made_only_on_request_and_never_change(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-ver-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let page = make_doc(world, &c, ws, "Spec", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    let pid = Uuid::parse_str(&id).unwrap();

    // The first Version of a page that never had one (also what every existing page looks like).
    let (s, v1) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 1})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v1}");
    assert_eq!(v1["versionNo"], 1);
    assert_eq!(v1["isCurrent"], true);
    // Nothing changed since: a second Version would be a duplicate.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 1})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_version_unchanged");
    let (_, p) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(
        (
            p["latestVersionNo"].as_i64(),
            p["hasUnversionedChanges"].as_bool()
        ),
        (Some(1), Some(false))
    );

    // Several Saves, no Version; the saved page now differs from Version 1.
    for (rev, text) in [(1, "a"), (2, "ab"), (3, "abc")] {
        let (s, _) = save_doc(world, &c, &id, rev, "Spec", text).await;
        assert_eq!(s, StatusCode::OK);
    }
    let (_, p) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(
        (
            p["revisionNo"].as_i64(),
            p["hasUnversionedChanges"].as_bool()
        ),
        (Some(4), Some(true))
    );
    let (_, list) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions"), None).await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    // A stale revision cannot freeze a page it has not seen.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 2})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    let (s, v2) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 4})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v2}");
    assert_eq!(v2["versionNo"], 2);

    // History: newest first; each Version keeps the title and content it froze.
    let (_, list) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions"), None).await;
    let numbers: Vec<i64> = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["versionNo"].as_i64().unwrap())
        .collect();
    assert_eq!(numbers, vec![2, 1]);
    assert_eq!(list["items"][0]["isCurrent"], true);
    assert_eq!(list["items"][1]["isCurrent"], false);
    let (_, one) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions/1"), None).await;
    assert_eq!(one["contentMd"].as_str().unwrap_or_default(), "Spec");
    let (_, two) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions/2"), None).await;
    assert_eq!(two["contentMd"].as_str().unwrap_or_default(), "abc");
    let (s, _) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions/9"), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Restore = read a Version, then Save it as the next state. History is only ever added to.
    let (s, v) = save_doc(
        world,
        &c,
        &id,
        4,
        "Spec",
        one["contentMd"].as_str().unwrap_or_default(),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v3) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 5})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v3}");
    assert_eq!(v3["versionNo"], 3);
    // The restored content equals Version 1's, yet it is a new Version because Version 2 differs.
    let (_, one_again) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions/1"), None).await;
    // Same text, same title: the saved page equals Version 1 again (Markdown is compared as text), so it is
    // current once more; nothing else of the Version changed.
    let mut expected = one.clone();
    expected["isCurrent"] = json!(true);
    assert_eq!(one_again, expected);

    // Immutable in the database as well.
    for statement in [
        "UPDATE penfii.doc_versions SET title='x' WHERE page_id=$1",
        "DELETE FROM penfii.doc_versions WHERE page_id=$1",
    ] {
        assert!(
            sqlx::query(statement)
                .bind(pid)
                .execute(&world.pool)
                .await
                .is_err(),
            "{statement}"
        );
    }
}

/// Makes a page look like one the old model left behind: an empty title. The title trigger refuses
/// new blank titles, so the row is written with triggers off for this session only.
async fn make_untitled(world: &World, page_id: Uuid) {
    let mut tx = world.pool.begin().await.unwrap();
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.doc_pages SET title='' WHERE id=$1")
        .bind(page_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_existing_pages_without_versions_or_with_empty_titles_still_work(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-legacy-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let page = make_doc(world, &c, ws, "Old", json!({})).await;
    let other = make_doc(world, &c, ws, "Other", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    let pid = Uuid::parse_str(&id).unwrap();
    make_untitled(world, pid).await;
    let (_, v) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(v["title"], "");
    assert_eq!(v["latestVersionNo"], Value::Null);
    // The old row stays as it is: unrelated changes (move, visibility) are not blocked by its title.
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/move"),
        Some(json!({"parentId": other["id"]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = api(
        world,
        "PUT",
        &c,
        &format!("/v1/docs/{id}/visibility"),
        Some(json!({"visibility":"RESTRICTED"})),
    )
    .await;
    assert!(s.is_success(), "{v}");
    // It cannot be saved, renamed or versioned without a title.
    let (s, _) = save_doc(world, &c, &id, 1, "", "x").await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = api(
        world,
        "PATCH",
        &c,
        &format!("/v1/docs/{id}"),
        Some(json!({"title":""})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (_, cur) = api(world, "GET", &c, &format!("/v1/docs/{id}"), None).await;
    let rev = cur["revisionNo"].as_i64().unwrap();
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": rev})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "doc_title_required");
    // With a title everything works like on a new page.
    let (s, v) = save_doc(world, &c, &id, rev, "Titled now", "x").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": rev + 1})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_the_database_refuses_a_blank_title_but_not_unrelated_changes_to_an_old_one(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-trigger-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let page = make_doc(world, &c, ws, "Named", json!({})).await;
    let pid = Uuid::parse_str(page["id"].as_str().unwrap()).unwrap();
    assert!(
        sqlx::query("UPDATE penfii.doc_pages SET title='  ' WHERE id=$1")
            .bind(pid)
            .execute(&world.pool)
            .await
            .is_err()
    );
    assert!(sqlx::query("INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content,content_schema_version,content_hash,created_by) SELECT $1,workspace_id,'',visibility,content,1,content_hash,created_by FROM penfii.doc_pages WHERE id=$2")
        .bind(Uuid::new_v4()).bind(pid).execute(&world.pool).await.is_err());
    make_untitled(world, pid).await;
    sqlx::query(
        "UPDATE penfii.doc_pages SET position = position + 1, updated_at = now() WHERE id=$1",
    )
    .bind(pid)
    .execute(&world.pool)
    .await
    .expect("an old untitled row can still be updated");
    sqlx::query("UPDATE penfii.doc_pages SET title='' WHERE id=$1")
        .bind(pid)
        .execute(&world.pool)
        .await
        .expect("setting the same blank title is not a change");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn wiki_a_version_keeps_the_files_it_names_so_a_restore_can_bring_them_back(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-files-{}", Uuid::new_v4())).await;
    let c = world.owner_cookie.clone();
    let page = make_doc(world, &c, ws, "Figure", json!({})).await;
    let id = page["id"].as_str().unwrap().to_owned();
    let pid = Uuid::parse_str(&id).unwrap();
    let file_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'도면.png',5,'image/png','AVAILABLE',$4)")
        .bind(file_id).bind(ws).bind(format!("wiki/{file_id}")).bind(world.owner_id).execute(&world.pool).await.unwrap();
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/files"),
        Some(json!({"fileId": file_id})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let with_image = |text: &str| {
        json!({"schema":"penfii.doc","version":1,"blocks":[
        {"id":"3f1c1d0e-6b7a-4c3a-9d55-0a1b2c3d4e5f","type":"image","props":{"url": format!("/v1/files/{file_id}/content"),"name":"도면.png"},"children":[]},
        {"id":"4f1c1d0e-6b7a-4c3a-9d55-0a1b2c3d4e5f","type":"paragraph","props":{},"content":[{"type":"text","text":text,"styles":{}}],"children":[]}]})
    };
    let path = format!("/v1/docs/{id}/content");
    let put = |rev: i64, content: Value| {
        let path = path.clone();
        let c = c.clone();
        async move {
            api(
                world,
                "PUT",
                &c,
                &path,
                Some(json!({"expectedRevisionNo": rev, "title":"Figure","contentMd": crate::common::md_doc(&(content), true)})),
            )
            .await
        }
    };
    let (s, v) = put(1, with_image("a")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = api(
        world,
        "POST",
        &c,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": 2})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.doc_version_files WHERE page_id=$1 AND version_no=1 AND file_id=$2").bind(pid).bind(file_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(kept, 1);
    // The page stops using the file and the grace period passes.
    let (s, _) = put(2, doc_with(json!([para("no image now")]))).await;
    assert_eq!(s, StatusCode::OK);
    sqlx::query("UPDATE penfii.doc_page_files SET attached_at = now() - interval '30 days', unreferenced_since = now() - interval '30 days' WHERE page_id=$1").bind(pid).execute(&world.pool).await.unwrap();
    let (s, _) = put(3, doc_with(json!([para("still no image")]))).await;
    assert_eq!(s, StatusCode::OK);
    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_page_files WHERE page_id=$1 AND file_id=$2",
    )
    .bind(pid)
    .bind(file_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(
        left, 1,
        "a Version still names the file, so it stays attached"
    );
    // Restore = read the Version, Save it: the image is still there.
    let (_, v1) = api(world, "GET", &c, &format!("/v1/docs/{id}/versions/1"), None).await;
    let (s, v) = put(4, v1["contentMd"].clone()).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(
        v["contentMd"]
            .as_str()
            .unwrap()
            .contains(&format!("penfii:file/{file_id}")),
        "the file node survived the Restore: {v}"
    );
}

/// A File on a Doc comment is as visible as the live comment on a page the person can read: the
/// other readers of an open page see it, a person who may not read a restricted page does not, and a
/// deleted comment's file is nobody's (not even the uploader's, as if it were a loose upload).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_on_a_doc_comment_is_visible_to_the_readers_of_the_page_only(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (reader_id, _) = member(world, ws, "dcf-reader").await;
    let owner = world.owner_cookie.clone();
    let open_page = make_doc(world, &owner, ws, "dcf open", json!({})).await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let restricted_page = make_doc_with(
        world,
        &owner,
        ws,
        "dcf restricted",
        json!([para("x")]),
        json!({"visibility":"RESTRICTED","participants":[]}),
    )
    .await;
    let mut ids = Vec::new();
    for (page, name) in [
        (&open_page, "open.txt"),
        (&restricted_page, "restricted.txt"),
    ] {
        let comment = Uuid::new_v4();
        let file = Uuid::new_v4();
        sqlx::query("INSERT INTO penfii.doc_comments(id,page_id,author_id,body,body_md) VALUES($1,$2,$3,'{}'::jsonb,'')")
            .bind(comment)
            .bind(Uuid::parse_str(page).unwrap())
            .bind(world.owner_id)
            .execute(&world.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,$4,9,'text/plain','AVAILABLE',$5)")
            .bind(file)
            .bind(ws)
            .bind(format!("dcf/{file}"))
            .bind(name)
            .bind(world.owner_id)
            .execute(&world.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO penfii.doc_comment_files(id,comment_id,file_id) VALUES($1,$2,$3)")
            .bind(Uuid::new_v4())
            .bind(comment)
            .bind(file)
            .execute(&world.pool)
            .await
            .unwrap();
        ids.push((comment, file));
    }
    let (open_comment, open_file) = ids[0];
    let (_, restricted_file) = ids[1];
    let visible = |who: Uuid| {
        let pool = world.pool.clone();
        async move {
            let mut conn = pool.acquire().await.unwrap();
            penfii_core::visibility::files(&mut conn, who, &[open_file, restricted_file])
                .await
                .unwrap()
        }
    };
    // The reader sees the open page's file and not the restricted page's; the owner sees both.
    let seen = visible(reader_id).await;
    assert!(
        seen.contains(&open_file) && !seen.contains(&restricted_file),
        "{seen:?}"
    );
    let seen = visible(world.owner_id).await;
    assert!(
        seen.contains(&open_file) && seen.contains(&restricted_file),
        "{seen:?}"
    );
    // A deleted comment's file is closed to everyone, the uploader included.
    sqlx::query("UPDATE penfii.doc_comments SET deleted_at=now() WHERE id=$1")
        .bind(open_comment)
        .execute(&world.pool)
        .await
        .unwrap();
    for who in [reader_id, world.owner_id] {
        assert!(!visible(who).await.contains(&open_file));
    }
}

/// FEA-178: the page's layout (full width) is a setting of the page: off for old and new pages, the same for
/// every reader, changeable only with the edit right, and apart from the content, the revision and the Versions.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_can_be_shown_at_full_width_without_touching_its_content_or_revision(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("wiki-wide-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (viewer_id, viewer) = member(world, ws, "vera").await;
    let (_, editor) = member(world, ws, "eddy").await;
    let page = make_doc(
        world,
        &owner,
        ws,
        "Wide",
        json!({"visibility": "RESTRICTED", "participants": [{"userId": viewer_id, "role": "VIEWER"}]}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_owned();
    let other = make_doc(world, &owner, ws, "Other", json!({})).await;
    let other_id = other["id"].as_str().unwrap().to_owned();
    // New pages start with it off.
    assert_eq!(page["fullWidth"], false);
    assert_eq!(other["fullWidth"], false);
    let before = page["updatedAt"].clone();

    // The manager turns it on; the answer and every later read say so, whoever reads.
    let (s, v) = api(
        world,
        "PATCH",
        &owner,
        &format!("/v1/docs/{id}"),
        Some(json!({"fullWidth": true})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["fullWidth"], true);
    assert_eq!(
        v["revisionNo"], page["revisionNo"],
        "the layout is not part of the revision"
    );
    assert_eq!(v["content"], page["content"]);
    assert_eq!(v["updatedAt"], before, "and not an edit of the page");
    let (_, read) = api(world, "GET", &viewer, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(read["fullWidth"], true);
    // Other pages are independent.
    let (_, read) = api(world, "GET", &owner, &format!("/v1/docs/{other_id}"), None).await;
    assert_eq!(read["fullWidth"], false);

    // Nobody without the edit right can change it, directly or with another change; nothing moves.
    for body in [
        json!({"fullWidth": false}),
        json!({"fullWidth": false, "title": "x"}),
    ] {
        let (s, v) = api(
            world,
            "PATCH",
            &viewer,
            &format!("/v1/docs/{id}"),
            Some(body),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    }
    // Someone who cannot read the page learns nothing.
    let (s, _) = api(
        world,
        "PATCH",
        &editor,
        &format!("/v1/docs/{id}"),
        Some(json!({"fullWidth": false})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // A value of the wrong type or another unknown field is refused.
    for body in [
        json!({"fullWidth": "yes"}),
        json!({"fullWidth": true, "layout": 1}),
    ] {
        let (s, _) = api(
            world,
            "PATCH",
            &owner,
            &format!("/v1/docs/{id}"),
            Some(body),
        )
        .await;
        assert!(s.is_client_error(), "{s}");
    }
    let (_, read) = api(world, "GET", &owner, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(read["fullWidth"], true);

    // A draft that started before the change still saves against the revision it started from; the save keeps the layout.
    let (s, saved) = save_doc(world, &owner, &id, 1, "Wide", "draft text").await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["fullWidth"], true);
    assert_eq!(
        saved["contentMd"].as_str().unwrap_or_default(),
        "draft text"
    );
    // Turning it off again changes no revision either, and the saved text is still there.
    let (_, off) = api(
        world,
        "PATCH",
        &owner,
        &format!("/v1/docs/{id}"),
        Some(json!({"fullWidth": false})),
    )
    .await;
    assert_eq!(off["fullWidth"], false);
    assert_eq!(off["revisionNo"], saved["revisionNo"]);

    // Versions: neither creating nor restoring one changes the layout, and the layout makes no Version.
    api(
        world,
        "PATCH",
        &owner,
        &format!("/v1/docs/{id}"),
        Some(json!({"fullWidth": true})),
    )
    .await;
    let (s, _) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{id}/versions"),
        Some(json!({"expectedRevisionNo": saved["revisionNo"]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let versions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_versions WHERE page_id=$1")
            .bind(Uuid::parse_str(&id).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(versions, 1);
    let (_, read) = api(world, "GET", &owner, &format!("/v1/docs/{id}"), None).await;
    assert_eq!(read["fullWidth"], true);
    // An existing page from before the column is a page with it off: the column default is the old layout.
    sqlx::query("ALTER TABLE penfii.doc_pages ALTER COLUMN full_width SET DEFAULT false")
        .execute(&world.pool)
        .await
        .unwrap();
    let default: bool = sqlx::query_scalar("SELECT full_width FROM penfii.doc_pages WHERE id=$1")
        .bind(Uuid::parse_str(&other_id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert!(!default);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_restricted_doc_edits_are_bound_to_viewer_and_revision(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, "qa-markdown-restricted").await;
    let owner = &world.owner_cookie;
    let (editor_id, editor) = invite_member(world, ws, "MEMBER").await;
    let (other_id, other) = invite_member(world, ws, "MEMBER").await;
    let docs = format!("/v1/workspaces/{ws}/docs");
    let (status, hidden) = api(
        world,
        "POST",
        owner,
        &docs,
        Some(json!({
            "title": "Hidden document title", "visibility": "RESTRICTED"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{hidden}");
    let target = hidden["id"].as_str().unwrap();
    let raw = format!("Start [doc](penfii:doc/{target}) end.");
    let (status, shared) = api(
        world,
        "POST",
        owner,
        &docs,
        Some(json!({
            "title": "Shared", "visibility": "WORKSPACE", "contentMd": raw,
            "participants": [
                {"userId": editor_id, "role": "EDITOR"},
                {"userId": other_id, "role": "EDITOR"}
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{shared}");
    let path = format!("/v1/docs/{}", shared["id"].as_str().unwrap());
    let read = |cookie| crate::common::request("GET", &path, Some(cookie), None, None);
    let visible = crate::common::send(&world.app, read(owner)).await;
    let masked = crate::common::send(&world.app, read(&editor)).await;
    assert_eq!(visible.status, StatusCode::OK, "{}", visible.body);
    assert_eq!(masked.status, StatusCode::OK, "{}", masked.body);
    assert_eq!(visible.body["contentMd"], raw);
    let rendered = masked.body["contentMd"].as_str().unwrap();
    assert!(
        rendered.starts_with("Start [restricted](penfii:restricted/"),
        "{rendered}"
    );
    assert!(!rendered.contains(target), "{rendered}");
    let expected_etag = format!(
        "\"{}\"",
        penfii_core::markdown_migration::sha256_hex(rendered)
    );
    assert_eq!(masked.header("etag"), Some(expected_etag.as_str()));
    assert_ne!(visible.header("etag"), masked.header("etag"));
    let content = format!("{path}/content");
    let save = |text: &str, revision| json!({"title":"Shared", "contentMd":text, "expectedRevisionNo":revision});
    let duplicate = format!("{rendered} {rendered}");
    let forgery = rendered.replace("penfii:restricted/", "penfii:restricted/x");
    for (cookie, body, code) in [
        (&editor, duplicate.as_str(), "restricted_token_invalid"),
        (&editor, forgery.as_str(), "restricted_token_invalid"),
        (&other, rendered, "restricted_token_invalid"),
        (&editor, raw.as_str(), "reference_forbidden"),
    ] {
        let (status, value) = api(world, "PUT", cookie, &content, Some(save(body, 1))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
        assert_eq!(value["code"], code, "{value}");
        assert!(!value.to_string().contains(target));
    }
    let changed = rendered.replace("Start", "Changed");
    let (status, updated) = api(world, "PUT", &editor, &content, Some(save(&changed, 1))).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["revisionNo"], 2);
    assert!(!updated.to_string().contains(target));
    let visible = crate::common::send(&world.app, read(owner)).await;
    assert_eq!(visible.body["contentMd"], raw.replace("Start", "Changed"));
    let (status, conflict) = api(world, "PUT", &editor, &content, Some(save(&forgery, 1))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    assert_eq!(conflict["code"], "version_conflict");
    let (status, removed) = api(world, "PUT", &editor, &content, Some(save("Removed.", 2))).await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    assert_eq!(removed["contentMd"], "Removed.");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_file_resolution_respects_visibility_and_workspace(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, "qa-markdown-file-resolution").await;
    let other_ws = workspace(world, "qa-md-other").await;
    let (_, member) = invite_member(world, ws, "MEMBER").await;
    let file = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'private.png',5,'image/png','AVAILABLE',$4)")
        .bind(file).bind(ws).bind(file.to_string()).bind(world.owner_id).execute(&pool).await.unwrap();
    let record = Uuid::new_v4();
    let body = json!({"items": [{"kind":"FILE", "id":file},{"kind":"RECORD","id":record}]});
    let path = format!("/v1/workspaces/{ws}/references/resolve");
    let (status, own) = api(
        world,
        "POST",
        &world.owner_cookie,
        &path,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{own}");
    assert_eq!(own["items"][0]["fileKind"], "image");
    assert_eq!(own["items"][0]["filename"], "private.png");
    assert_eq!(own["items"][0]["byteSize"], 5);
    assert_eq!(
        own["items"][1],
        json!({"kind":"RECORD", "id":record, "available":false})
    );
    let unavailable = json!({"kind":"FILE", "id":file, "available":false});
    let (status, result) = api(world, "POST", &member, &path, Some(body.clone())).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["items"][0], unavailable);
    let other_path = format!("/v1/workspaces/{other_ws}/references/resolve");
    let (status, result) = api(world, "POST", &world.owner_cookie, &other_path, Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["items"][0], unavailable);
}

/// M33 (PFI-100 #3): a template is edited and deleted by its creator or a Workspace admin, from the version that was
/// read; hidden references survive an edit by someone who cannot read them, and a template still carries no files.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn templates_are_edited_and_deleted_by_their_creator_or_an_admin_from_the_version_read(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-template-edit-{}", Uuid::new_v4())).await;
    let owner = &world.owner_cookie;
    let (_, admin) = invite_member(world, ws, "ADMIN").await;
    let (_, member) = invite_member(world, ws, "MEMBER").await;
    let templates = format!("/v1/workspaces/{ws}/doc-templates");
    let hidden = make_doc(
        world,
        owner,
        ws,
        "Hidden",
        json!({"visibility": "RESTRICTED"}),
    )
    .await;
    let target = hidden["id"].as_str().unwrap().to_owned();
    let raw = format!("Start [doc](penfii:doc/{target}) end.");
    let source = make_doc(world, owner, ws, "Source", json!({"contentMd": raw})).await;
    let (s, made) = api(
        world,
        "POST",
        owner,
        &templates,
        Some(json!({"name": "Weekly", "fromDocId": source["id"]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{made}");
    assert_eq!(made["version"], 1);
    let path = format!("{templates}/{}", made["id"].as_str().unwrap());
    let edit = |body: Value| api(world, "PATCH", owner, &path, Some(body));

    // A member who did not make it may read it, but neither change nor delete it; nothing changes.
    for (method, body) in [
        ("PATCH", Some(json!({"name": "Mine", "expectedVersion": 1}))),
        ("DELETE", None),
    ] {
        let (s, v) = api(world, method, &member, &path, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {v}");
    }
    let (s, list) = api(world, "GET", &member, &templates, None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(list[0]["name"], "Weekly");
    assert_eq!(list[0]["version"], 1);

    // Nothing to change, or a name out of bounds, is refused.
    for body in [
        json!({"expectedVersion": 1}),
        json!({"name": "  ", "expectedVersion": 1}),
        json!({"name": "x".repeat(101), "expectedVersion": 1}),
    ] {
        let (s, v) = edit(body).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }

    // The creator renames it: a new version, the content unchanged.
    let (s, renamed) = edit(json!({"name": " Weekly sync ", "expectedVersion": 1})).await;
    assert_eq!(s, StatusCode::OK, "{renamed}");
    assert_eq!(renamed["name"], "Weekly sync");
    assert_eq!(renamed["version"], 2);
    assert_eq!(renamed["contentMd"], raw);
    // An edit from the version before is a conflict that names the current one, and writes nothing.
    let (s, stale) = edit(json!({"name": "Late", "expectedVersion": 1})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
    assert_eq!(stale["code"], "version_conflict");
    assert_eq!(stale["currentVersion"], 2);

    // An admin who cannot read the hidden page sees it as a placeholder, edits around it, and the reference stays.
    let (s, seen) = api(world, "GET", &admin, &path, None).await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    let masked = seen["contentMd"].as_str().unwrap().to_owned();
    assert!(
        masked.starts_with("Start [restricted](penfii:restricted/"),
        "{masked}"
    );
    assert!(!masked.contains(&target));
    let (s, v) = api(
        world,
        "PATCH",
        &admin,
        &path,
        Some(json!({"contentMd": raw, "expectedVersion": 2})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "reference_forbidden");
    let (s, v) = api(
        world,
        "PATCH",
        &admin,
        &path,
        Some(json!({"contentMd": masked.replace("penfii:restricted/", "penfii:restricted/x"), "expectedVersion": 2})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "restricted_token_invalid");
    let (s, by_admin) = api(
        world,
        "PATCH",
        &admin,
        &path,
        Some(json!({"contentMd": masked.replace("Start", "Changed"), "expectedVersion": 2})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{by_admin}");
    assert_eq!(by_admin["version"], 3);
    assert!(!by_admin.to_string().contains(&target));
    let (_, read) = api(world, "GET", owner, &path, None).await;
    assert_eq!(read["contentMd"], raw.replace("Start", "Changed"));
    // A placeholder of an earlier version is not accepted any more.
    let (s, v) = api(
        world,
        "PATCH",
        &admin,
        &path,
        Some(json!({"contentMd": masked, "expectedVersion": 3})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "restricted_token_invalid");
    // What the editor sends after a conflict: their words with the placeholder of the version they read again.
    let (_, latest) = api(world, "GET", &admin, &path, None).await;
    let moved = latest["contentMd"]
        .as_str()
        .unwrap()
        .replace("Changed", "Start");
    assert_ne!(moved, masked, "a placeholder belongs to one version");
    let (s, v) = api(
        world,
        "PATCH",
        &admin,
        &path,
        Some(json!({"contentMd": moved, "expectedVersion": 3})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["version"], 4);
    let (_, read) = api(world, "GET", owner, &path, None).await;
    assert_eq!(read["contentMd"], raw);

    // A file the editor cannot use is refused like in any body (a template carries no files of its own).
    let (s, filed) = edit(json!({"contentMd": format!("See [plan.pdf](penfii:file/{}).", Uuid::new_v4()), "expectedVersion": 4})).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{filed}");
    assert_eq!(filed["code"], "file_unusable");
    // A page made from it takes the new text.
    let (_, now) = api(world, "GET", owner, &templates, None).await;
    let version = now[0]["version"].clone();
    let (s, plain) = edit(json!({"contentMd": "# Agenda", "expectedVersion": version})).await;
    assert_eq!(s, StatusCode::OK, "{plain}");
    let (s, page) = api(
        world,
        "POST",
        owner,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(json!({"title": "From it", "visibility": "WORKSPACE", "templateId": made["id"]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{page}");
    assert_eq!(page["contentMd"], "# Agenda");

    // The admin deletes it; it is gone for edits too.
    let (s, _) = api(world, "DELETE", &admin, &path, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = edit(json!({"name": "Back", "expectedVersion": plain["version"]})).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

/// A page may hold 4 MiB (`PENFII_DOC_MAX_CONTENT_BYTES`): the routes that take such a text read a body of that
/// size, the others keep the 2 MiB limit, and what is over either is answered in the usual JSON shape.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_takes_the_documented_size_and_a_refused_body_says_so_in_json(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let c = world.owner_cookie.clone();
    let text = "a line of a long page\n\n".repeat(100_000);
    assert!(text.len() > 2_100_000);

    let made = make_doc(world, &c, ws, "large", json!({"contentMd": text})).await;
    let id = made["id"].as_str().unwrap();
    let save = |revision: i64, content: String| {
        let body = json!({"expectedRevisionNo": revision, "title": "large", "contentMd": content});
        let c = c.clone();
        async move {
            api(
                world,
                "PUT",
                &c,
                &format!("/v1/docs/{id}/content"),
                Some(body),
            )
            .await
        }
    };
    let (status, saved) = save(made["revisionNo"].as_i64().unwrap(), format!("{text}more")).await;
    assert_eq!(status, StatusCode::OK, "{}", saved["code"]);
    let revision = saved["revisionNo"].as_i64().unwrap();

    let (status, template) = api(
        world,
        "POST",
        &c,
        &format!("/v1/workspaces/{ws}/doc-templates"),
        Some(json!({"name": "large", "fromDocId": id})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{}", template["code"]);
    let (status, patched) = api(
        world,
        "PATCH",
        &c,
        &format!(
            "/v1/workspaces/{ws}/doc-templates/{}",
            template["id"].as_str().unwrap()
        ),
        Some(json!({"contentMd": text, "expectedVersion": template["version"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", patched["code"]);

    // One byte over the page's size: the text's own refusal, as before.
    let (status, refused) = save(revision, "a".repeat(4_194_304 + 1)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "body_too_large");

    // A body over what the route reads.
    let (status, refused) = save(revision, "a".repeat(13 * 1024 * 1024)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{refused}");
    assert_eq!(refused["code"], "body_too_large");
    assert_eq!(refused["limitBytes"], 3 * 4_194_304 + 64 * 1024);

    // Every other route keeps its limit, a webhook post included.
    for (method, path) in [
        ("POST", format!("/v1/workspaces/{ws}/projects")),
        ("POST", "/v1/hooks/no-such-credential".to_owned()),
    ] {
        let (status, refused) = api(world, method, &c, &path, Some(json!({"name": text}))).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{path} {refused}");
        assert_eq!(refused["code"], "body_too_large", "{path}");
        assert_eq!(refused["limitBytes"], 2 * 1024 * 1024, "{path}");
    }
}
