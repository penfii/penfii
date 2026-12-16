//! What points at a Doc (PFI-095): Docs and Tickets that really name it, one entry per source, only what the caller may read.

use super::docs::{api, make_doc, page_md};
use super::inbox::member;
use super::{World, call, post_as, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn blocks(extra: Value) -> Value {
    json!({"schema":"penfii.doc","version":1,"blocks":[{
        "id": Uuid::new_v4().to_string(), "type":"paragraph", "props":{},
        "content": [{"type":"text","text":"see ","styles":{}}, extra], "children":[]}]})
}

fn native(target: &str) -> Value {
    blocks(json!({"type":"reference","props":{"kind":"DOC","id":target}}))
}

fn link(target: &str, ws: Uuid) -> Value {
    blocks(
        json!({"type":"link","href":format!("/w/{ws}/docs?doc={target}"),"content":[{"type":"text","text":"x","styles":{}}]}),
    )
}

fn rich(target: &str) -> Value {
    json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"reference","attrs":{"kind":"DOC","id":target}}]}]})
}

async fn list(world: &World, cookie: &str, target: &str, kind: &str) -> Value {
    let query = if kind.is_empty() {
        String::new()
    } else {
        format!("?kind={kind}")
    };
    let (s, v) = api(
        world,
        "GET",
        cookie,
        &format!("/v1/docs/{target}/references{query}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

fn titles(v: &Value) -> Vec<String> {
    let mut t: Vec<String> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["title"].as_str().unwrap().to_owned())
        .collect();
    t.sort();
    t
}

async fn project(world: &World, ws: Uuid, name: &str) -> String {
    let (s, v) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v["id"].as_str().unwrap().to_owned()
}

async fn ticket(world: &World, project: &str, title: &str, description: Value) -> Value {
    let (s, v) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/tickets"),
        &Uuid::new_v4().to_string(),
        json!({"title": title, "descriptionMd": crate::common::md_doc(&(description), false)}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v
}

async fn save(world: &World, id: &str, rev: i64, title: &str, content: Value) {
    let (s, v) = api(
        world,
        "PUT",
        &world.owner_cookie,
        &format!("/v1/docs/{id}/content"),
        Some(json!({"expectedRevisionNo": rev, "title": title, "contentMd": crate::common::md_doc(&(content), true)})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_lists_the_docs_and_tickets_that_really_name_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("backrefs-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let p = project(world, ws, "Alpha").await;
    let target = make_doc(world, &owner, ws, "대상", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();

    // Docs: a native reference named twice counts once; a link inside the app counts; an external URL, plain text and a
    // page that only sits next to the target do not.
    let twice = {
        let mut c = native(&t);
        let again = native(&t)["blocks"][0].clone();
        c["blocks"].as_array_mut().unwrap().push(again);
        c
    };
    make_doc(
        world,
        &owner,
        ws,
        "본문 두 번",
        json!({"contentMd": crate::common::md_doc(&(twice), true)}),
    )
    .await;
    make_doc(
        world,
        &owner,
        ws,
        "앱 링크",
        json!({"contentMd": crate::common::md_doc(&(link(&t, ws)), true)}),
    )
    .await;
    make_doc(world, &owner, ws, "외부 URL", json!({"contentMd": crate::common::md_doc(&(blocks(json!({"type":"link","href":format!("https://example.com/w/{ws}/docs?doc={t}"),"content":[{"type":"text","text":"x","styles":{}}]}))), true)})).await;
    make_doc(
        world,
        &owner,
        ws,
        "문자열만",
        json!({"contentMd": page_md(&format!("doc id {t}"))}),
    )
    .await;
    make_doc(world, &owner, ws, "자기 자신 아님", json!({})).await;
    let child = make_doc(world, &owner, ws, "자식 참조 없음", json!({"parentId": t})).await;
    let child_ref = make_doc(
        world,
        &owner,
        ws,
        "자식 참조 있음",
        json!({"parentId": t, "contentMd": crate::common::md_doc(&(native(&t)), true)}),
    )
    .await;
    // Comments: a Doc whose only mention is in a comment.
    let commented = make_doc(world, &owner, ws, "댓글 출처", json!({})).await;
    let cid = commented["id"].as_str().unwrap();
    let (s, comment) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{cid}/comments"),
        Some(json!({"bodyMd": crate::common::md_doc(&(rich(&t)), false)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{comment}");
    // The target's own reference to itself is not listed.
    let rev = target["revisionNo"].as_i64().unwrap_or(1);
    save(world, &t, rev, "대상", native(&t)).await;

    // Tickets: description, comment, and a ticket that names nothing.
    let by_desc = ticket(world, &p, "설명 티켓", native(&t)).await;
    let by_comment = ticket(world, &p, "댓글 티켓", json!({})).await;
    ticket(world, &p, "무관 티켓", json!({})).await;
    let kid = by_comment["id"].as_str().unwrap();
    let (s, tc) = post_as(
        world,
        &owner,
        &format!("/v1/tickets/{kid}/comments"),
        &Uuid::new_v4().to_string(),
        json!({"bodyMd": crate::common::md_doc(&(rich(&t)), false)}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{tc}");

    let docs = list(world, &owner, &t, "DOC").await;
    assert_eq!(
        titles(&docs),
        vec!["댓글 출처", "본문 두 번", "앱 링크", "자식 참조 있음"],
        "{docs}"
    );
    assert_eq!(docs["count"], 4);
    let _ = child;
    let tickets = list(world, &owner, &t, "TICKET").await;
    assert_eq!(
        titles(&tickets),
        vec!["댓글 티켓", "설명 티켓"],
        "{tickets}"
    );
    assert_eq!(tickets["count"], 2);
    assert!(!tickets["items"][0]["key"].as_str().unwrap().is_empty());
    assert_eq!(by_desc["title"], "설명 티켓");
    let all = list(world, &owner, &t, "").await;
    assert_eq!(all["count"], 6, "no kind lists both groups");

    // The last reference of a source going away removes the source; a partial removal keeps it.
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!(
            "/v1/docs/{cid}/comments/{}",
            comment["id"].as_str().unwrap()
        ),
        None,
    )
    .await;
    assert!(s.is_success(), "{s}");
    save(
        world,
        child_ref["id"].as_str().unwrap(),
        1,
        "자식 참조 있음",
        page_md("no more"),
    )
    .await;
    let docs = list(world, &owner, &t, "DOC").await;
    assert_eq!(titles(&docs), vec!["본문 두 번", "앱 링크"], "{docs}");
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/tickets/{kid}/comments/{}", tc["id"].as_str().unwrap()),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert!(s.is_success(), "{s}");
    let tickets = list(world, &owner, &t, "TICKET").await;
    assert_eq!(titles(&tickets), vec!["설명 티켓"], "{tickets}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn sources_the_caller_may_not_read_are_neither_listed_nor_counted(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("backrefs-acl-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (carol_id, carol) = member(world, ws, "carol").await;
    let (_, bob) = member(world, ws, "bob").await;
    let target = make_doc(world, &owner, ws, "대상", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();
    let open = make_doc(
        world,
        &owner,
        ws,
        "공개 출처",
        json!({"contentMd": crate::common::md_doc(&(native(&t)), true)}),
    )
    .await;
    let hidden = make_doc(
        world, &carol, ws, "제한 출처",
        json!({"visibility":"RESTRICTED","participants":[{"userId": carol_id,"role":"EDITOR"}],"contentMd": crate::common::md_doc(&(native(&t)), true)}),
    )
    .await;
    let secret_commented = make_doc(
        world,
        &carol,
        ws,
        "제한 댓글 출처",
        json!({"visibility":"RESTRICTED","participants":[{"userId": carol_id,"role":"EDITOR"}]}),
    )
    .await;
    let sid = secret_commented["id"].as_str().unwrap();
    let (s, c) = api(
        world,
        "POST",
        &carol,
        &format!("/v1/docs/{sid}/comments"),
        Some(json!({"bodyMd": crate::common::md_doc(&(rich(&t)), false)})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{c}");

    let seen_by_bob = list(world, &bob, &t, "DOC").await;
    assert_eq!(titles(&seen_by_bob), vec!["공개 출처"]);
    assert_eq!(
        seen_by_bob["count"], 1,
        "a restricted source is not counted either"
    );
    let seen_by_carol = list(world, &carol, &t, "DOC").await;
    assert_eq!(seen_by_carol["count"], 3);
    let _ = hidden;

    // Taking the permission away takes the source away from that reader at once; nothing is stored per reader.
    let (s, v) = api(
        world,
        "PUT",
        &owner,
        &format!("/v1/docs/{}/visibility", open["id"].as_str().unwrap()),
        Some(json!({"visibility":"RESTRICTED"})),
    )
    .await;
    assert!(s.is_success(), "{v}");
    let after = list(world, &bob, &t, "DOC").await;
    assert_eq!(after["count"], 0, "{after}");
    assert!(after["items"].as_array().unwrap().is_empty());

    // A Ticket of a Project the caller cannot read is not listed or counted.
    let p = project(world, ws, "Hidden").await;
    ticket(world, &p, "숨은 티켓", native(&t)).await;
    let owner_view = list(world, &owner, &t, "TICKET").await;
    assert_eq!(owner_view["count"], 1);
    let bob_view = list(world, &bob, &t, "TICKET").await;
    assert_eq!(bob_view["count"], 0, "{bob_view}");

    // A target the caller cannot read answers as missing, with no list.
    let (s, _) = api(
        world,
        "GET",
        &bob,
        &format!("/v1/docs/{}/references", hidden["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_or_trashing_a_source_removes_it_and_restoring_brings_it_back(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("backrefs-del-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let p = project(world, ws, "Alpha").await;
    let target = make_doc(world, &owner, ws, "대상", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();
    let source = make_doc(
        world,
        &owner,
        ws,
        "출처 문서",
        json!({"contentMd": crate::common::md_doc(&(native(&t)), true)}),
    )
    .await;
    let tk = ticket(world, &p, "출처 티켓", native(&t)).await;
    let tid = tk["id"].as_str().unwrap();
    assert_eq!(list(world, &owner, &t, "TICKET").await["count"], 1);

    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{tid}/commands/trash"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(list(world, &owner, &t, "TICKET").await["count"], 0);
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{tid}/commands/restore-from-trash"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(list(world, &owner, &t, "TICKET").await["count"], 1);

    let (s, v) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/docs/{}", source["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert!(s.is_success(), "{v}");
    assert_eq!(list(world, &owner, &t, "DOC").await["count"], 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn many_sources_page_with_a_cursor_and_the_count_stays_exact(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("backrefs-page-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let target = make_doc(world, &owner, ws, "대상", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();
    for i in 0..7 {
        make_doc(
            world,
            &owner,
            ws,
            &format!("출처 {i}"),
            json!({"contentMd": crate::common::md_doc(&(native(&t)), true)}),
        )
        .await;
    }
    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let path = match &cursor {
            Some(c) => format!("/v1/docs/{t}/references?kind=DOC&limit=3&cursor={c}"),
            None => format!("/v1/docs/{t}/references?kind=DOC&limit=3"),
        };
        let (s, page) = api(world, "GET", &owner, &path, None).await;
        assert_eq!(s, StatusCode::OK, "{page}");
        assert_eq!(page["count"], 7);
        seen.extend(titles(&page));
        match page["nextCursor"].as_str() {
            Some(c) => cursor = Some(c.to_owned()),
            None => break,
        }
    }
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), 7);
    let (s, _) = api(
        world,
        "GET",
        &owner,
        &format!("/v1/docs/{t}/references?kind=NOPE"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

/// CONTRACT 2.2 rule 5 (PFI-095): an in-app Doc link counts whether it was copied from the Docs screen, from a Project's
/// Docs tab, or as a full address of this instance (its public URL); the same path on another host or scheme does not.
/// Counting only: the stored text keeps the plain link as written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn project_tab_and_absolute_links_of_this_instance_count_and_other_hosts_do_not(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-backrefs-forms-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let p = project(world, ws, "qa-forms").await;
    let target = make_doc(world, &owner, ws, "qa-대상", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();
    let origin = crate::common::PUBLIC_ORIGIN;
    for (title, markdown) in [
        (
            "qa-프로젝트 탭",
            format!("[x](/w/{ws}/projects/{p}/docs?doc={t})"),
        ),
        (
            "qa-전체 주소",
            format!("[x]({origin}/w/{ws}/docs?doc={t}#top)"),
        ),
        (
            "qa-다른 호스트",
            format!("[x](https://elsewhere.example.com/w/{ws}/docs?doc={t})"),
        ),
        (
            "qa-다른 스킴",
            format!("[x](http://penfii.example.com/w/{ws}/docs?doc={t})"),
        ),
    ] {
        let created = make_doc(world, &owner, ws, title, json!({"contentMd": markdown})).await;
        // Stored as written: the link is not rewritten or turned into a reference.
        let (s, read) = api(
            world,
            "GET",
            &owner,
            &format!("/v1/docs/{}", created["id"].as_str().unwrap()),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{read}");
        assert_eq!(read["contentMd"], json!(markdown));
    }
    let (s, made) = post_as(
        world,
        &owner,
        &format!("/v1/projects/{p}/tickets"),
        &Uuid::new_v4().to_string(),
        json!({"title": "qa-티켓 전체 주소", "descriptionMd": format!("see [x]({origin}/w/{ws}/projects/{p}/docs?x=1&doc={t})")}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{made}");

    let docs = list(world, &owner, &t, "DOC").await;
    assert_eq!(
        titles(&docs),
        vec!["qa-전체 주소", "qa-프로젝트 탭"],
        "{docs}"
    );
    assert_eq!(docs["count"], 2);
    let tickets = list(world, &owner, &t, "TICKET").await;
    assert_eq!(titles(&tickets), vec!["qa-티켓 전체 주소"], "{tickets}");
}

/// PFI-102 #10: chat is never a back-reference. A channel message, a thread reply, a DM and an edit that name a Doc
/// (a `penfii:doc` link and an in-app address) are stored with the link, and the Doc's references stay empty; a Ticket
/// naming it is the control that the list works.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn chat_messages_that_name_a_doc_never_become_its_back_references(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("chat-backrefs-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let target = make_doc(world, &owner, ws, "대화에서 언급", json!({})).await;
    let t = target["id"].as_str().unwrap().to_owned();
    let naming = format!("see [doc](penfii:doc/{t}) and [x](/w/{ws}/docs?doc={t})");
    let room = super::channel(world, ws, "backref-room", "PUBLIC").await;
    let (peer, _) = member(world, ws, "backref-peer").await;
    let (s, dm) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/workspaces/{ws}/dms"),
        Some(json!({"userIds": [world.owner_id, peer]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();

    let (s, root) = super::send(world, &owner, room, &naming, None, None).await;
    assert_eq!(s, StatusCode::CREATED, "{root}");
    let root_id: Uuid = root["id"].as_str().unwrap().parse().unwrap();
    let (s, reply) = super::send(world, &owner, room, &naming, Some(root_id), None).await;
    assert_eq!(s, StatusCode::CREATED, "{reply}");
    let (s, direct) = super::send(world, &owner, dm, &naming, None, None).await;
    assert_eq!(s, StatusCode::CREATED, "{direct}");
    let (s, plain) = super::send(world, &owner, room, "nothing yet", None, None).await;
    assert_eq!(s, StatusCode::CREATED, "{plain}");
    let (s, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/messages/{}", plain["id"].as_str().unwrap()),
        Some(&owner),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedVersion": 1, "bodyMd": naming})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{edited}");
    for message in [&root, &reply, &direct, &edited] {
        assert!(
            message["bodyMd"]
                .as_str()
                .unwrap()
                .contains(&format!("penfii:doc/{t}")),
            "{message}"
        );
    }

    let all = list(world, &owner, &t, "").await;
    assert_eq!(all["count"], 0, "{all}");
    assert_eq!(all["items"], json!([]), "{all}");
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_backrefs WHERE target_doc_id=$1")
            .bind(t.parse::<Uuid>().unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(rows, 0, "no back-reference row of any kind for chat");

    // Control: a Ticket naming the same Doc is listed.
    let p = project(world, ws, "Control").await;
    ticket(world, &p, "티켓 대조", native(&t)).await;
    let all = list(world, &owner, &t, "").await;
    assert_eq!(titles(&all), vec!["티켓 대조"], "{all}");
}
