//! API/MCP completeness for the person's own data (owner rule, 2026-12-15): the profile photo, the paged personal lists, the
//! revision cursor of a Ticket and the time zone of a search. Each test makes the same call on both interfaces and compares
//! rows, answers and refusals.

use axum::body::Body;
use axum::http::Request;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, modern_call, rest, setup_with, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    conversation:read conversation:write doc:read doc:write file:read file:write personal:read personal:write search:read";

const JPEG: &[u8] = &[
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01,
];
const PNG: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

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

async fn web_ok(env: &Env, cookie: &str, method: &str, path: &str, body: Option<Value>) -> Value {
    let (status, value) = web(env, cookie, method, path, body).await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {value}"
    );
    value
}

/// The photo as the web uploads it: the image bytes themselves.
async fn web_put_avatar(env: &Env, cookie: &str, bytes: Vec<u8>, mime: &str) -> (u16, Value) {
    let request = Request::builder()
        .method("PUT")
        .uri("/v1/me/avatar")
        .header("x-penfii-client", "1")
        .header("cookie", cookie)
        .header("content-type", mime)
        .body(Body::from(bytes))
        .unwrap();
    let reply = crate::common::send(&env.app, request).await;
    (reply.status.as_u16(), reply.body)
}

async fn photo_row(env: &Env, user: Uuid) -> (Option<String>, i64) {
    sqlx::query_as("SELECT avatar_mime, avatar_revision FROM penfii.users WHERE id = $1")
        .bind(user)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

async fn user_of(env: &Env, email: &str) -> Uuid {
    crate::mcp_support::user_id(env, email).await
}

async fn upload(env: &Env, token: &str, name: &str, bytes: &[u8]) -> String {
    let file = mcp_ok(
        env,
        token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": name, "contentBase64": b64(bytes)}),
    )
    .await;
    file["id"].as_str().unwrap().to_string()
}

/// A file larger than an inline MCP upload takes, uploaded as the web app does (the same upload an MCP client reaches through a transfer address).
async fn web_upload(env: &Env, cookie: &str, name: &str, bytes: Vec<u8>) -> String {
    let pending = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/files", env.workspace_id),
        cookie,
        None,
        Some(json!({"filename": name, "byteSize": bytes.len()})),
    )
    .await;
    let id = pending.body["id"].as_str().unwrap().to_string();
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/v1/files/{id}/content"))
        .header("cookie", cookie)
        .header("x-penfii-client", "1")
        .header("content-length", bytes.len())
        .body(Body::from(bytes))
        .unwrap();
    let done = crate::common::send(&env.app, request).await;
    assert_eq!(done.body["state"], "AVAILABLE", "{}", done.body);
    id
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_profile_photo_is_set_and_removed_over_mcp_as_over_http(pool: PgPool) {
    let store = ObjectStore::in_memory();
    let kept = store.clone();
    let env = setup_with(pool, move |config| config.objects = Some(store)).await;
    let via_web = add_member(&env, "web@penfii.test", "MEMBER").await;
    let via_mcp_cookie = add_member(&env, "mcp@penfii.test", "MEMBER").await;
    let other_cookie = add_member(&env, "other@penfii.test", "MEMBER").await;
    let (web_user, mcp_user) = (
        user_of(&env, "web@penfii.test").await,
        user_of(&env, "mcp@penfii.test").await,
    );
    let token = token_for(&env, &via_mcp_cookie, SCOPES).await;
    let other = token_for(&env, &other_cookie, SCOPES).await;

    // The same image set over HTTP and over MCP leaves the same row and the same bytes behind.
    let (status, body) = web_put_avatar(&env, &via_web, JPEG.to_vec(), "image/jpeg").await;
    assert_eq!(status, 204, "{body}");
    let file = upload(&env, &token, "me.jpg", JPEG).await;
    let set = mcp_ok(&env, &token, "me_avatar_set", json!({"fileId": file})).await;
    assert_eq!(set, json!({"ok": true, "hasAvatar": true}));
    assert_eq!(
        photo_row(&env, web_user).await,
        photo_row(&env, mcp_user).await
    );
    assert_eq!(
        photo_row(&env, mcp_user).await.0.as_deref(),
        Some("image/jpeg")
    );
    let key = |user: Uuid| penfii_core::identity::avatar_object_key(user, 1);
    assert_eq!(
        kept.get(&key(mcp_user)).await.unwrap(),
        kept.get(&key(web_user)).await.unwrap()
    );
    // Both photos are served by the same route to a person who shares the Workspace.
    for (user, cookie) in [(web_user, &other_cookie), (mcp_user, &other_cookie)] {
        let reply = rest(
            &env,
            "GET",
            &format!("/v1/users/{user}/avatar"),
            cookie,
            None,
            None,
        )
        .await;
        assert_eq!(reply.status.as_u16(), 200);
    }
    assert!(
        mcp_ok(&env, &token, "me_get", json!({})).await["hasAvatar"]
            .as_bool()
            .unwrap_or(true),
        "me_get says the photo exists"
    );

    // A replacement uses the next revision and removes the old object, as over HTTP.
    let png = upload(&env, &token, "me.png", PNG).await;
    mcp_ok(&env, &token, "me_avatar_set", json!({"fileId": png})).await;
    let (_, revision) = photo_row(&env, mcp_user).await;
    assert_eq!(revision, 2);
    assert!(
        kept.get(&key(mcp_user)).await.is_err(),
        "the first generation is gone"
    );
    assert_eq!(
        photo_row(&env, mcp_user).await.0.as_deref(),
        Some("image/png")
    );

    // Refusals are the web's: not an image, too large, a file that is not the person's own, an unknown file, no file scope.
    let text = upload(&env, &token, "note.txt", b"just text, not an image").await;
    let (status, web_text) = web_put_avatar(
        &env,
        &via_web,
        b"just text, not an image".to_vec(),
        "text/plain",
    )
    .await;
    assert_eq!(status, 422, "{web_text}");
    assert_eq!(
        mcp_err(&env, &token, "me_avatar_set", json!({"fileId": text})).await,
        web_text["code"].as_str().unwrap()
    );
    let mut big = JPEG.to_vec();
    big.resize(512 * 1024 + 1, 0);
    let (_, web_big) = web_put_avatar(&env, &via_web, big.clone(), "image/jpeg").await;
    let large = web_upload(&env, &via_mcp_cookie, "large.jpg", big.clone()).await;
    assert_eq!(
        mcp_err(&env, &token, "me_avatar_set", json!({"fileId": large})).await,
        web_big["code"].as_str().unwrap()
    );
    let foreign = upload(&env, &other, "theirs.jpg", JPEG).await;
    assert_eq!(
        mcp_err(&env, &token, "me_avatar_set", json!({"fileId": foreign})).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "me_avatar_set",
            json!({"fileId": Uuid::new_v4()})
        )
        .await,
        "not_found"
    );
    assert_eq!(
        mcp_err(&env, &token, "me_avatar_set", json!({"fileId": "nope"})).await,
        "invalid_arguments"
    );
    assert_eq!(
        mcp_err(&env, &token, "me_avatar_set", json!({})).await,
        "invalid_arguments"
    );
    // Nothing of the refusals reached the row.
    assert_eq!(photo_row(&env, mcp_user).await.1, 2);

    // Removing gives the same row as over HTTP, and removing again is safe on both.
    let (status, _) = web(&env, &via_web, "DELETE", "/v1/me/avatar", None).await;
    assert_eq!(status, 204);
    let removed = mcp_ok(&env, &token, "me_avatar_remove", json!({})).await;
    assert_eq!(removed, json!({"ok": true, "hasAvatar": false}));
    assert_eq!(photo_row(&env, mcp_user).await.0, None);
    assert_eq!(photo_row(&env, web_user).await.0, None);
    assert!(kept.get(&key_of(mcp_user, 2)).await.is_err());
    mcp_ok(&env, &token, "me_avatar_remove", json!({})).await;
    let (status, _) = web(&env, &via_web, "DELETE", "/v1/me/avatar", None).await;
    assert_eq!(status, 204);

    // A token without the file scope cannot name a file, and one without personal:write cannot change the photo.
    let narrow_cookie = add_member(&env, "narrow@penfii.test", "MEMBER").await;
    let no_file = token_for(&env, &narrow_cookie, "workspace:read personal:write").await;
    assert_eq!(
        mcp_err(
            &env,
            &no_file,
            "me_avatar_set",
            json!({"fileId": Uuid::new_v4()})
        )
        .await,
        "insufficient_scope"
    );
    let read_cookie = add_member(&env, "reader@penfii.test", "MEMBER").await;
    let read_only = token_for(&env, &read_cookie, "workspace:read personal:read file:read").await;
    assert_eq!(
        mcp_err(&env, &read_only, "me_avatar_remove", json!({})).await,
        "insufficient_scope"
    );
}

