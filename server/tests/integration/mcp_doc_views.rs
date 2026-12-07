//! `doc_get` representations (richtext, markdown, metadata, block), the short answer of `doc_create` /
//! `doc_save`, and what holds of block ids and order between revisions (the ground of the block edit,
//! PFI-009).

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read doc:read doc:write";

fn text(id: &str, kind: &str, text: &str) -> Value {
    json!({"id": id, "type": kind, "props": {}, "children": [],
           "content": [{"type": "text", "text": text, "styles": {}}]})
}

fn doc(blocks: Vec<Value>) -> Value {
    json!({"schema": "penfii.doc", "version": 1, "blocks": blocks})
}

fn ids(page: &Value) -> Vec<String> {
    page["content"]["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn each_representation_has_its_contract_and_the_default_is_unchanged(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let content = doc(vec![
        json!({"id": "h1", "type": "heading", "props": {"level": 1}, "children": [],
               "content": [{"type": "text", "text": "Plan", "styles": {}}]}),
        text("p1", "paragraph", "first"),
        json!({"id": "t1", "type": "table", "props": {}, "children": [],
               "content": {"type": "tableContent", "rows": [
                   {"cells": [[{"type": "text", "text": "a", "styles": {}}], [{"type": "text", "text": "b", "styles": {}}]]},
                   {"cells": [[{"type": "text", "text": "1", "styles": {}}], [{"type": "text", "text": "2", "styles": {}}]]}]}}),
        json!({"id": "i1", "type": "paragraph", "props": {}, "children": [],
               "content": [{"type": "text", "text": "green", "styles": {"textColor": "green"}}]}),
    ]);
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Views", "visibility": "WORKSPACE",
               "content": {"format": "richtext", "value": content}}),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_string();

    // The default is the richtext answer it always was.
    let default = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    let rich = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "richtext"}),
    )
    .await;
    assert_eq!(default, rich);
    assert!(default["content"]["blocks"].is_array());
    assert!(default.get("representation").is_none() && default.get("markdown").is_none());

    // Metadata: everything but the content.
    let meta = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "metadata"}),
    )
    .await;
    assert_eq!(meta["representation"], "metadata");
    assert!(meta.get("content").is_none());
    assert_eq!(meta["title"], default["title"]);
    assert_eq!(meta["revisionNo"], default["revisionNo"]);

    // Markdown: a reading view that says what it loses, and no content to save back.
    let md = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "markdown"}),
    )
    .await;
    assert_eq!(md["representation"], "markdown");
    assert!(md.get("content").is_none());
    let markdown = md["markdown"].as_str().unwrap();
    assert!(
        markdown.starts_with("# Plan\n\nfirst\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n"),
        "{markdown}"
    );
    assert_eq!(md["lossy"], true);
    assert!(
        md["losses"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["kind"] == "style" && l["blockId"] == "i1")
    );

    // Block: an outline of every block, or the blocks asked for.
    let outline = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "block"}),
    )
    .await;
    let listed: Vec<&str> = outline["outline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap())
        .collect();
    assert_eq!(listed, ["h1", "p1", "t1", "i1"]);
    assert!(outline.get("content").is_none());
    let picked = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "block", "blockIds": ["t1", "gone"]}),
    )
    .await;
    assert_eq!(picked["blocks"][0]["block"]["id"], "t1");
    assert_eq!(picked["blocks"][0]["path"], json!([2]));
    assert_eq!(picked["missing"], json!(["gone"]));

    // A representation that does not exist is refused, not guessed.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_get",
            json!({"docId": id, "representation": "html"})
        )
        .await,
        "invalid_arguments"
    );

    // The size of each answer for the same page (recorded for the measurements of PFI-016).
    let size = |v: &Value| v.to_string().len();
    assert!(
        size(&meta) < size(&default),
        "metadata is smaller than the page"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_summary_answer_leaves_the_content_out_and_still_tells_what_the_server_did(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Short", "visibility": "WORKSPACE", "response": "summary",
               "content": {"format": "richtext", "value": doc(vec![text("a", "paragraph", "one")])}}),
    )
    .await;
    assert_eq!(created["response"], "summary");
    assert!(created.get("content").is_none());
    assert_eq!(created["changed"], true);
    assert_eq!(created["warnings"], json!([]));
    let id = created["id"].as_str().unwrap().to_string();
    let rev = created["revisionNo"].clone();

    // A save with new content: changed, a new revision, nothing hidden.
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": rev, "response": "summary",
               "content": {"format": "richtext", "value": doc(vec![text("a", "paragraph", "two")])}}),
    )
    .await;
    assert_eq!(
        (saved["changed"].clone(), saved.get("content").is_none()),
        (json!(true), true)
    );
    assert_ne!(saved["revisionNo"], rev);
    let rev2 = saved["revisionNo"].clone();

    // The same content again: the page does not move.
    let same = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": rev2, "response": "summary",
               "content": {"format": "richtext", "value": doc(vec![text("a", "paragraph", "two")])}}),
    )
    .await;
    assert_eq!(same["changed"], false);
    assert_eq!(same["revisionNo"], rev2);

    // Content the server changes is reported, not hidden by the short answer: a file that is not attached
    // to the page is dropped, and the warning names it.
    let with_file = doc(vec![
        text("a", "paragraph", "two"),
        json!({"id": "img", "type": "image", "children": [],
               "props": {"url": "/v1/files/00000000-0000-4000-8000-0000000000aa/content", "name": "x.png"}}),
    ]);
    let warned = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": rev2, "response": "summary",
               "content": {"format": "richtext", "value": with_file}}),
    )
    .await;
    let codes: Vec<&str> = warned["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["code"].as_str().unwrap())
        .collect();
    assert!(codes.contains(&"files_removed"), "{warned}");

    // A conflict is still a conflict, with its current revision, whatever the answer shape.
    assert_eq!(
        mcp_err(&env, &token, "doc_save", json!({"docId": id, "expectedRevision": rev, "response": "summary",
               "content": {"format": "richtext", "value": doc(vec![text("a", "paragraph", "late")])}})).await,
        "version_conflict"
    );
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_save",
            json!({"docId": id, "expectedRevision": rev2, "response": "tiny",
               "content": {"format": "richtext", "value": doc(vec![])}})
        )
        .await,
        "invalid_arguments"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn block_ids_and_order_hold_between_revisions_as_the_block_edit_needs(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let first = doc(vec![
        text("a", "paragraph", "A"),
        text("b", "paragraph", "B"),
        text("c", "paragraph", "C"),
    ]);
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Stable", "visibility": "WORKSPACE",
               "content": {"format": "richtext", "value": first}}),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(ids(&created), ["a", "b", "c"]);

    // Untouched blocks keep their ids and their order when other blocks change, move or are added.
    let second = doc(vec![
        text("c", "paragraph", "C"),
        text("a", "paragraph", "A edited"),
        text("n", "paragraph", "new"),
    ]);
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": created["revisionNo"],
               "content": {"format": "richtext", "value": second}}),
    )
    .await;
    assert_eq!(
        ids(&saved),
        ["c", "a", "n"],
        "ids are the ones the client sent, in the order sent"
    );
    let read = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    assert_eq!(ids(&read), ids(&saved));

    // A version keeps its ids; restoring it brings them back as they were.
    let version = mcp_ok(
        &env,
        &token,
        "doc_version_create",
        json!({"docId": id, "expectedRevision": read["revisionNo"]}),
    )
    .await;
    let version_no = version["versionNo"].clone();
    let third = doc(vec![text("z", "paragraph", "Z")]);
    let changed = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": read["revisionNo"],
               "content": {"format": "richtext", "value": third}}),
    )
    .await;
    assert_eq!(ids(&changed), ["z"]);
    let restored = mcp_ok(
        &env,
        &token,
        "doc_version_restore",
        json!({"docId": id, "versionNo": version_no, "expectedRevision": changed["revisionNo"]}),
    )
    .await;
    let after = mcp_ok(&env, &token, "doc_get", json!({"docId": id})).await;
    assert_eq!(ids(&after), ["c", "a", "n"], "{restored}");

    // A duplicated id is made unique by the server: one of them keeps it, and the page then has no
    // duplicates, so an id always names one block.
    let dup = doc(vec![
        text("d", "paragraph", "one"),
        text("d", "paragraph", "two"),
        text("e", "paragraph", "three"),
    ]);
    let saved_dup = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": after["revisionNo"],
               "content": {"format": "richtext", "value": dup}}),
    )
    .await;
    let after_dup = ids(&saved_dup);
    assert_eq!(after_dup.len(), 3);
    assert_eq!(
        after_dup
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        3,
        "{after_dup:?}"
    );
    assert_eq!(after_dup[2], "e");
    assert_eq!(after_dup[0], "d", "the first keeps the id");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ids_made_from_markdown_are_stable_for_the_same_text_and_do_not_collide(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let md = "# Title\n\nsame\n\nsame\n\n- item\n- item\n";
    let make = |title: &str| {
        json!({"workspaceId": ws, "title": title, "visibility": "WORKSPACE",
               "content": {"format": "markdown", "value": md}})
    };
    let one = mcp_ok(&env, &token, "doc_create", make("MD one")).await;
    let two = mcp_ok(&env, &token, "doc_create", make("MD two")).await;
    // The same Markdown is the same blocks, in two pages and in a repeat (the retry key relies on it).
    assert_eq!(ids(&one), ids(&two));
    // Repeated text in one page still gives every block its own id.
    let all = ids(&one);
    assert_eq!(
        all.iter().collect::<std::collections::HashSet<_>>().len(),
        all.len(),
        "{all:?}"
    );
}

