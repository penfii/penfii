//! Restoring a Doc Version: one server operation behind the web app's Restore, `POST /v1/docs/{id}/versions/{n}/restore`
//! and `doc_version_restore`. The tests pin the rule of `docs/api.md` ("Hidden references"): the Version's stored text is
//! restored, references the restorer cannot read are kept and never shown, the overwritten page is kept as a Version, and
//! nothing restricted leaks through the answer, the audit entry, the events, the reference rows, notifications, search or
//! files.

use base64::Engine;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, modern_call, rest, setup, setup_with, structured, token_for,
};
use crate::mcp_support::{mcp_err, mcp_ok, user_id};

const SCOPES: &str =
    "workspace:read ticket:read doc:read doc:write file:read file:write search:read personal:read";

fn markdown(text: &str) -> Value {
    json!({"format": "markdown", "value": text})
}

struct Person {
    cookie: String,
    token: String,
    id: Uuid,
}

async fn person(env: &Env, name: &str) -> Person {
    let email = format!("qa-restore-{name}@penfii.test");
    let cookie = add_member(env, &email, "MEMBER").await;
    Person {
        token: token_for(env, &cookie, SCOPES).await,
        id: user_id(env, &email).await,
        cookie,
    }
}

struct People {
    owner: String,
    editor: Person,
    viewer: Person,
    manager: Person,
}

async fn people(env: &Env) -> People {
    People {
        owner: token_for(env, &env.owner_cookie, SCOPES).await,
        editor: person(env, "editor").await,
        viewer: person(env, "viewer").await,
        manager: person(env, "manager").await,
    }
}

/// A page with a readable and a hidden reference (and a mention of the viewer) that is frozen as Version 1 and then
/// rewritten to a plain text, so the restore has something to bring back and something to keep.
struct Scene {
    page: String,
    open: String,
    hid: String,
    hid_title: String,
    raw: String,
    plain_revision: i64,
}

