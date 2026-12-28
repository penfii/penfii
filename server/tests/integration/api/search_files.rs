//! Files in Doc bodies and on Doc comments in search, where a file result opens, and how many
//! PostgreSQL statements showing a page of results takes.

use super::docs::{api, indexed_count, make_doc_with, para};
use super::inbox::member;
use super::search::{SearchWorld, find, index_now, search_world, titles};
use super::{World, call, channel, grant, make_ticket, new_project, send, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// A finished upload of the owner's, bound nowhere yet.
async fn new_file(world: &World, ws: Uuid, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,$4,7,'application/octet-stream','AVAILABLE',$5)")
        .bind(id)
        .bind(ws)
        .bind(format!("sf/{id}"))
        .bind(name)
        .bind(world.owner_id)
        .execute(&world.pool)
        .await
        .unwrap();
    id
}

fn file_block(file: Uuid, name: &str) -> Value {
    json!({"id": Uuid::new_v4().to_string(), "type":"file",
        "props":{"url": format!("/v1/files/{file}/content"), "name": name}, "children":[]})
}

/// Saves the page's body as the owner and returns the new revision.
async fn save_body(world: &World, page: &str, revision: i64, blocks: Value) -> i64 {
    let (s, v) = api(
        world,
        "PUT",
        &world.owner_cookie,
        &format!("/v1/docs/{page}/content"),
        Some(json!({"expectedRevisionNo": revision, "title": "page",
            "contentMd": crate::common::md_doc(&json!({"schema":"penfii.doc","version":1,"blocks": blocks}), true)})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v["revisionNo"].as_i64().unwrap()
}

async fn attach_to_page(world: &World, page: &str, file: Uuid) {
    let (s, v) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/docs/{page}/files"),
        Some(json!({"fileId": file})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
}

fn only(body: &Value) -> &Value {
    let results = body["results"].as_array().expect("results");
    assert_eq!(results.len(), 1, "{body}");
    &results[0]
}

fn result_ids(body: &Value) -> Vec<String> {
    body["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap().to_owned())
        .collect()
}

/// Rebuilds the file index from PostgreSQL and checks it against the rebuild count.
async fn rebuild_files(sw: &SearchWorld) {
    sw.engine.indexer.request_reindex("file").await.unwrap();
    sw.engine.indexer.backfill("file").await.unwrap();
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn files_in_a_doc_body_and_on_doc_comments_are_found_by_the_pages_readers_only(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let owner = world.owner_cookie.clone();
    let ws = workspace(world, &format!("sf-docs-{}", Uuid::new_v4())).await;
    let (reader_id, reader) = member(world, ws, "sf-reader").await;
    let (_, plain) = member(world, ws, "sf-plain").await;
    let (removed_id, removed) = member(world, ws, "sf-removed").await;
    let other_ws = workspace(world, &format!("sf-other-{}", Uuid::new_v4())).await;
    let (_, stranger) = member(world, other_ws, "sf-stranger").await;

    let page = make_doc_with(
        world,
        &owner,
        ws,
        "sf plan",
        json!([para("plan")]),
        json!({"visibility":"RESTRICTED","participants":[
            {"userId": reader_id, "role":"VIEWER"}, {"userId": removed_id, "role":"VIEWER"}]}),
    )
    .await;
    let page_id: Uuid = page.parse().unwrap();
    let body_file = new_file(world, ws, "sfbody-blueprint.pdf").await;
    let pending = new_file(world, ws, "sfbody-pending.pdf").await;
    attach_to_page(world, &page, body_file).await;
    attach_to_page(world, &page, pending).await;
    let revision = save_body(
        world,
        &page,
        1,
        json!([
            para("see the drawing"),
            file_block(body_file, "sfbody-blueprint.pdf")
        ]),
    )
    .await;
    let comment_file = new_file(world, ws, "sfcomment-minutes.txt").await;
    let (s, comment) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{page}/comments"),
        Some(json!({"bodyMd": "minutes attached", "fileIds": [comment_file]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{comment}");
    let comment_id = comment["id"].as_str().unwrap().to_owned();
    // A page any member reads, deleted later.
    let open_page =
        make_doc_with(world, &owner, ws, "sf open", json!([para("x")]), json!({})).await;
    let open_file = new_file(world, ws, "sfgone-chart.png").await;
    attach_to_page(world, &open_page, open_file).await;
    save_body(
        world,
        &open_page,
        1,
        json!([file_block(open_file, "sfgone-chart.png")]),
    )
    .await;
    index_now(&sw, ws).await;

    // The body's file opens the page; the file attached but never put in the body is not found.
    let (s, b) = find(&sw, &owner, ws, "sfbody", "file").await;
    assert_eq!(s, StatusCode::OK, "{b}");
    assert_eq!(titles(&b), vec!["sfbody-blueprint.pdf"], "{b}");
    let hit = only(&b);
    assert_eq!(hit["fields"]["docId"], json!(page_id), "{b}");
    assert!(hit["fields"]["commentId"].is_null(), "{b}");
    assert!(hit["fields"]["messageId"].is_null(), "{b}");
    assert!(hit["fields"]["ticketId"].is_null(), "{b}");
    // The comment's file opens the comment.
    let (_, b) = find(&sw, &owner, ws, "sfcomment", "file").await;
    let hit = only(&b);
    assert_eq!(hit["fields"]["docId"], json!(page_id), "{b}");
    assert_eq!(hit["fields"]["commentId"], json!(comment_id), "{b}");
    // A participant finds both, in the file tab and in All.
    for kind in ["file", "all"] {
        let (_, b) = find(&sw, &reader, ws, "sfbody", kind).await;
        assert_eq!(titles(&b), vec!["sfbody-blueprint.pdf"], "{kind}: {b}");
        let (_, b) = find(&sw, &reader, ws, "sfcomment", kind).await;
        assert_eq!(titles(&b), vec!["sfcomment-minutes.txt"], "{kind}: {b}");
    }
    // A member who is not on the restricted page gets nothing of it (the open page's file, yes).
    for word in ["sfbody", "sfcomment"] {
        let (s, b) = find(&sw, &plain, ws, word, "all").await;
        assert_eq!(s, StatusCode::OK);
        assert!(titles(&b).is_empty(), "{word}: {b}");
    }
    let (_, b) = find(&sw, &plain, ws, "sfgone", "file").await;
    assert_eq!(titles(&b), vec!["sfgone-chart.png"], "{b}");
    // Someone of another Workspace gets no answer for this one, and nothing of it in their own.
    let (s, _) = find(&sw, &stranger, ws, "sfbody", "file").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, b) = find(&sw, &stranger, other_ws, "sfbody", "file").await;
    assert_eq!(s, StatusCode::OK);
    assert!(titles(&b).is_empty(), "{b}");
    // Signed out: no answer at all.
    let (s, _, _) = call(
        &sw.app,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q=sfbody&kind=file"),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // A person removed from the Workspace, though still named on the page, finds nothing.
    let (_, b) = find(&sw, &removed, ws, "sfbody", "file").await;
    assert_eq!(titles(&b), vec!["sfbody-blueprint.pdf"], "{b}");
    sqlx::query("UPDATE penfii.workspace_members SET state='INACTIVE', deactivated_at=now() WHERE workspace_id=$1 AND user_id=$2")
        .bind(ws)
        .bind(removed_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (s, b) = find(&sw, &removed, ws, "sfbody", "file").await;
    assert!(
        s == StatusCode::NOT_FOUND || s == StatusCode::UNAUTHORIZED,
        "{s} {b}"
    );

    // One document per file; a rebuild gives the same documents and passes its own count check.
    assert_eq!(indexed_count(&sw, "file", ws).await, 3);
    rebuild_files(&sw).await;
    assert_eq!(indexed_count(&sw, "file", ws).await, 3);
    let (_, b) = find(&sw, &reader, ws, "sfcomment", "file").await;
    assert_eq!(titles(&b), vec!["sfcomment-minutes.txt"], "{b}");

    // Taken off the page: the participant loses both at once, with no re-indexing in between.
    let (s, v) = api(
        world,
        "PUT",
        &owner,
        &format!("/v1/docs/{page}/participants"),
        Some(json!({"participants":[{"userId": world.owner_id, "role":"MANAGER"}]})),
    )
    .await;
    assert!(s.is_success(), "{s} {v}");
    for word in ["sfbody", "sfcomment"] {
        let (_, b) = find(&sw, &reader, ws, word, "all").await;
        assert!(titles(&b).is_empty(), "{word}: {b}");
        let (_, b) = find(&sw, &owner, ws, word, "file").await;
        assert_eq!(titles(&b).len(), 1, "the owner still has it: {b}");
    }

    // Taken out of the body: gone from results at once, and from the index once the save is handled,
    // although the attachment row stays for its grace period.
    save_body(world, &page, revision, json!([para("no drawing now")])).await;
    let (_, b) = find(&sw, &owner, ws, "sfbody", "file").await;
    assert!(titles(&b).is_empty(), "{b}");
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.doc_page_files WHERE page_id=$1 AND file_id=$2",
    )
    .bind(page_id)
    .bind(body_file)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(kept, 1, "the file stays attached for its grace period");
    index_now(&sw, ws).await;
    assert_eq!(indexed_count(&sw, "file", ws).await, 2);

    // A deleted comment takes its file out of results and out of the index.
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/docs/{page}/comments/{comment_id}"),
        None,
    )
    .await;
    assert!(s.is_success(), "{s}");
    let (_, b) = find(&sw, &owner, ws, "sfcomment", "file").await;
    assert!(titles(&b).is_empty(), "{b}");
    index_now(&sw, ws).await;
    assert_eq!(indexed_count(&sw, "file", ws).await, 1);

    // A deleted page takes the files of its body with it.
    let (s, _) = api(
        world,
        "DELETE",
        &owner,
        &format!("/v1/docs/{open_page}"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    for who in [&owner, &plain] {
        let (_, b) = find(&sw, who, ws, "sfgone", "file").await;
        assert!(titles(&b).is_empty(), "{b}");
    }
    index_now(&sw, ws).await;
    assert_eq!(indexed_count(&sw, "file", ws).await, 0);
    rebuild_files(&sw).await;
    assert_eq!(indexed_count(&sw, "file", ws).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_file_result_opens_only_a_place_the_viewer_can_open(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let owner = world.owner_cookie.clone();
    let ws = workspace(world, &format!("sf-links-{}", Uuid::new_v4())).await;
    let (plain_id, plain) = member(world, ws, "sf-links-plain").await;
    let (closed, _) = new_project(world, ws, "Closed").await;
    let (open, _) = new_project(world, ws, "Open").await;
    grant(world, &open, plain_id, "VIEWER").await;
    let (_, t_closed) = make_ticket(world, &closed, "sf-l-1", json!({"title":"closed work"})).await;
    let (_, t_open) = make_ticket(world, &open, "sf-l-2", json!({"title":"open work"})).await;
    let t_closed: Uuid = t_closed["id"].as_str().unwrap().parse().unwrap();
    let t_open: Uuid = t_open["id"].as_str().unwrap().parse().unwrap();
    let attach_ticket = |ticket: Uuid, file: Uuid, ago: i32| {
        let pool = world.pool.clone();
        let owner_id = world.owner_id;
        async move {
            sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,file_id,attached_by,attached_at) VALUES($1,$2,$3,$4, now() - make_interval(mins => $5))")
                .bind(Uuid::new_v4()).bind(ticket).bind(file).bind(owner_id).bind(ago)
                .execute(&pool).await.unwrap();
        }
    };
    // On a Ticket of a Project the member is not in, and in the body of a page every member reads.
    let on_tickets = new_file(world, ws, "sfmulti-tickets.xlsx").await;
    attach_ticket(t_closed, on_tickets, 10).await;
    // On a message of a private channel and on the open Ticket.
    let private = channel(world, ws, "sf-private", "PRIVATE").await;
    let (_, message) = send(world, &owner, private, "the private copy", None, None).await;
    let message_id: Uuid = message["id"].as_str().unwrap().parse().unwrap();
    let on_message = new_file(world, ws, "sfmulti-message.xlsx").await;
    sqlx::query("INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2,$3)")
        .bind(Uuid::new_v4())
        .bind(message_id)
        .bind(on_message)
        .execute(&world.pool)
        .await
        .unwrap();
    attach_ticket(t_open, on_message, 1).await;
    // In the body of a restricted page first and of an open page after.
    let restricted = make_doc_with(
        world,
        &owner,
        ws,
        "sf restricted",
        json!([para("x")]),
        json!({"visibility":"RESTRICTED","participants":[]}),
    )
    .await;
    let open_page =
        make_doc_with(world, &owner, ws, "sf open", json!([para("x")]), json!({})).await;
    let on_pages = new_file(world, ws, "sfmulti-pages.png").await;
    for page in [&restricted, &open_page] {
        attach_to_page(world, page, on_pages).await;
        // Attached one after the other, in this order.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    // The Ticket's file is put on the open page by the database (no command binds a file to both).
    sqlx::query("INSERT INTO penfii.doc_page_files(page_id,file_id,attached_by) VALUES($1::text::uuid,$2,$3)")
        .bind(&open_page)
        .bind(on_tickets)
        .bind(world.owner_id)
        .execute(&world.pool)
        .await
        .unwrap();
    save_body(
        world,
        &restricted,
        1,
        json!([file_block(on_pages, "sfmulti-pages.png")]),
    )
    .await;
    save_body(
        world,
        &open_page,
        1,
        json!([
            file_block(on_pages, "sfmulti-pages.png"),
            file_block(on_tickets, "sfmulti-tickets.xlsx")
        ]),
    )
    .await;
    index_now(&sw, ws).await;
    sw.engine
        .indexer
        .refresh("file", &[on_tickets, on_message, on_pages])
        .await
        .unwrap();
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();

    let by_title = |body: &Value, title: &str| -> Value {
        body["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["title"] == title)
            .cloned()
            .unwrap_or_else(|| panic!("{title} missing: {body}"))
    };
    // Each file is one result, whatever number of places it sits in.
    let (_, mine) = find(&sw, &owner, ws, "sfmulti", "file").await;
    assert_eq!(mine["results"].as_array().unwrap().len(), 3, "{mine}");
    let (_, theirs) = find(&sw, &plain, ws, "sfmulti", "file").await;
    assert_eq!(theirs["results"].as_array().unwrap().len(), 3, "{theirs}");
    assert_eq!(indexed_count(&sw, "file", ws).await, 3);

    // The owner opens the first place; the member the first place they can open, and never learns
    // of the other.
    let f = by_title(&mine, "sfmulti-tickets.xlsx")["fields"].clone();
    assert_eq!(f["ticketId"], json!(t_closed), "{f}");
    assert_eq!(f["projectId"], json!(closed), "{f}");
    assert!(f["docId"].is_null(), "one place is named: {f}");
    let f = by_title(&theirs, "sfmulti-tickets.xlsx")["fields"].clone();
    assert!(f["ticketId"].is_null() && f["projectId"].is_null(), "{f}");
    assert_eq!(f["docId"], json!(open_page), "{f}");

    let f = by_title(&mine, "sfmulti-message.xlsx")["fields"].clone();
    assert_eq!(f["messageId"], json!(message_id), "{f}");
    assert_eq!(f["conversationId"], json!(private), "{f}");
    assert!(f["ticketId"].is_null(), "one place is named: {f}");
    let f = by_title(&theirs, "sfmulti-message.xlsx")["fields"].clone();
    assert!(
        f["messageId"].is_null() && f["conversationId"].is_null(),
        "{f}"
    );
    assert_eq!(f["ticketId"], json!(t_open), "{f}");

    let f = by_title(&mine, "sfmulti-pages.png")["fields"].clone();
    assert_eq!(f["docId"], json!(restricted), "{f}");
    let f = by_title(&theirs, "sfmulti-pages.png")["fields"].clone();
    assert_eq!(f["docId"], json!(open_page), "{f}");
    assert!(f["commentId"].is_null(), "{f}");

    // `in:` still finds a file through the conversation of its message.
    let (_, b) = find(&sw, &owner, ws, "sfmulti in:#sf-private", "file").await;
    assert_eq!(titles(&b), vec!["sfmulti-message.xlsx"], "{b}");

    // Losing the last place the member can open hides the file from them.
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1::uuid AND user_id=$2")
        .bind(&open)
        .bind(plain_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, theirs) = find(&sw, &plain, ws, "sfmulti", "file").await;
    let mut left = titles(&theirs);
    left.sort();
    assert_eq!(
        left,
        vec!["sfmulti-pages.png", "sfmulti-tickets.xlsx"],
        "{theirs}"
    );
}

// ---------------------------------------------------------------------------------------------
// How many statements a search makes
// ---------------------------------------------------------------------------------------------

/// One search request and the number of PostgreSQL statements it ran.
async fn counted_search(
    sw: &SearchWorld,
    cookie: &str,
    ws: Uuid,
    q: &str,
    kind: &str,
    limit: usize,
) -> (Value, usize) {
    let ((s, body, _), count) = crate::common::count_statements(call(
        &sw.app,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q={q}&kind={kind}&limit={limit}"),
        Some(cookie),
        None,
        None,
    ))
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert!(count > 0, "no statement of the search was seen");
    (body, count)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn showing_a_page_of_results_reads_postgres_the_same_number_of_times_for_5_or_20(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let owner = world.owner_cookie.clone();
    let ws = workspace(world, &format!("sf-count-{}", Uuid::new_v4())).await;
    let (project, _) = new_project(world, ws, "Counted").await;
    let mut tickets = Vec::new();
    for n in 0..23 {
        let (s, t) = make_ticket(
            world,
            &project,
            &format!("sf-c-{n}"),
            json!({"title": format!("sfcount task {n}"), "descriptionMd": "sfcount details"}),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{t}");
        tickets.push(t["id"].as_str().unwrap().parse::<Uuid>().unwrap());
    }
    // Files in every kind of place: messages, Tickets, Doc bodies and Doc comments.
    let room = channel(world, ws, "sf-count-room", "PUBLIC").await;
    let page = make_doc_with(
        world,
        &owner,
        ws,
        "sf count page",
        json!([para("x")]),
        json!({}),
    )
    .await;
    let mut blocks = vec![para("files")];
    for n in 0..24usize {
        let file = new_file(world, ws, &format!("sfcountfile-{n}.bin")).await;
        match n % 4 {
            0 => {
                let (_, m) = send(world, &owner, room, &format!("file {n}"), None, None).await;
                sqlx::query("INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2::text::uuid,$3)")
                    .bind(Uuid::new_v4()).bind(m["id"].as_str().unwrap()).bind(file)
                    .execute(&world.pool).await.unwrap();
            }
            1 => {
                sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,file_id,attached_by) VALUES($1,$2,$3,$4)")
                    .bind(Uuid::new_v4()).bind(tickets[n % tickets.len()]).bind(file).bind(world.owner_id)
                    .execute(&world.pool).await.unwrap();
            }
            2 => {
                attach_to_page(world, &page, file).await;
                blocks.push(file_block(file, &format!("sfcountfile-{n}.bin")));
            }
            _ => {
                let (s, v) = api(
                    world,
                    "POST",
                    &owner,
                    &format!("/v1/docs/{page}/comments"),
                    Some(json!({"bodyMd": "a file", "fileIds": [file]})),
                )
                .await;
                assert_eq!(s, StatusCode::CREATED, "{v}");
            }
        }
    }
    save_body(world, &page, 1, Value::Array(blocks)).await;
    index_now(&sw, ws).await;

    // A first request settles what is read once per process (index states).
    counted_search(&sw, &owner, ws, "sfcount", "ticket", 5).await;
    let mut report = Vec::new();
    for (kind, word) in [("ticket", "sfcount"), ("file", "sfcountfile")] {
        let (five, at_5) = counted_search(&sw, &owner, ws, word, kind, 5).await;
        let (twenty, at_20) = counted_search(&sw, &owner, ws, word, kind, 20).await;
        assert_eq!(five["results"].as_array().unwrap().len(), 5, "{five}");
        assert_eq!(twenty["results"].as_array().unwrap().len(), 20, "{twenty}");
        report.push(format!(
            "{kind}: 5 results {at_5} statements, 20 results {at_20}"
        ));
        assert_eq!(
            at_5, at_20,
            "showing more results of one kind reads no more often ({kind})"
        );
    }
    eprintln!("statements per search request: {}", report.join("; "));

    // Paging in fives gives the one order a single page gives, with no gaps or repeats.
    let (all, _) = counted_search(&sw, &owner, ws, "sfcount", "ticket", 50).await;
    let whole = result_ids(&all);
    assert_eq!(whole.len(), 23, "{all}");
    let mut paged = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let path = match &cursor {
            Some(c) => {
                format!("/v1/workspaces/{ws}/search?q=sfcount&kind=ticket&limit=5&cursor={c}")
            }
            None => format!("/v1/workspaces/{ws}/search?q=sfcount&kind=ticket&limit=5"),
        };
        let (s, b, _) = call(&sw.app, "GET", &path, Some(&owner), None, None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        paged.extend(result_ids(&b));
        match b["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    assert_eq!(paged, whole);

    // What is shown is PostgreSQL's now, even when the index is behind: the new title, and no
    // highlight taken from the older text.
    let changed = tickets[0];
    sqlx::query(
        "UPDATE penfii.tickets SET title='sfcount renamed', revision_no=revision_no+1 WHERE id=$1",
    )
    .bind(changed)
    .execute(&world.pool)
    .await
    .unwrap();
    let (b, _) = counted_search(&sw, &owner, ws, "sfcount", "ticket", 50).await;
    let hit = b["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == json!(changed))
        .cloned()
        .unwrap();
    assert_eq!(hit["title"], "sfcount renamed", "{hit}");
    assert!(
        hit["snippet"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["hit"] == false),
        "{hit}"
    );
    assert_eq!(result_ids(&b), whole, "the order is the index's");
}

/// An installation upgraded from a version whose file index held only chat and Ticket files rebuilds
/// that index alone on start-up, and then finds the files of Doc bodies and comments it already had.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_upgrade_rebuilds_the_file_index_alone_and_then_finds_doc_files_made_before(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let owner = world.owner_cookie.clone();
    let ws = workspace(world, &format!("sf-up-{}", Uuid::new_v4())).await;
    let page = make_doc_with(world, &owner, ws, "sf up", json!([para("x")]), json!({})).await;
    let file = new_file(world, ws, "sfupgrade-old.pdf").await;
    attach_to_page(world, &page, file).await;
    save_body(
        world,
        &page,
        1,
        json!([file_block(file, "sfupgrade-old.pdf")]),
    )
    .await;
    index_now(&sw, ws).await;
    // As the previous version left it: the file is not in the index, and the kind's version is the
    // mapping's.
    sw.engine
        .indexer
        .client
        .admin(
            penfii_core::search::client::Method::DELETE,
            &format!(
                "/{}/_doc/{file}?refresh=true",
                sw.engine.indexer.client.alias("file")
            ),
            None,
        )
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.search_index_state SET mapping_version = $1 WHERE kind = 'file'")
        .bind(penfii_core::search::mapping::MAPPING_VERSION)
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, b) = find(&sw, &owner, ws, "sfupgrade", "file").await;
    assert!(titles(&b).is_empty(), "{b}");

    sw.engine.indexer.ensure().await.unwrap();
    for kind in penfii_core::search::mapping::KINDS {
        let state = sw.engine.indexer.state(kind).await.unwrap();
        assert_eq!(
            state.building_index.is_some(),
            *kind == "file",
            "{kind}: {state:?}"
        );
    }
    sw.engine.indexer.backfill_all().await.unwrap();
    penfii_core::search::refresh_all(&sw.engine).await.unwrap();
    let state = sw.engine.indexer.state("file").await.unwrap();
    assert_eq!(
        state.mapping_version,
        penfii_core::search::mapping::version_of("file")
    );
    assert_eq!(state.phase, "READY");
    let (_, b) = find(&sw, &owner, ws, "sfupgrade", "file").await;
    assert_eq!(titles(&b), vec!["sfupgrade-old.pdf"], "{b}");
    // Starting again changes nothing more.
    sw.engine.indexer.ensure().await.unwrap();
    assert!(
        sw.engine
            .indexer
            .state("file")
            .await
            .unwrap()
            .building_index
            .is_none()
    );
}

/// UI-1-R-13: the message for a word in parentheses says to quote it; this is what quoting it then finds.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_word_in_parentheses_is_refused_and_found_once_quoted(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let owner = world.owner_cookie.clone();
    let ws = workspace(world, &format!("sf-paren-{}", Uuid::new_v4())).await;
    let page = make_doc_with(
        world,
        &owner,
        ws,
        "sfparen 회의록 (최종)",
        json!([para("body")]),
        json!({}),
    )
    .await;
    let file = new_file(world, ws, "sfparen 보고서 (최종).txt").await;
    attach_to_page(world, &page, file).await;
    save_body(
        world,
        &page,
        1,
        json!([
            para("sfparen 회의록 (최종)"),
            file_block(file, "sfparen 보고서 (최종).txt")
        ]),
    )
    .await;
    index_now(&sw, ws).await;

    let (s, b) = find(&sw, &owner, ws, "(최종)", "all").await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{b}");
    assert!(b.to_string().contains("double quotes"), "{b}");

    let (s, b) = find(&sw, &owner, ws, "\"(최종)\"", "doc").await;
    assert_eq!(s, StatusCode::OK, "{b}");
    assert_eq!(result_ids(&b), vec![page.clone()], "{b}");
    let (s, b) = find(&sw, &owner, ws, "\"(최종)\"", "file").await;
    assert_eq!(s, StatusCode::OK, "{b}");
    assert_eq!(titles(&b), vec!["sfparen 보고서 (최종).txt"], "{b}");
}