/// Prints what each answer costs for one page, for the record of PFI-008 and the measurements of PFI-016. Run:
/// `cargo test --test integration -- measure_doc_answers --ignored --nocapture`.
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "a measurement, not a check"]
async fn measure_doc_answers(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let mut md = String::from("# Report\n\n");
    for n in 0..60 {
        md.push_str(&format!("## Section {n}\n\nA paragraph of ordinary text for section {n}, with a [link](https://example.com/{n}) and **bold** words.\n\n- point one\n- point two\n\n"));
    }
    let started = std::time::Instant::now();
    let full = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Measured", "visibility": "WORKSPACE", "content": {"format": "markdown", "value": md}}),
    )
    .await;
    let create_ms = started.elapsed().as_millis();
    let id = full["id"].as_str().unwrap().to_string();
    let bytes = |v: &Value| v.to_string().len();
    let mut rows = vec![("doc_create full", bytes(&full))];
    for (label, args) in [
        ("doc_get richtext", json!({"docId": id})),
        (
            "doc_get markdown",
            json!({"docId": id, "representation": "markdown"}),
        ),
        (
            "doc_get metadata",
            json!({"docId": id, "representation": "metadata"}),
        ),
        (
            "doc_get block outline",
            json!({"docId": id, "representation": "block"}),
        ),
        (
            "doc_get block (3 ids)",
            json!({"docId": id, "representation": "block", "blockIds": ids(&full)[..3].to_vec()}),
        ),
    ] {
        let t = std::time::Instant::now();
        let r = mcp_ok(&env, &token, "doc_get", args).await;
        rows.push((label, bytes(&r)));
        eprintln!("{label}: {} ms", t.elapsed().as_millis());
    }
    let summary = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": full["revisionNo"], "response": "summary",
               "content": {"format": "richtext", "value": full["content"]}}),
    )
    .await;
    rows.push(("doc_save summary", bytes(&summary)));
    eprintln!("doc_create: {create_ms} ms");
    for (label, size) in rows {
        eprintln!("{label:24} {size:>8} bytes");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn block_selection_validates_the_advertised_id_limits(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Selection"}),
    )
    .await;
    for ids in [
        json!(["a", 7]),
        json!("a"),
        json!(["x".repeat(101)]),
        json!(vec!["x"; 201]),
    ] {
        let args = json!({"docId": page["id"], "representation": "block", "blockIds": ids});
        assert_eq!(
            mcp_err(&env, &token, "doc_get", args).await,
            "invalid_arguments"
        );
    }
    let valid = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({
            "docId": page["id"], "representation": "block", "blockIds": vec!["absent"; 200]
        }),
    )
    .await;
    assert_eq!(valid["missing"], json!(["absent"]));
}