async fn scene(env: &Env, p: &People, tag: &str) -> Scene {
    let hid_title = format!("Zyxquartz secret {tag}");
    let hid = mcp_ok(
        env,
        &p.owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": hid_title, "visibility": "RESTRICTED",
               "content": markdown("classified")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let open = mcp_ok(
        env,
        &p.owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": format!("Open {tag}"),
               "content": markdown("public")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let sent = format!(
        "Intro [open](penfii:doc/{open}) and [hid](penfii:doc/{hid}) and [@V](penfii:user/{}) end {tag}.",
        p.viewer.id
    );
    let page = mcp_ok(
        env,
        &p.owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": format!("Page {tag}"), "content": markdown(&sent),
               "participants": [
                   {"userId": p.editor.id, "role": "EDITOR"},
                   {"userId": p.viewer.id, "role": "VIEWER"},
                   {"userId": p.manager.id, "role": "MANAGER"}]}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_string();
    // The server normalises link labels, so the stored text (not the text sent) is what a restore must bring back.
    let raw: String =
        sqlx::query_scalar("SELECT content_md FROM penfii.doc_pages WHERE id=$1::uuid")
            .bind(&id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    mcp_ok(
        env,
        &p.owner,
        "doc_version_create",
        json!({"docId": id, "expectedRevision": page["revisionNo"]}),
    )
    .await;
    let plain = mcp_ok(
        env,
        &p.owner,
        "doc_save",
        json!({"docId": id, "expectedRevision": page["revisionNo"], "title": format!("Plain {tag}"),
               "content": markdown(&format!("Plain text {tag}."))}),
    )
    .await;
    Scene {
        page: id,
        open,
        hid,
        hid_title,
        raw,
        plain_revision: plain["revisionNo"].as_i64().unwrap(),
    }
}

async fn http_restore(
    env: &Env,
    who: &Person,
    s: &Scene,
    version: i64,
    revision: i64,
) -> crate::common::Reply {
    rest(
        env,
        "POST",
        &format!("/v1/docs/{}/versions/{version}/restore", s.page),
        &who.cookie,
        None,
        Some(json!({"expectedRevisionNo": revision})),
    )
    .await
}

async fn mcp_restore(env: &Env, who: &Person, s: &Scene, version: i64, revision: i64) -> Value {
    mcp_ok(
        env,
        &who.token,
        "doc_version_restore",
        json!({"docId": s.page, "versionNo": version, "expectedRevision": revision}),
    )
    .await
}

async fn stored(env: &Env, s: &Scene) -> (String, String, i64) {
    sqlx::query_as("SELECT title, content_md, revision_no FROM penfii.doc_pages WHERE id=$1::uuid")
        .bind(&s.page)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

async fn versions(env: &Env, s: &Scene) -> Vec<(i32, String, String)> {
    sqlx::query_as(
        "SELECT version_no, title, content_md FROM penfii.doc_versions WHERE page_id=$1::uuid ORDER BY version_no",
    )
    .bind(&s.page)
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

async fn targets(env: &Env, s: &Scene) -> Vec<(String, Uuid)> {
    sqlx::query_as(
        "SELECT target_kind, target_id FROM penfii.doc_page_targets WHERE page_id=$1::uuid ORDER BY 1, 2",
    )
    .bind(&s.page)
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

async fn restore_audits(env: &Env, s: &Scene) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT data FROM penfii.audit_entries WHERE action_code='doc.version_restored' AND target_id=$1::uuid",
    )
    .bind(&s.page)
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

async fn inbox_rows(env: &Env) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.inbox_items")
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

fn text_of(page: &Value) -> &str {
    page.get("contentMd")
        .or_else(|| page.get("content"))
        .and_then(Value::as_str)
        .expect("the answer carries the text")
}

/// The text with the per-reader parts (placeholder tokens, the scene's ids) replaced, to compare two answers.
fn normal(text: &str, s: &Scene) -> String {
    let mut out = String::new();
    for (index, part) in text.split("penfii:restricted/").enumerate() {
        if index == 0 {
            out.push_str(part);
        } else {
            out.push_str("penfii:restricted/TOKEN");
            // Everything from the closing parenthesis on.
            out.push_str(&part[part.find(')').unwrap_or(part.len())..]);
        }
    }
    out.replace(&s.open, "OPEN")
        .replace(&s.page, "PAGE")
        .replace(&s.hid, "HID")
}

fn shape(page: &Value, s: &Scene) -> Value {
    json!({
        "title": page["title"].as_str().unwrap().replace(&s.page, "PAGE"),
        "text": normal(text_of(page), s),
        "kept": page["keptVersionNo"],
        "restored": page["restoredVersionNo"],
        "rights": page["rights"],
    })
}

/// No id, title or count of the hidden target anywhere in an answer.
fn assert_blind(what: &str, value: &impl ToString, s: &Scene) {
    let text = value.to_string();
    assert!(!text.contains(&s.hid), "{what} names the hidden id: {text}");
    assert!(
        !text.contains(&s.hid_title),
        "{what} names the hidden title: {text}"
    );
    assert!(!text.contains("Zyxquartz"), "{what}: {text}");
    for word in ["dropped", "hiddenCount", "restrictedCount", "refsDropped"] {
        assert!(
            !text.contains(word),
            "{what} has a figure about hidden references ({word}): {text}"
        );
    }
}

// ---------------------------------------------------------------------------------------------
// One operation: HTTP and MCP answer the same, and both keep every reference
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn http_and_mcp_restore_the_same_way_and_keep_hidden_references(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let a = scene(&env, &p, "same").await;
    let b = scene(&env, &p, "same").await;
    let version_one = versions(&env, &a).await;
    assert_eq!(version_one.len(), 1);
    assert_eq!(
        targets(&env, &a).await,
        vec![],
        "the plain page names nothing"
    );

    let http = http_restore(&env, &p.editor, &a, 1, a.plain_revision).await;
    assert_eq!(http.status, 200, "{:?}", http.body);
    let mcp = mcp_restore(&env, &p.editor, &b, 1, b.plain_revision).await;

    // The answer: the editor's view of the new revision. The readable link is a link, the hidden one a placeholder.
    for (answer, s) in [(&http.body, &a), (&mcp, &b)] {
        let text = text_of(answer);
        assert!(text.contains(&format!("penfii:doc/{}", s.open)), "{text}");
        assert_eq!(text.matches("penfii:restricted/").count(), 1, "{text}");
        assert_blind("the answer", answer, s);
        assert_eq!(answer["restoredVersionNo"], 1);
        assert_eq!(
            answer["keptVersionNo"], 2,
            "the plain page was in no Version"
        );
        assert_eq!(answer["revisionNo"], s.plain_revision + 1);
        // The stored text is the Version's, hidden link and mention included.
        let (title, md, revision) = stored(&env, s).await;
        assert_eq!(md, s.raw);
        assert_eq!(title, answer["title"].as_str().unwrap());
        assert_eq!(revision, s.plain_revision + 1);
    }
    assert_eq!(
        shape(&http.body, &a),
        shape(&mcp, &b),
        "HTTP and MCP answer alike"
    );
    let http_keys: std::collections::BTreeSet<_> =
        http.body.as_object().unwrap().keys().cloned().collect();
    // MCP adds the two fields it adds to every Markdown answer.
    let mcp_keys: std::collections::BTreeSet<_> = mcp
        .as_object()
        .unwrap()
        .keys()
        .filter(|key| !["contentVersion", "format"].contains(&key.as_str()))
        .cloned()
        .collect();
    let renamed: std::collections::BTreeSet<_> = http_keys
        .iter()
        .map(|key| {
            if key == "contentMd" {
                "content".to_string()
            } else {
                key.clone()
            }
        })
        .collect();
    assert_eq!(renamed, mcp_keys, "the same fields");

    // The owner (who can read everything) sees the stored text.
    let owner_view = mcp_ok(&env, &p.owner, "doc_get", json!({"docId": a.page})).await;
    assert_eq!(owner_view["content"], a.raw);

    for s in [&a, &b] {
        // History: Version 1 is as it was, the overwritten page became Version 2, nothing else was added.
        let now = versions(&env, s).await;
        assert_eq!(now.len(), 2);
        if s.page == a.page {
            assert_eq!(now[0], version_one[0], "Version 1 is unchanged");
        }
        assert_eq!(now[0].0, 1);
        assert_eq!(now[0].2, s.raw);
        assert_eq!(now[1].1, "Plain same".to_string());
        // The reference rows come from the stored text: both targets and the person, the back-reference too.
        let rows = targets(&env, s).await;
        assert_eq!(rows.len(), 3, "{rows:?}");
        let back: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.doc_backrefs WHERE source_id=$1::uuid AND target_doc_id=$2::uuid",
        )
        .bind(&s.page)
        .bind(&s.hid)
        .fetch_one(&env.pool)
        .await
        .unwrap();
        assert_eq!(back, 1);
        // One audit entry, with numbers only.
        let audits = restore_audits(&env, s).await;
        assert_eq!(audits.len(), 1);
        // (An MCP call adds its own provenance fields to every audit entry; nothing else is in it.)
        let mut data = audits[0].clone();
        for key in ["via", "clientPk", "grantId", "mcpCallId"] {
            data.as_object_mut().unwrap().remove(key);
        }
        assert_eq!(
            data,
            json!({"versionNo": 1, "fromRevisionNo": s.plain_revision, "toRevisionNo": s.plain_revision + 1,
                   "keptVersionNo": 2})
        );
        assert_blind("the audit entry", &audits[0], s);
        // The event that tells search and live pages: a save-like `doc.updated`, no hidden fact.
        let facts: Vec<Value> = sqlx::query_scalar(
            "SELECT facts FROM penfii.domain_events WHERE target_id=$1::uuid AND event_kind='doc.updated'
             AND facts->>'source'='restore'",
        )
        .bind(&s.page)
        .fetch_all(&env.pool)
        .await
        .unwrap();
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0]["restoredVersionNo"], 1);
        assert_blind("the event", &facts[0], s);
    }
}

// ---------------------------------------------------------------------------------------------
// The addendum: the channels a preserved hidden reference could leak through
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_preserved_hidden_reference_opens_no_channel(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "c").await;
    let inbox_before = inbox_rows(&env).await;
    let reply = http_restore(&env, &p.editor, &s, 1, s.plain_revision).await;
    assert_eq!(reply.status, 200, "{:?}", reply.body);

    // Notifications: restoring a page body mentions and notifies no one (a mention inside the restored text included).
    assert_eq!(inbox_rows(&env).await, inbox_before);
    let inbox = mcp_ok(
        &env,
        &p.viewer.token,
        "inbox_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    assert!(inbox["items"].as_array().unwrap().is_empty(), "{inbox}");
    assert_blind("the viewer's inbox", &inbox, &s);

    // Back-references: only who can read the target learns that the page names it.
    let owner_refs = mcp_ok(&env, &p.owner, "doc_references", json!({"docId": s.hid})).await;
    assert!(owner_refs.to_string().contains(&s.page), "{owner_refs}");
    for who in [&p.editor, &p.viewer, &p.manager] {
        assert_eq!(
            mcp_err(&env, &who.token, "doc_references", json!({"docId": s.hid})).await,
            "not_found"
        );
        let rest_refs = rest(
            &env,
            "GET",
            &format!("/v1/docs/{}/references", s.hid),
            &who.cookie,
            None,
            None,
        )
        .await;
        assert_eq!(rest_refs.status, 404);
    }
    let outsider = rest(
        &env,
        "GET",
        &format!("/v1/docs/{}/references", s.hid),
        &env.outsider_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(outsider.status, 404);
    // The reference the editor can read is a back-reference for them.
    let open_refs = mcp_ok(
        &env,
        &p.editor.token,
        "doc_references",
        json!({"docId": s.open}),
    )
    .await;
    assert!(open_refs.to_string().contains(&s.page), "{open_refs}");

    // Resolving a hidden target says the same as resolving a target that does not exist.
    let resolve = |who: &str, id: &str| {
        let who = who.to_string();
        let args = json!({"workspaceId": env.workspace_id, "items": [{"kind": "DOC", "id": id}]});
        let env = &env;
        async move { mcp_ok(env, &who, "doc_resolve_references", args).await }
    };
    let hidden = resolve(&p.editor.token, &s.hid).await;
    let nowhere = resolve(&p.editor.token, &Uuid::new_v4().to_string()).await;
    assert_eq!(
        hidden.to_string().replace(&s.hid, "ID"),
        nowhere.to_string().replace(
            &nowhere["items"][0]["id"].as_str().unwrap_or("").to_string(),
            "ID"
        ),
        "hidden and gone look the same"
    );

    // Response metadata: every other reader's view of the page is as blind as the restorer's.
    for who in [&p.editor, &p.viewer, &p.manager] {
        let view = mcp_ok(&env, &who.token, "doc_get", json!({"docId": s.page})).await;
        assert_blind("a reader's view", &view, &s);
        assert_eq!(
            view["content"]
                .as_str()
                .unwrap()
                .matches("penfii:restricted/")
                .count(),
            1
        );
        let versions = mcp_ok(
            &env,
            &who.token,
            "doc_version_list",
            json!({"docId": s.page}),
        )
        .await;
        assert_blind("the history", &versions, &s);
        let frozen = mcp_ok(
            &env,
            &who.token,
            "doc_version_get",
            json!({"docId": s.page, "versionNo": 1}),
        )
        .await;
        assert_blind("a Version", &frozen, &s);
    }
    let outsider_view = rest(
        &env,
        "GET",
        &format!("/v1/docs/{}", s.page),
        &env.outsider_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(outsider_view.status, 404);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn search_of_a_restored_page_shows_the_hidden_target_to_no_one_who_cannot_read_it(
    pool: PgPool,
) {
    crate::common::migrate(&pool).await;
    let Some(engine) = search_engine(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let tweak = engine.clone();
    let env = setup_with(pool, move |config| config.search = Some(tweak)).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "d").await;
    let reply = http_restore(&env, &p.editor, &s, 1, s.plain_revision).await;
    assert_eq!(reply.status, 200, "{:?}", reply.body);
    index_now(&engine, env.workspace_id).await;

    let find = |who: String, query: &'static str| {
        let env = &env;
        async move {
            let reply = modern_call(
                &env.app,
                &who,
                "search",
                json!({"workspaceId": env.workspace_id, "query": query}),
            )
            .await;
            structured(&reply).clone()
        }
    };
    // The restored page is found by its own words, by everyone who may read it, and its excerpt is blind.
    for who in [&p.editor, &p.viewer, &p.manager] {
        let found = find(who.token.clone(), "Intro").await;
        assert!(found.to_string().contains(&s.page), "{found}");
        assert_blind("a search answer", &found, &s);
    }
    // The hidden target's title finds the target for the one who may read it, and never the page that names it.
    let owner = find(p.owner.clone(), "Zyxquartz").await;
    assert!(owner.to_string().contains(&s.hid), "{owner}");
    assert!(
        !owner.to_string().contains(&format!("\"{}\"", s.page)),
        "the page does not carry the target's title: {owner}"
    );
    for who in [&p.editor, &p.viewer, &p.manager] {
        let none = find(who.token.clone(), "Zyxquartz").await;
        // (The answer echoes the person's own query; the results are what matters.)
        assert_eq!(none["results"], json!([]), "{none}");
    }
}

fn prefix_of(pool: &PgPool) -> String {
    use sha2::Digest;
    let database = pool.connect_options().get_database().unwrap().to_owned();
    let hash = sha2::Sha256::digest(database.as_bytes());
    let hex: String = hash[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("t{hex}rst")
}

async fn search_engine(pool: &PgPool) -> Option<penfii_core::search::SearchEngine> {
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

async fn index_now(engine: &penfii_core::search::SearchEngine, workspace_id: Uuid) {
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

// ---------------------------------------------------------------------------------------------
// Rights, conflicts, permission changes
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn roles_decide_at_the_time_of_the_restore(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "e").await;
    let versions_before = versions(&env, &s).await;

    // A viewer is refused (403 / forbidden), someone outside the Workspace gets not_found; nothing changes.
    let refused = http_restore(&env, &p.viewer, &s, 1, s.plain_revision).await;
    assert_eq!(refused.status, 403, "{:?}", refused.body);
    assert_eq!(
        mcp_err(
            &env,
            &p.viewer.token,
            "doc_version_restore",
            json!({"docId": s.page, "versionNo": 1, "expectedRevision": s.plain_revision})
        )
        .await,
        "forbidden"
    );
    let outside = rest(
        &env,
        "POST",
        &format!("/v1/docs/{}/versions/1/restore", s.page),
        &env.outsider_cookie,
        None,
        Some(json!({"expectedRevisionNo": s.plain_revision})),
    )
    .await;
    assert_eq!(outside.status, 404);
    assert_eq!(stored(&env, &s).await.2, s.plain_revision);
    assert_eq!(
        versions(&env, &s).await,
        versions_before,
        "a refusal keeps nothing"
    );
    assert!(restore_audits(&env, &s).await.is_empty());

    // An unknown Version is not_found and changes nothing either.
    let missing = http_restore(&env, &p.editor, &s, 9, s.plain_revision).await;
    assert_eq!(missing.status, 404);
    assert_eq!(versions(&env, &s).await, versions_before);

    // A stale revision is a conflict on both transports, and names the current revision.
    let stale = http_restore(&env, &p.editor, &s, 1, s.plain_revision - 1).await;
    assert_eq!(stale.status, 409, "{:?}", stale.body);
    assert_eq!(stale.body["code"], "version_conflict", "{:?}", stale.body);
    assert_eq!(
        stale.body["currentRevision"], s.plain_revision,
        "{:?}",
        stale.body
    );
    let reply = modern_call(
        &env.app,
        &p.editor.token,
        "doc_version_restore",
        json!({"docId": s.page, "versionNo": 1, "expectedRevision": s.plain_revision - 1}),
    )
    .await;
    assert_eq!(structured(&reply)["error"]["code"], "version_conflict");
    assert_eq!(
        structured(&reply)["error"]["details"]["currentRevision"],
        s.plain_revision
    );
    assert_eq!(stored(&env, &s).await.2, s.plain_revision);

    // The page manager may restore; so may the editor (the other scenes).
    let by_manager = mcp_restore(&env, &p.manager, &s, 1, s.plain_revision).await;
    assert_eq!(by_manager["revisionNo"], s.plain_revision + 1);
    let t = scene(&env, &p, "f").await;
    assert_eq!(
        http_restore(&env, &p.editor, &t, 1, t.plain_revision)
            .await
            .status,
        200
    );

    // A second request at the old revision after a successful restore is a conflict (a retry never applies twice).
    let again = http_restore(&env, &p.manager, &s, 1, s.plain_revision).await;
    assert_eq!(again.status, 409);
    assert_eq!(restore_audits(&env, &s).await.len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_restores_at_one_revision_make_one_revision(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "g").await;
    let (left, right) = tokio::join!(
        http_restore(&env, &p.editor, &s, 1, s.plain_revision),
        http_restore(&env, &p.manager, &s, 1, s.plain_revision),
    );
    let mut codes = [left.status.as_u16(), right.status.as_u16()];
    codes.sort_unstable();
    assert_eq!(codes, [200, 409], "{:?} {:?}", left.body, right.body);
    assert_eq!(stored(&env, &s).await.2, s.plain_revision + 1);
    assert_eq!(restore_audits(&env, &s).await.len(), 1);
    assert_eq!(
        versions(&env, &s).await.len(),
        2,
        "one overwritten page was kept, once"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rights_changed_between_reading_the_version_and_restoring_it_are_honoured(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;

    // The editor reads Version 1 while the open page is readable and the other is hidden.
    let s = scene(&env, &p, "h").await;
    let frozen = mcp_ok(
        &env,
        &p.editor.token,
        "doc_version_get",
        json!({"docId": s.page, "versionNo": 1}),
    )
    .await;
    assert!(
        frozen["content"]
            .as_str()
            .unwrap()
            .contains(&format!("penfii:doc/{}", s.open))
    );
    // Then the open page becomes private and the hidden one becomes readable.
    mcp_ok(
        &env,
        &p.owner,
        "doc_set_visibility",
        json!({"docId": s.open, "visibility": "RESTRICTED"}),
    )
    .await;
    mcp_ok(
        &env,
        &p.owner,
        "doc_set_visibility",
        json!({"docId": s.hid, "visibility": "WORKSPACE", "expected": {"visibility": "RESTRICTED"}}),
    )
    .await;
    let restored = mcp_restore(&env, &p.editor, &s, 1, s.plain_revision).await;
    let text = text_of(&restored);
    assert!(
        !text.contains(&s.open),
        "the page that became private is not shown: {text}"
    );
    assert!(
        text.contains(&format!("penfii:doc/{}", s.hid)),
        "the one that became readable is: {text}"
    );
    assert_eq!(text.matches("penfii:restricted/").count(), 1);
    // Nothing was dropped or refused: the stored text is the Version's.
    assert_eq!(stored(&env, &s).await.1, s.raw);

    // Rights lost before the restore: an editor made a viewer is refused; a person who lost the page is told not_found.
    let t = scene(&env, &p, "i").await;
    mcp_ok(
        &env,
        &p.owner,
        "doc_set_participants",
        json!({"docId": t.page, "participants": [
            {"userId": env.owner_id, "role": "MANAGER"},
            {"userId": p.editor.id, "role": "VIEWER"}, {"userId": p.viewer.id, "role": "VIEWER"},
            {"userId": p.manager.id, "role": "MANAGER"}]}),
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &p.editor.token,
            "doc_version_restore",
            json!({"docId": t.page, "versionNo": 1, "expectedRevision": t.plain_revision})
        )
        .await,
        "forbidden"
    );
    assert_eq!(stored(&env, &t).await.2, t.plain_revision);
    mcp_ok(
        &env,
        &p.owner,
        "doc_set_visibility",
        json!({"docId": t.page, "visibility": "RESTRICTED"}),
    )
    .await;
    mcp_ok(&env, &p.owner, "doc_set_participants",
        json!({"docId": t.page, "participants": [{"userId": env.owner_id, "role": "MANAGER"}, {"userId": p.manager.id, "role": "MANAGER"}]})).await;
    assert_eq!(
        http_restore(&env, &p.editor, &t, 1, t.plain_revision)
            .await
            .status,
        404
    );
    assert_eq!(stored(&env, &t).await.2, t.plain_revision);
}

// ---------------------------------------------------------------------------------------------
// The overwritten page is kept; equal states change nothing; gone targets
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_overwritten_page_is_kept_once_and_an_equal_page_changes_nothing(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "j").await;

    // Restoring Version 1 keeps the plain page as Version 2.
    let first = mcp_restore(&env, &p.editor, &s, 1, s.plain_revision).await;
    assert_eq!(first["keptVersionNo"], 2);
    // The page now equals Version 1: restoring it again changes nothing (no revision, no Version, no audit entry).
    let revision = first["revisionNo"].as_i64().unwrap();
    let same = http_restore(&env, &p.editor, &s, 1, revision).await;
    assert_eq!(same.status, 200);
    assert_eq!(same.body["revisionNo"], revision);
    assert_eq!(same.body["keptVersionNo"], Value::Null);
    assert_eq!(versions(&env, &s).await.len(), 2);
    assert_eq!(restore_audits(&env, &s).await.len(), 1);
    // Going back to Version 2 keeps nothing new: Version 1 already holds the page as it is.
    let back = http_restore(&env, &p.editor, &s, 2, revision).await;
    assert_eq!(back.status, 200, "{:?}", back.body);
    assert_eq!(back.body["keptVersionNo"], Value::Null);
    assert_eq!(back.body["revisionNo"], revision + 1);
    assert_eq!(text_of(&back.body), "Plain text j.".to_string());
    assert_eq!(versions(&env, &s).await.len(), 2, "History did not grow");
    // The reference rows follow the stored text again.
    assert_eq!(targets(&env, &s).await, vec![]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_target_that_is_gone_is_kept_and_looks_like_a_hidden_one(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let hidden = scene(&env, &p, "same").await;
    let gone = scene(&env, &p, "same").await;
    // The target of `gone` is purged for good after the Version was frozen.
    // (Test database only: the row is removed past its foreign keys, as a purge does.)
    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.doc_pages WHERE id=$1::uuid")
        .bind(&gone.hid)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let a = http_restore(&env, &p.editor, &hidden, 1, hidden.plain_revision).await;
    let b = http_restore(&env, &p.editor, &gone, 1, gone.plain_revision).await;
    assert_eq!(
        (a.status.as_u16(), b.status.as_u16()),
        (200, 200),
        "{:?} {:?}",
        a.body,
        b.body
    );
    // The same answer: the restorer cannot tell hidden from gone, and neither is dropped from the stored text.
    assert_eq!(shape(&a.body, &hidden), shape(&b.body, &gone));
    assert_eq!(
        stored(&env, &gone).await.1,
        gone.raw,
        "the link to the gone target is kept as stored"
    );
    assert_blind("the answer", &b.body, &gone);
}

// ---------------------------------------------------------------------------------------------
// Attachments: no new read path
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_restore_gives_no_one_a_new_way_to_read_a_file(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let p = people(&env).await;
    let file = mcp_ok(
        &env,
        &p.owner,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "plan.txt",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(b"secret plan")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let make = |tag: &'static str| {
        let env = &env;
        let p = &p;
        let file = file.clone();
        async move {
            let text = format!("File [plan](penfii:file/{file}) {tag}");
            let page = mcp_ok(
                env,
                &p.owner,
                "doc_create",
                json!({"workspaceId": env.workspace_id, "title": format!("Files {tag}"), "content": markdown(&text),
                       "participants": [{"userId": p.editor.id, "role": "EDITOR"}, {"userId": p.viewer.id, "role": "VIEWER"}]}),
            )
            .await;
            let id = page["id"].as_str().unwrap().to_string();
            mcp_ok(
                env,
                &p.owner,
                "doc_version_create",
                json!({"docId": id, "expectedRevision": page["revisionNo"]}),
            )
            .await;
            let plain = mcp_ok(
                env,
                &p.owner,
                "doc_save",
                json!({"docId": id, "expectedRevision": page["revisionNo"], "content": markdown("No file now")}),
            )
            .await;
            (id, plain["revisionNo"].as_i64().unwrap(), text)
        }
    };
    let rows = |page: String| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.doc_page_files WHERE page_id=$1::uuid",
            )
            .bind(page)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let readable = |who: &Person| {
        let env = &env;
        let token = who.token.clone();
        let file = file.clone();
        async move {
            let reply = modern_call(&env.app, &token, "file_status", json!({"fileId": file})).await;
            reply.body["result"]["isError"] == false
        }
    };

    // Case 1: the page no longer carries the file (its grace ended; a Version still names it). The editor cannot read the
    // file themselves, so restoring the Version does not attach it: the link stays in the text, no row is made, and the
    // editor and the viewer still cannot open the file.
    let (page, revision, text) = make("one").await;
    sqlx::query("DELETE FROM penfii.doc_page_files WHERE page_id=$1::uuid")
        .bind(&page)
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(!readable(&p.editor).await && !readable(&p.viewer).await);
    let done = mcp_ok(
        &env,
        &p.editor.token,
        "doc_version_restore",
        json!({"docId": page, "versionNo": 1, "expectedRevision": revision}),
    )
    .await;
    assert_eq!(rows(page.clone()).await, 0, "no new attachment row");
    assert!(
        !readable(&p.editor).await && !readable(&p.viewer).await,
        "no new read path"
    );
    assert!(
        !done["content"].as_str().unwrap().contains(&file),
        "the file is not named to someone who cannot open it"
    );
    let owner_text = mcp_ok(&env, &p.owner, "doc_get", json!({"docId": page})).await;
    assert_eq!(
        owner_text["content"], text,
        "the stored text keeps the link"
    );

    // Case 2: the person who uploaded the file restores: they may read it, so the page carries it again for its readers.
    let (page, revision, _) = make("two").await;
    sqlx::query("DELETE FROM penfii.doc_page_files WHERE page_id=$1::uuid")
        .bind(&page)
        .execute(&env.pool)
        .await
        .unwrap();
    mcp_ok(
        &env,
        &p.owner,
        "doc_version_restore",
        json!({"docId": page, "versionNo": 1, "expectedRevision": revision}),
    )
    .await;
    assert_eq!(rows(page.clone()).await, 1);
    assert!(
        readable(&p.viewer).await,
        "the owner's own file reaches the page's readers once the page carries it"
    );

    // Case 3: a page that still carries the file keeps it through a restore, whoever restores.
    let (page, revision, _) = make("three").await;
    assert_eq!(rows(page.clone()).await, 1);
    mcp_ok(
        &env,
        &p.editor.token,
        "doc_version_restore",
        json!({"docId": page, "versionNo": 1, "expectedRevision": revision}),
    )
    .await;
    assert_eq!(rows(page).await, 1);
}

/// PFI-348: a Version says how it came to be, and one made before that was recorded says nothing. What a restore saves
/// is the Version's own stored title and text, taken through the save rule, compared row with row.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_version_says_its_origin_and_a_restore_saves_its_stored_text(pool: PgPool) {
    let env = setup(pool).await;
    let p = people(&env).await;
    let s = scene(&env, &p, "origin").await;
    let done = http_restore(&env, &p.editor, &s, 1, s.plain_revision).await;
    assert_eq!(done.status, 200, "{:?}", done.body);

    let (title, text): (String, String) = sqlx::query_as(
        "SELECT title, content_md FROM penfii.doc_versions WHERE page_id=$1::uuid AND version_no=1",
    )
    .bind(&s.page)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let checked = penfii_core::mdbody::check(
        &text,
        penfii_core::mdbody::Rules {
            max_bytes: usize::MAX,
            allow_blank: true,
        },
    )
    .unwrap();
    let saved = stored(&env, &s).await;
    assert_eq!((saved.0, saved.1), (title, checked.text));
    assert!(!stored(&env, &s).await.1.contains("penfii:restricted/"));

    // A row as an earlier release wrote it.
    sqlx::query(
        "INSERT INTO penfii.doc_versions(page_id,version_no,title,content_hash,source_revision_no,created_by,content_md)
         SELECT page_id,3,'earlier',content_hash,source_revision_no,created_by,content_md
         FROM penfii.doc_versions WHERE page_id=$1::uuid AND version_no=1",
    )
    .bind(&s.page)
    .execute(&env.pool)
    .await
    .unwrap();
    let list = mcp_ok(
        &env,
        &p.editor.token,
        "doc_version_list",
        json!({"docId": s.page}),
    )
    .await;
    let origins: Vec<(i64, Option<&str>)> = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| (v["versionNo"].as_i64().unwrap(), v["origin"].as_str()))
        .collect();
    assert_eq!(
        origins,
        [(3, None), (2, Some("beforeRestore")), (1, Some("manual"))]
    );
    assert!(!list["items"][0].as_object().unwrap().contains_key("origin"));
    let one = mcp_ok(
        &env,
        &p.editor.token,
        "doc_version_get",
        json!({"docId": s.page, "versionNo": 2}),
    )
    .await;
    assert_eq!(one["origin"], "beforeRestore");
}
