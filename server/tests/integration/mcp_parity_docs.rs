//! API/MCP completeness for Docs and the message position (owner rule, 2026-12-15): what a person can do over HTTP in the Doc area they can do through
//! MCP with the same rights, refusals and side effects. Every test makes the same call on both interfaces and compares rows,
//! answers and the events core writes; a refusal is compared for a person who may not see or change the page.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, user_id};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    conversation:read conversation:write doc:read doc:write file:read file:write team:write admin:read";

async fn web(
    env: &Env,
    cookie: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let reply = rest(env, method, path, cookie, None, body).await;
    (reply.status.as_u16(), reply.body)
}

async fn web_keyed(env: &Env, cookie: &str, path: &str, body: Value) -> (u16, Value) {
    let key = Uuid::new_v4().to_string();
    let reply = rest(env, "POST", path, cookie, Some(&key), Some(body)).await;
    (reply.status.as_u16(), reply.body)
}

async fn web_ok(env: &Env, cookie: &str, method: &str, path: &str, body: Option<Value>) -> Value {
    let (status, value) = web(env, cookie, method, path, body).await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {value}"
    );
    value
}

async fn project(env: &Env, name: &str, grants: &[(Uuid, &str)]) -> String {
    let made = web_ok(
        env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    let id = made["id"].as_str().unwrap().to_string();
    for (user, role) in grants {
        web_ok(
            env,
            &env.owner_cookie,
            "PUT",
            &format!("/v1/projects/{id}/grants/{user}"),
            Some(json!({"role": role})),
        )
        .await;
    }
    id
}

async fn doc(env: &Env, body: Value) -> String {
    let made = web_ok(
        env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/workspaces/{}/docs", env.workspace_id),
        Some(body),
    )
    .await;
    made["id"].as_str().unwrap().to_string()
}

/// What core has written so far: events by kind, and the number of audit, inbox, activity and outbox (search, realtime) rows.
async fn events(env: &Env) -> BTreeMap<String, i64> {
    let mut all: BTreeMap<String, i64> = sqlx::query_as::<_, (String, i64)>(
        "SELECT 'event:' || event_kind, count(*) FROM penfii.domain_events GROUP BY event_kind",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap()
    .into_iter()
    .collect();
    for table in ["audit_entries", "inbox_items", "activity_entries", "outbox"] {
        let n: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM penfii.{table}"))
            .fetch_one(&env.pool)
            .await
            .unwrap();
        all.insert(table.to_string(), n);
    }
    all
}

fn delta(before: &BTreeMap<String, i64>, after: &BTreeMap<String, i64>) -> BTreeMap<String, i64> {
    after
        .iter()
        .filter_map(|(kind, n)| {
            let change = n - before.get(kind).copied().unwrap_or(0);
            (change != 0).then(|| (kind.clone(), change))
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// ticket_create derivedFrom
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_made_from_a_doc_is_checked_over_mcp_as_over_http(pool: PgPool) {
    let env = setup(pool).await;
    let author_cookie = add_member(&env, "author@penfii.test", "MEMBER").await;
    let reader_cookie = add_member(&env, "reader@penfii.test", "MEMBER").await;
    let author = user_id(&env, "author@penfii.test").await;
    let reader = user_id(&env, "reader@penfii.test").await;
    let author_token = token_for(&env, &author_cookie, SCOPES).await;
    let reader_token = token_for(&env, &reader_cookie, SCOPES).await;

    // The Doc is private to the owner and the author, with a comment of the author's.
    let secret = doc(
        &env,
        json!({"title": "Minutes", "visibility": "RESTRICTED", "contentMd": "Buy milk",
               "participants": [{"userId": author, "role": "EDITOR"}]}),
    )
    .await;
    let comment = web_ok(
        &env,
        &author_cookie,
        "POST",
        &format!("/v1/docs/{secret}/comments"),
        Some(json!({"bodyMd": "do this"})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let equal = project(&env, "Equal", &[(author, "EDITOR")]).await;
    let wider = project(&env, "Wider", &[(author, "EDITOR"), (reader, "EDITOR")]).await;

    let derived = json!({"docId": secret, "commentId": comment});
    let create = |project: &str, derived: Value| json!({"projectId": project, "title": "From a Doc", "description": {"format": "plain", "value": "quoted"}, "derivedFrom": derived});

    // A Project the Doc's readers equal: both interfaces make the Ticket, with the same fields.
    let via_mcp = mcp_ok(
        &env,
        &author_token,
        "ticket_create",
        create(&equal, derived.clone()),
    )
    .await;
    let (status, via_web) = web_keyed(
        &env,
        &author_cookie,
        &format!("/v1/projects/{equal}/tickets"),
        json!({"title": "From a Doc", "hierarchyKind": "TASK", "descriptionMd": "quoted", "derivedFrom": derived}),
    )
    .await;
    assert_eq!(status, 201, "{via_web}");
    for field in ["title", "hierarchyKind", "projectId", "createdBy"] {
        assert_eq!(via_mcp[field], via_web[field], "{field}");
    }

    // A Project with a reader of that Project who cannot read the Doc: refused by both, nothing written.
    let tickets_before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let (status, body) = web_keyed(
        &env,
        &author_cookie,
        &format!("/v1/projects/{wider}/tickets"),
        json!({"title": "From a Doc", "hierarchyKind": "TASK", "descriptionMd": "quoted", "derivedFrom": derived}),
    )
    .await;
    assert!(
        status == 400 || status == 403 || status == 409 || status == 422,
        "{status} {body}"
    );
    let code = mcp_err(
        &env,
        &author_token,
        "ticket_create",
        create(&wider, derived.clone()),
    )
    .await;
    assert_eq!(
        code,
        body["code"].as_str().unwrap(),
        "the refusal code is the web's"
    );
    let tickets_after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.tickets")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(
        tickets_before, tickets_after,
        "a refused call writes nothing"
    );

    // Without the declaration nothing checks it (the server cannot tell where the text came from): the same on both interfaces.
    mcp_ok(
        &env,
        &author_token,
        "ticket_create",
        json!({"projectId": wider, "title": "Typed by hand"}),
    )
    .await;

    // A Doc the caller cannot read is refused as over HTTP (the same answer as for a Doc that does not exist), and says nothing more.
    let (status, body) = web_keyed(
        &env,
        &reader_cookie,
        &format!("/v1/projects/{wider}/tickets"),
        json!({"title": "Peek", "hierarchyKind": "TASK", "derivedFrom": {"docId": secret}}),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    let hidden = mcp_err(
        &env,
        &reader_token,
        "ticket_create",
        json!({"projectId": wider, "title": "Peek", "derivedFrom": {"docId": secret}}),
    )
    .await;
    // Each interface names the same refusal in its own words (`validation` on the web, `invalid_arguments` in MCP).
    assert_eq!(
        (body["code"].as_str().unwrap(), hidden.as_str()),
        ("validation", "invalid_arguments")
    );
    let absent = mcp_err(
        &env,
        &reader_token,
        "ticket_create",
        json!({"projectId": wider, "title": "Peek", "derivedFrom": {"docId": Uuid::new_v4()}}),
    )
    .await;
    assert_eq!(
        hidden, absent,
        "a hidden and a missing Doc are refused alike"
    );

    // The shape of the declaration is checked before anything runs.
    assert_eq!(
        mcp_err(
            &env,
            &author_token,
            "ticket_create",
            json!({"projectId": equal, "title": "x", "derivedFrom": {"docId": "nope"}})
        )
        .await,
        "invalid_arguments"
    );
    assert_eq!(
        mcp_err(
            &env,
            &author_token,
            "ticket_create",
            json!({"projectId": equal, "title": "x", "derivedFrom": {}})
        )
        .await,
        "invalid_arguments"
    );
}

// ---------------------------------------------------------------------------------------------
// doc_move_preview
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_preview_answers_as_over_http_and_changes_nothing(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let p = project(&env, "Preview", &[]).await;
    let parent = doc(&env, json!({"title": "Parent", "visibility": "WORKSPACE"})).await;
    let page = doc(&env, json!({"title": "Page", "visibility": "WORKSPACE"})).await;
    let hidden = doc(&env, json!({"title": "Hidden", "visibility": "RESTRICTED"})).await;

    let before = events(&env).await;
    let page_before = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/docs/{page}"),
        None,
    )
    .await;
    for placement in [
        json!({"parentId": parent}),
        json!({"parentId": parent, "projectId": p}),
        json!({"projectId": p}),
        json!({"parentId": null}),
    ] {
        let http = web_ok(
            &env,
            &env.owner_cookie,
            "POST",
            &format!("/v1/docs/{page}/move-preview"),
            Some(placement.clone()),
        )
        .await;
        let mut args = placement.clone();
        args["docId"] = json!(page);
        let mcp = mcp_ok(&env, &owner, "doc_move_preview", args).await;
        assert_eq!(mcp, http, "{placement}");
    }
    // At least one of the placements above is stopped by a rule, one is allowed: both shapes were compared.
    let stopped = mcp_ok(
        &env,
        &owner,
        "doc_move_preview",
        json!({"docId": page, "parentId": parent, "projectId": p}),
    )
    .await;
    let allowed = mcp_ok(
        &env,
        &owner,
        "doc_move_preview",
        json!({"docId": page, "parentId": parent}),
    )
    .await;
    assert_ne!(stopped["ok"], allowed["ok"], "{stopped} {allowed}");

    // Nothing moved and nothing was written.
    let page_after = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/docs/{page}"),
        None,
    )
    .await;
    assert_eq!(page_before, page_after);
    assert_eq!(events(&env).await, before);

    // A page the person cannot read is not found; one they may read but not move is refused, as over HTTP.
    let (status, _) = web(
        &env,
        &member_cookie,
        "POST",
        &format!("/v1/docs/{hidden}/move-preview"),
        Some(json!({"parentId": null})),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(
        mcp_err(
            &env,
            &member,
            "doc_move_preview",
            json!({"docId": hidden, "parentId": null})
        )
        .await,
        "not_found"
    );
    let (status, body) = web(
        &env,
        &member_cookie,
        "POST",
        &format!("/v1/docs/{page}/move-preview"),
        Some(json!({"parentId": parent})),
    )
    .await;
    let reply = crate::mcp_oauth::modern_call(
        &env.app,
        &member,
        "doc_move_preview",
        json!({"docId": page, "parentId": parent}),
    )
    .await;
    if reply.body["result"]["isError"] == true {
        assert!(
            status >= 400,
            "{status} {body}: MCP refused, the web did not"
        );
        assert_eq!(
            crate::mcp_oauth::error_code(&reply),
            if status == 403 {
                "forbidden"
            } else {
                "not_found"
            }
        );
    } else {
        assert_eq!(crate::mcp_oauth::structured(&reply), &body);
    }
}

// ---------------------------------------------------------------------------------------------
// doc_project_conflicts_list, doc_project_conflict_repair
// ---------------------------------------------------------------------------------------------

/// A parent in a Project with sub-pages that have no Project: what trees made before the one-Project rule look like.
async fn conflicted(env: &Env, parent: &str, project: &str, name: &str) -> String {
    let child = doc(
        env,
        json!({"title": name, "visibility": "WORKSPACE", "parentId": parent, "projectId": project}),
    )
    .await;
    sqlx::query("UPDATE penfii.doc_pages SET project_id = NULL WHERE id = $1")
        .bind(Uuid::parse_str(&child).unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    child
}

async fn project_of(env: &Env, page: &str) -> Value {
    web_ok(
        env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/docs/{page}"),
        None,
    )
    .await["projectId"]
        .clone()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_tree_that_mixes_projects_is_listed_and_repaired_over_mcp_as_over_http(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let p = project(&env, "Mixed", &[]).await;
    let parent = doc(
        &env,
        json!({"title": "Parent", "visibility": "WORKSPACE", "projectId": p}),
    )
    .await;
    let by_web = conflicted(&env, &parent, &p, "By web").await;
    let by_mcp = conflicted(&env, &parent, &p, "By MCP").await;
    let by_detach = conflicted(&env, &parent, &p, "Detached").await;
    let stale = conflicted(&env, &parent, &p, "Stale").await;

    // The list is the same on both interfaces; an ordinary member manages none of the pages.
    let http = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/docs/project-conflicts"),
        None,
    )
    .await;
    let mcp = mcp_ok(
        &env,
        &owner,
        "doc_project_conflicts_list",
        json!({"workspaceId": ws}),
    )
    .await;
    assert_eq!(mcp, http);
    assert_eq!(mcp["items"].as_array().unwrap().len(), 4);
    let none = mcp_ok(
        &env,
        &member,
        "doc_project_conflicts_list",
        json!({"workspaceId": ws}),
    )
    .await;
    assert_eq!(
        none,
        web_ok(
            &env,
            &member_cookie,
            "GET",
            &format!("/v1/workspaces/{ws}/docs/project-conflicts"),
            None
        )
        .await
    );
    assert_eq!(none["items"].as_array().unwrap().len(), 0);

    // Repairing the same way over HTTP and MCP changes the same rows and writes the same events.
    let before = events(&env).await;
    web_ok(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/docs/{by_web}/project-conflict-repair"),
        Some(json!({"parentId": parent, "action": "ADOPT_PARENT_PROJECT"})),
    )
    .await;
    let after_web = events(&env).await;
    mcp_ok(
        &env,
        &owner,
        "doc_project_conflict_repair",
        json!({"docId": by_mcp, "parentId": parent, "action": "ADOPT_PARENT_PROJECT"}),
    )
    .await;
    let after_mcp = events(&env).await;
    assert_eq!(
        delta(&before, &after_web),
        delta(&after_web, &after_mcp),
        "the events written"
    );
    assert!(
        !delta(&before, &after_web).is_empty(),
        "the repair is an event"
    );
    assert_eq!(project_of(&env, &by_web).await, json!(p));
    assert_eq!(project_of(&env, &by_mcp).await, json!(p));

    // DETACH takes the page out from under its parent and keeps the rest.
    mcp_ok(
        &env,
        &owner,
        "doc_project_conflict_repair",
        json!({"docId": by_detach, "parentId": parent, "action": "DETACH"}),
    )
    .await;
    let detached = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/docs/{by_detach}"),
        None,
    )
    .await;
    assert!(detached["parentId"].is_null());
    assert_eq!(
        mcp_ok(
            &env,
            &owner,
            "doc_project_conflicts_list",
            json!({"workspaceId": ws})
        )
        .await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // A parent other than the one listed, or a page that no longer disagrees: the same refusal on both, nothing changes. A retry is safe.
    let other = doc(&env, json!({"title": "Other", "visibility": "WORKSPACE"})).await;
    let (status, body) = web(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/docs/{stale}/project-conflict-repair"),
        Some(json!({"parentId": other, "action": "DETACH"})),
    )
    .await;
    assert!(status >= 400, "{status} {body}");
    let code = mcp_err(
        &env,
        &owner,
        "doc_project_conflict_repair",
        json!({"docId": stale, "parentId": other, "action": "DETACH"}),
    )
    .await;
    assert_eq!(code, body["code"].as_str().unwrap());
    assert_eq!(project_of(&env, &stale).await, Value::Null);
    let again = mcp_err(
        &env,
        &owner,
        "doc_project_conflict_repair",
        json!({"docId": by_mcp, "parentId": parent, "action": "ADOPT_PARENT_PROJECT"}),
    )
    .await;
    let (status, body) = web(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/docs/{by_mcp}/project-conflict-repair"),
        Some(json!({"parentId": parent, "action": "ADOPT_PARENT_PROJECT"})),
    )
    .await;
    assert!(status >= 400);
    assert_eq!(again, body["code"].as_str().unwrap());

    // A person who does not manage the page is refused as over HTTP (the page is readable by the Workspace: forbidden).
    let (status, _) = web(
        &env,
        &member_cookie,
        "POST",
        &format!("/v1/docs/{stale}/project-conflict-repair"),
        Some(json!({"parentId": parent, "action": "DETACH"})),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        mcp_err(
            &env,
            &member,
            "doc_project_conflict_repair",
            json!({"docId": stale, "parentId": parent, "action": "DETACH"})
        )
        .await,
        "forbidden"
    );
    // The action is an enum.
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "doc_project_conflict_repair",
            json!({"docId": stale, "parentId": parent, "action": "MERGE"})
        )
        .await,
        "invalid_arguments"
    );
}

// ---------------------------------------------------------------------------------------------
// doc_template_get
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_template_is_read_over_mcp_as_over_http(pool: PgPool) {
    let env = setup(pool).await;
    let outsider = token_for(&env, &env.outsider_cookie, SCOPES).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let source = doc(&env, json!({"title": "Source", "visibility": "WORKSPACE", "contentMd": "# Weekly\n\n- [ ] item"})).await;
    let made = mcp_ok(
        &env,
        &owner,
        "doc_template_create",
        json!({"workspaceId": ws, "name": "Weekly", "fromDocId": source}),
    )
    .await;
    let id = made["id"].as_str().unwrap().to_string();

    let http = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/doc-templates/{id}"),
        None,
    )
    .await;
    let mcp = mcp_ok(
        &env,
        &owner,
        "doc_template_get",
        json!({"workspaceId": ws, "templateId": id}),
    )
    .await;
    assert_eq!(mcp["name"], http["name"]);
    assert_eq!(mcp["version"], http["version"]);
    assert_eq!(
        mcp["content"], http["contentMd"],
        "the Markdown is the same text"
    );
    assert_eq!(mcp["format"], "markdown");
    // doc_template_update takes the version it shows.
    mcp_ok(&env, &owner, "doc_template_update", json!({"workspaceId": ws, "templateId": id, "expectedVersion": mcp["version"], "name": "Weekly 2"})).await;

    // Someone of another Workspace, and a template that does not exist, are refused alike on both interfaces.
    let missing = Uuid::new_v4();
    let (status, _) = web(
        &env,
        &env.outsider_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/doc-templates/{id}"),
        None,
    )
    .await;
    let code = mcp_err(
        &env,
        &outsider,
        "doc_template_get",
        json!({"workspaceId": ws, "templateId": id}),
    )
    .await;
    assert_eq!(
        (status, code.as_str()),
        (
            if status == 403 { 403 } else { 404 },
            if status == 403 {
                "forbidden"
            } else {
                "not_found"
            }
        )
    );
    let (status, _) = web(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/doc-templates/{missing}"),
        None,
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "doc_template_get",
            json!({"workspaceId": ws, "templateId": missing})
        )
        .await,
        "not_found"
    );
}

// ---------------------------------------------------------------------------------------------
// doc_activity_list, doc_recent_list, doc_home, doc_views_forget
// ---------------------------------------------------------------------------------------------

/// The pages of a list, followed to its end, on one interface.
async fn pages_over_http(env: &Env, cookie: &str, base: &str, query: &str) -> Vec<Value> {
    let mut out = vec![];
    let mut cursor: Option<String> = None;
    loop {
        let suffix = cursor
            .as_ref()
            .map(|c| format!("&cursor={c}"))
            .unwrap_or_default();
        let page = web_ok(env, cookie, "GET", &format!("{base}?{query}{suffix}"), None).await;
        cursor = page["nextCursor"].as_str().map(str::to_string);
        out.push(page);
        if cursor.is_none() {
            return out;
        }
    }
}

async fn pages_over_mcp(env: &Env, token: &str, tool: &str, args: Value) -> Vec<Value> {
    let mut out = vec![];
    let mut cursor: Option<String> = None;
    loop {
        let mut call = args.clone();
        if let Some(c) = &cursor {
            call["cursor"] = json!(c);
        }
        let page = mcp_ok(env, token, tool, call).await;
        cursor = page["nextCursor"].as_str().map(str::to_string);
        out.push(page);
        if cursor.is_none() {
            return out;
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_doc_feeds_and_the_personal_history_are_the_same_over_mcp_and_http(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member_id = user_id(&env, "member@penfii.test").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let viewer_cookie = add_member(&env, "viewer@penfii.test", "MEMBER").await;
    let read_only = token_for(&env, &viewer_cookie, "workspace:read doc:read").await;
    let ws = env.workspace_id;
    let p = project(&env, "Feed", &[]).await;

    let mut pages = vec![];
    for n in 0..5 {
        let id = doc(&env, json!({"title": format!("Feed {n}"), "visibility": "WORKSPACE", "projectId": p, "contentMd": "first"})).await;
        mcp_ok(&env, &owner, "doc_save", json!({"docId": id, "expectedRevision": 1, "content": {"format": "markdown", "value": format!("second {n}")}})).await;
        web_ok(
            &env,
            &env.owner_cookie,
            "POST",
            &format!("/v1/docs/{id}/comments"),
            Some(json!({"bodyMd": "a comment"})),
        )
        .await;
        pages.push(id);
    }
    doc(
        &env,
        json!({"title": "Secret", "visibility": "RESTRICTED", "contentMd": "x"}),
    )
    .await;

    // The activity feed: the same pages, in the same order, with the same cursors, for the owner and for a member.
    for (cookie, token, with_project) in [
        (&env.owner_cookie, &owner, true),
        (&member_cookie, &member, false),
    ] {
        let mut cases = vec![
            (
                "limit=2".to_string(),
                json!({"workspaceId": ws, "limit": 2}),
            ),
            (
                "limit=3&kind=EDITED".to_string(),
                json!({"workspaceId": ws, "limit": 3, "kind": "EDITED"}),
            ),
        ];
        if with_project {
            cases.push((
                format!("limit=50&projectId={p}"),
                json!({"workspaceId": ws, "limit": 50, "projectId": p}),
            ));
        }
        for (query, args) in cases {
            let http = pages_over_http(
                &env,
                cookie,
                &format!("/v1/workspaces/{ws}/docs/activity"),
                &query,
            )
            .await;
            let mcp = pages_over_mcp(&env, token, "doc_activity_list", args).await;
            assert_eq!(mcp, http, "activity {query}");
        }
    }
    // A Project the person does not take part in is not found, on both.
    assert_eq!(
        web(
            &env,
            &member_cookie,
            "GET",
            &format!("/v1/workspaces/{ws}/docs/activity?projectId={p}"),
            None
        )
        .await
        .0,
        404
    );
    assert_eq!(
        mcp_err(
            &env,
            &member,
            "doc_activity_list",
            json!({"workspaceId": ws, "projectId": p})
        )
        .await,
        "not_found"
    );
    let owner_feed = pages_over_mcp(
        &env,
        &owner,
        "doc_activity_list",
        json!({"workspaceId": ws, "limit": 50}),
    )
    .await;
    assert!(
        owner_feed
            .iter()
            .any(|page| page.to_string().contains("Secret")),
        "the owner reads the restricted page"
    );
    let member_feed = pages_over_mcp(
        &env,
        &member,
        "doc_activity_list",
        json!({"workspaceId": ws, "limit": 50}),
    )
    .await;
    assert!(
        !member_feed
            .iter()
            .any(|page| page.to_string().contains("Secret")),
        "a page the member cannot read is absent"
    );
    assert!(
        !owner_feed.is_empty()
            && owner_feed[0]["items"]
                .as_array()
                .map(|a| !a.is_empty())
                .unwrap_or(false)
    );

    // A bad kind is refused by both; reading is a read scope only.
    assert_eq!(
        web(
            &env,
            &env.owner_cookie,
            "GET",
            &format!("/v1/workspaces/{ws}/docs/activity?kind=NOPE"),
            None
        )
        .await
        .0,
        400
    );
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "doc_activity_list",
            json!({"workspaceId": ws, "kind": "NOPE"})
        )
        .await,
        "invalid_arguments"
    );
    mcp_ok(
        &env,
        &read_only,
        "doc_activity_list",
        json!({"workspaceId": ws}),
    )
    .await;

    // Home: counts and key pages.
    for args in [
        json!({"workspaceId": ws}),
        json!({"workspaceId": ws, "projectId": p}),
    ] {
        let query = args
            .get("projectId")
            .map(|p| format!("?projectId={}", p.as_str().unwrap()))
            .unwrap_or_default();
        let http = web_ok(
            &env,
            &env.owner_cookie,
            "GET",
            &format!("/v1/workspaces/{ws}/docs/home{query}"),
            None,
        )
        .await;
        assert_eq!(mcp_ok(&env, &owner, "doc_home", args).await, http);
    }

    // The personal history: opening a page is the web app's; reading it with MCP does not record one.
    for id in &pages[..3] {
        web_ok(
            &env,
            &env.owner_cookie,
            "POST",
            &format!("/v1/docs/{id}/view"),
            None,
        )
        .await;
    }
    web_ok(
        &env,
        &member_cookie,
        "POST",
        &format!("/v1/docs/{}/view", pages[4]),
        None,
    )
    .await;
    mcp_ok(&env, &owner, "doc_get", json!({"docId": pages[4]})).await;
    let viewed = |list: &[Value]| -> Vec<String> {
        list.iter()
            .flat_map(|page| page["items"].as_array().cloned().unwrap_or_default())
            .filter(|row| row["kinds"].to_string().contains("VIEWED"))
            .map(|row| row["docId"].as_str().unwrap_or_default().to_string())
            .collect()
    };
    for (cookie, token, query, args) in [
        (
            &env.owner_cookie,
            &owner,
            "limit=2",
            json!({"workspaceId": ws, "limit": 2}),
        ),
        (
            &env.owner_cookie,
            &owner,
            "kind=VIEWED&limit=50",
            json!({"workspaceId": ws, "kind": "VIEWED", "limit": 50}),
        ),
        (
            &member_cookie,
            &member,
            "limit=50",
            json!({"workspaceId": ws, "limit": 50}),
        ),
    ] {
        let http = pages_over_http(
            &env,
            cookie,
            &format!("/v1/workspaces/{ws}/docs/recent"),
            query,
        )
        .await;
        let mcp = pages_over_mcp(&env, token, "doc_recent_list", args).await;
        assert_eq!(mcp, http, "recent {query}");
    }
    let before = pages_over_mcp(
        &env,
        &owner,
        "doc_recent_list",
        json!({"workspaceId": ws, "kind": "VIEWED", "limit": 50}),
    )
    .await;
    assert_eq!(
        viewed(&before).len(),
        3,
        "{before:?}: the three pages the web app recorded, not the MCP read"
    );

    // Forgetting one page: the same on both interfaces (a web call on one page, an MCP call on another), only the person's own history changes.
    let rows = events(&env).await;
    let (status, _) = web(
        &env,
        &env.owner_cookie,
        "DELETE",
        &format!("/v1/docs/{}/view", pages[0]),
        None,
    )
    .await;
    assert_eq!(status, 204);
    let after_web = events(&env).await;
    let one = mcp_ok(
        &env,
        &owner,
        "doc_views_forget",
        json!({"workspaceId": ws, "docId": pages[1]}),
    )
    .await;
    assert_eq!(one["ok"], true);
    let after_mcp = events(&env).await;
    assert_eq!(delta(&rows, &after_web), delta(&after_web, &after_mcp));
    let left = pages_over_mcp(
        &env,
        &owner,
        "doc_recent_list",
        json!({"workspaceId": ws, "kind": "VIEWED", "limit": 50}),
    )
    .await;
    assert_eq!(viewed(&left).len(), 1);
    // Repeating it is fine, and the member's own history is not touched by anyone else's call.
    mcp_ok(
        &env,
        &owner,
        "doc_views_forget",
        json!({"workspaceId": ws, "docId": pages[1]}),
    )
    .await;
    let theirs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.recent_visits WHERE kind = 'DOC' AND user_id = $1",
    )
    .bind(member_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(theirs, 1);

    // Forgetting everything: HTTP clears with 204, MCP says how many it removed; the result is the same.
    web_ok(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/docs/{}/view", pages[2]),
        None,
    )
    .await;
    let cleared = mcp_ok(&env, &owner, "doc_views_forget", json!({"workspaceId": ws})).await;
    assert_eq!(cleared["ok"], true);
    assert!(cleared["removed"].as_i64().unwrap() >= 1);
    let none = pages_over_mcp(
        &env,
        &owner,
        "doc_recent_list",
        json!({"workspaceId": ws, "kind": "VIEWED", "limit": 50}),
    )
    .await;
    assert_eq!(viewed(&none).len(), 0);
    assert_eq!(
        web(
            &env,
            &env.owner_cookie,
            "DELETE",
            &format!("/v1/workspaces/{ws}/doc-views"),
            None
        )
        .await
        .0,
        204
    );
    let theirs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.recent_visits WHERE kind = 'DOC' AND user_id = $1",
    )
    .bind(member_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(theirs, 1, "the member's history is theirs");

    // Changing the history is a write; a read-only grant is refused.
    assert_eq!(
        mcp_err(
            &env,
            &read_only,
            "doc_views_forget",
            json!({"workspaceId": ws})
        )
        .await,
        "insufficient_scope"
    );
}

// ---------------------------------------------------------------------------------------------
// message_locate
// ---------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_is_located_over_mcp_as_over_http(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let text = |t: &str| json!({"format": "plain", "value": t});

    let open = mcp_ok(
        &env,
        &owner,
        "channel_create",
        json!({"workspaceId": ws, "name": "locate", "visibility": "PUBLIC"}),
    )
    .await;
    let open = open["id"].as_str().unwrap().to_string();
    let private = mcp_ok(
        &env,
        &owner,
        "channel_create",
        json!({"workspaceId": ws, "name": "locate-private", "visibility": "PRIVATE"}),
    )
    .await;
    let private = private["id"].as_str().unwrap().to_string();
    let root = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": open, "body": text("root")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let reply = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": open, "body": text("reply"), "threadRootId": root}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let last = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": open, "body": text("last")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let secret = mcp_ok(
        &env,
        &owner,
        "message_send",
        json!({"conversationId": private, "body": text("hidden")}),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();

    for (id, is_reply) in [(&root, false), (&reply, true), (&last, false)] {
        let http = web_ok(
            &env,
            &env.owner_cookie,
            "GET",
            &format!("/v1/conversations/{open}/messages/{id}/location"),
            None,
        )
        .await;
        let mcp = mcp_ok(
            &env,
            &owner,
            "message_locate",
            json!({"conversationId": open, "messageId": id}),
        )
        .await;
        assert_eq!(mcp, http);
        assert_eq!(
            is_reply,
            mcp.to_string().contains(&root) && id != &root,
            "a reply names its thread root"
        );
    }

    // A conversation or a message the person cannot read, a message of another conversation and a missing one: the same answer, everywhere.
    let missing = Uuid::new_v4().to_string();
    for (who_cookie, who, conversation, message) in [
        (&member_cookie, &member, &private, &secret),
        (&member_cookie, &member, &open, &secret),
        (&env.owner_cookie, &owner, &open, &secret),
        (&env.owner_cookie, &owner, &open, &missing),
    ] {
        let (status, _) = web(
            &env,
            who_cookie,
            "GET",
            &format!("/v1/conversations/{conversation}/messages/{message}/location"),
            None,
        )
        .await;
        assert_eq!(status, 404, "{conversation} {message}");
        assert_eq!(
            mcp_err(
                &env,
                who,
                "message_locate",
                json!({"conversationId": conversation, "messageId": message})
            )
            .await,
            "not_found"
        );
    }
}

/// `doc_views_forget{workspaceId, docId}` is let in by the policy of `workspaceId`; a page of another Workspace the
/// person belongs to must not be reached through the policy of this one.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn views_forget_refuses_a_page_of_another_workspace(pool: PgPool) {
    let env = setup(pool).await;
    crate::mcp_support::set_policy(&env, true, true, true).await;
    let cookie = add_member(&env, "views-two@penfii.test", "MEMBER").await;
    let me = user_id(&env, "views-two@penfii.test").await;
    let home: Uuid = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.workspace_members WHERE user_id = $1 AND workspace_id <> $2",
    )
    .bind(me)
    .bind(env.workspace_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let policy = |write: bool| {
        let pool = env.pool.clone();
        async move {
            sqlx::query(
                "INSERT INTO penfii.workspace_mcp_policy
                    (workspace_id, mcp_enabled, allow_write, allow_destructive, allow_administrative, updated_by, updated_at)
                 VALUES ($1, true, $2, false, false, $3, now())
                 ON CONFLICT (workspace_id) DO UPDATE SET allow_write = $2, updated_at = now()",
            )
            .bind(home)
            .bind(write)
            .bind(me)
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    policy(true).await;
    let token = token_for(&env, &cookie, SCOPES).await;
    let page = |workspace: Uuid, title: &'static str, key: &'static str| {
        let (env, token) = (&env, token.clone());
        async move {
            mcp_ok(
                env,
                &token,
                "doc_create",
                json!({"workspaceId": workspace, "title": title,
                       "content": {"format": "markdown", "value": "x"}, "idempotencyKey": key}),
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let there = page(home, "home page", "views-two-home").await;
    let here = page(env.workspace_id, "shared page", "views-two-here").await;
    for id in [&there, &here] {
        let seen = rest(
            &env,
            "POST",
            &format!("/v1/docs/{id}/view"),
            &cookie,
            None,
            None,
        )
        .await;
        assert_eq!(seen.status.as_u16(), 204);
    }
    let views = |id: &str| {
        let (pool, id) = (env.pool.clone(), id.parse::<Uuid>().unwrap());
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.recent_visits WHERE kind = 'DOC' AND target_id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    // The home Workspace now forbids MCP writes; this one allows them.
    policy(false).await;
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_views_forget",
            json!({"workspaceId": home, "docId": there})
        )
        .await,
        "policy_denied"
    );
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_views_forget",
            json!({"workspaceId": env.workspace_id, "docId": there})
        )
        .await,
        "not_found",
        "the page of the other Workspace is not reached through this Workspace's policy"
    );
    assert_eq!(views(&there).await, 1, "nothing was forgotten");
    // A page of the named Workspace still works, and so does an id that is no page.
    mcp_ok(
        &env,
        &token,
        "doc_views_forget",
        json!({"workspaceId": env.workspace_id, "docId": here}),
    )
    .await;
    assert_eq!(views(&here).await, 0);
    mcp_ok(
        &env,
        &token,
        "doc_views_forget",
        json!({"workspaceId": env.workspace_id, "docId": Uuid::new_v4()}),
    )
    .await;
}