fn key_of(user: Uuid, revision: i64) -> String {
    penfii_core::identity::avatar_object_key(user, revision)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_personal_lists_are_paged_over_mcp_and_nothing_is_cut_silently(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    let ws = env.workspace_id;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = web_ok(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": "Favorites", "teamIds": []})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    for n in 0..205 {
        let made = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            &env.owner_cookie,
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"title": format!("favorite {n:03}"), "hierarchyKind": "TASK"})),
        )
        .await;
        assert!(made.status.is_success(), "{:?}", made.body);
        web_ok(
            &env,
            &env.owner_cookie,
            "PUT",
            &format!("/v1/workspaces/{ws}/favorites"),
            Some(json!({"kind": "TICKET", "targetId": made.body["id"]})),
        )
        .await;
    }
    let http = web_ok(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/favorites"),
        None,
    )
    .await;
    let all: Vec<Value> = http
        .as_array()
        .cloned()
        .or_else(|| http["items"].as_array().cloned())
        .unwrap();
    assert_eq!(all.len(), 205);

    // The first page is the first 200 and says that more follow; the second page has the rest and no cursor.
    let first = mcp_ok(&env, &token, "favorite_list", json!({"workspaceId": ws})).await;
    assert_eq!(first["items"].as_array().unwrap().len(), 200);
    assert_eq!(first["truncated"], json!(true));
    let cursor = first["nextCursor"]
        .as_str()
        .expect("a cursor for the rest")
        .to_string();
    let second = mcp_ok(
        &env,
        &token,
        "favorite_list",
        json!({"workspaceId": ws, "cursor": cursor}),
    )
    .await;
    assert_eq!(second["items"].as_array().unwrap().len(), 5);
    assert_eq!(second["truncated"], json!(false));
    // favorite_order answers the same paged list and takes the same limit and cursor: no cursor it cannot be followed with.
    let order: Vec<Value> = all
        .iter()
        .map(|item| json!({"kind": item["kind"], "targetId": item["targetId"]}))
        .collect();
    let ordered = mcp_ok(
        &env,
        &token,
        "favorite_order",
        json!({"workspaceId": ws, "items": order, "limit": 150}),
    )
    .await;
    assert_eq!(ordered["items"].as_array().unwrap().len(), 150);
    assert_eq!(ordered["truncated"], json!(true));
    let rest_of = mcp_ok(
        &env,
        &token,
        "favorite_order",
        json!({"workspaceId": ws, "items": order, "limit": 150, "cursor": ordered["nextCursor"]}),
    )
    .await;
    assert_eq!(rest_of["items"].as_array().unwrap().len(), 55);
    assert_eq!(rest_of["truncated"], json!(false));
    assert_eq!(second["nextCursor"], Value::Null);
    let mut joined = first["items"].as_array().unwrap().clone();
    joined.extend(second["items"].as_array().unwrap().iter().cloned());
    assert_eq!(
        joined, all,
        "the pages put together are the list the web shows"
    );

    // A smaller limit pages the same way; a whole list that fits says it is not truncated.
    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut args = json!({"workspaceId": ws, "limit": 50});
        if let Some(c) = &cursor {
            args["cursor"] = json!(c);
        }
        let page = mcp_ok(&env, &token, "favorite_list", args).await;
        seen.extend(page["items"].as_array().unwrap().iter().cloned());
        match page["nextCursor"].as_str() {
            Some(next) => {
                assert_eq!(page["truncated"], json!(true));
                cursor = Some(next.to_string());
            }
            None => {
                assert_eq!(page["truncated"], json!(false));
                break;
            }
        }
    }
    assert_eq!(seen, all);
    let empty = mcp_ok(&env, &token, "draft_list", json!({"workspaceId": ws})).await;
    assert_eq!(
        empty,
        json!({"items": [], "truncated": false, "nextCursor": null})
    );

    // A cursor or limit that is not valid is refused; the schema is on every paged list.
    for bad in [
        json!({"cursor": "abc"}),
        json!({"cursor": "-1"}),
        json!({"limit": 0}),
        json!({"limit": 201}),
        json!({"limit": "ten"}),
    ] {
        let mut args = json!({"workspaceId": ws});
        args.as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        assert_eq!(
            mcp_err(&env, &token, "favorite_list", args).await,
            "invalid_arguments"
        );
    }
    for tool in [
        "later_list",
        "favorite_list",
        "favorite_folder_list",
        "draft_list",
        "subscription_list",
    ] {
        let page = mcp_ok(
            &env,
            &token,
            tool,
            json!({"workspaceId": ws, "limit": 1, "cursor": "0"}),
        )
        .await;
        assert!(
            page["items"].is_array() && page["truncated"].is_boolean(),
            "{tool}: {page}"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_revision_cursor_the_page_returns_can_be_passed_back(pool: PgPool) {
    let env = setup_with(pool, |_| {}).await;
    let ws = env.workspace_id;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = web_ok(
        &env,
        &env.owner_cookie,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        Some(json!({"name": "Revisions", "teamIds": []})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let key = Uuid::new_v4().to_string();
    let made = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        &env.owner_cookie,
        Some(&key),
        Some(json!({"title": "Version 1", "hierarchyKind": "TASK"})),
    )
    .await;
    assert!(made.status.is_success(), "{:?}", made.body);
    let ticket = made.body["id"].as_str().unwrap().to_string();
    let mut revision = made.body["revisionNo"].as_i64().unwrap();
    for n in 2..=5 {
        let updated = rest(
            &env,
            "PATCH",
            &format!("/v1/tickets/{ticket}"),
            &env.owner_cookie,
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"expectedRevision": revision, "title": format!("Version {n}")})),
        )
        .await;
        assert!(updated.status.is_success(), "{:?}", updated.body);
        revision = updated.body["revisionNo"].as_i64().unwrap();
    }

    // Walk the history with the cursor exactly as returned (an integer) and compare with the web's pages.
    let mut walked = Vec::new();
    let mut before: Option<Value> = None;
    loop {
        let mut args = json!({"ticketId": ticket, "limit": 2});
        let mut path = format!("/v1/tickets/{ticket}/revisions?limit=2");
        if let Some(cursor) = &before {
            args["before"] = cursor.clone();
            path.push_str(&format!("&before={cursor}"));
        }
        let mcp = mcp_ok(&env, &token, "ticket_revisions_list", args).await;
        let http = web_ok(&env, &env.owner_cookie, "GET", &path, None).await;
        assert_eq!(mcp, http, "the page over MCP is the page over HTTP");
        walked.extend(
            mcp["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["revisionNo"].as_i64().unwrap()),
        );
        match mcp.get("nextBefore").filter(|v| !v.is_null()) {
            Some(next) => {
                assert!(next.is_i64(), "nextBefore is an integer: {next}");
                before = Some(next.clone());
            }
            None => break,
        }
    }
    assert_eq!(walked, vec![5, 4, 3, 2, 1]);

    // A string of digits still works; anything else is refused with the web's word for it.
    let by_text = mcp_ok(
        &env,
        &token,
        "ticket_revisions_list",
        json!({"ticketId": ticket, "limit": 2, "before": "3"}),
    )
    .await;
    assert_eq!(by_text["items"][0]["revisionNo"], json!(2));
    for bad in [json!("x"), json!(1.5), json!(true), json!([3])] {
        assert_eq!(
            mcp_err(
                &env,
                &token,
                "ticket_revisions_list",
                json!({"ticketId": ticket, "before": bad})
            )
            .await,
            "invalid_arguments"
        );
    }
    let (status, _) = web(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/tickets/{ticket}/revisions?before=x"),
        None,
    )
    .await;
    assert_eq!(status, 400);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_search_time_zone_is_checked_as_over_http(pool: PgPool) {
    // No index: a request is refused for its time zone before the index is asked, on both interfaces.
    let env = setup_with(pool, |_| {}).await;
    let ws = env.workspace_id;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let q = "after:2026-03-11";
    let (status, web_unknown) = web(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q={q}&kind=ticket&tz=Mars/Base"),
        None,
    )
    .await;
    assert_eq!(status, 400, "{web_unknown}");
    let reply = modern_call(
        &env.app,
        &token,
        "search",
        json!({"workspaceId": ws, "query": q, "kind": "ticket", "timeZone": "Mars/Base"}),
    )
    .await;
    assert_eq!(
        crate::mcp_oauth::error_code(&reply),
        "invalid_arguments",
        "{:?}",
        reply.body
    );
    let message = reply.body["result"]["structuredContent"]["error"]["message"]
        .as_str()
        .unwrap_or("");
    assert!(
        message.contains("timeZone"),
        "the argument is named as the tool calls it: {message}"
    );

    // A real zone passes that check and reaches the index (not built here), as without any zone.
    for args in [
        json!({"workspaceId": ws, "query": q, "kind": "ticket", "timeZone": "Asia/Seoul"}),
        json!({"workspaceId": ws, "query": q, "kind": "ticket"}),
    ] {
        assert_eq!(
            mcp_err(&env, &token, "search", args).await,
            "search_unavailable"
        );
    }
    let (status, _) = web(
        &env,
        &env.owner_cookie,
        "GET",
        &format!("/v1/workspaces/{ws}/search?q={q}&kind=ticket&tz=Asia/Seoul"),
        None,
    )
    .await;
    assert_eq!(status, 503);
    // The argument is a short text.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "search",
            json!({"workspaceId": ws, "query": q, "timeZone": 9})
        )
        .await,
        "invalid_arguments"
    );
}
