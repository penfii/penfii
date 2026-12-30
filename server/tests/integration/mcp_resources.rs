//! MCP Resources and `subscriptions/listen` (PFI-132) against the router.
//!
//! The streams are driven without timers: a test sends the keep-alive and re-check ticks itself
//! (`ManualTicks`) and asks for the next frame. A keep-alive after a write is also how a test shows that
//! nothing else was written: the stream handles what the broadcast carried before it handles the tick, so the
//! next frame is the keep-alive exactly when nothing was to be told.

use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use penfii_mcp::{ListenTuning, ManualTicks, NoticeSteps, Tick};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

use crate::common::{self, Reply};
use crate::mcp_oauth::{
    Env, add_member, api, mcp, modern_meta, rest, setup_with, token_for, token_for_client,
};
use crate::mcp_support::mcp_ok;

const SCOPES: &str = "workspace:read ticket:read ticket:write project:read";

/// The longest a test waits for a frame that must come. It decides nothing: a frame that does come, comes at once.
const WAIT: Duration = Duration::from_secs(60);

struct Rig {
    env: Env,
    ticks: ManualTicks,
    drain: tokio::sync::watch::Sender<bool>,
}

async fn rig(pool: PgPool) -> Rig {
    rig_with(pool, |_| {}).await
}

async fn rig_with(pool: PgPool, tune: impl FnOnce(&mut ListenTuning)) -> Rig {
    let ticks = ManualTicks::default();
    let (drain, stopping) = tokio::sync::watch::channel(false);
    let mut tuning = ListenTuning {
        ticks: Some(ticks.clone()),
        drain: Some(stopping),
        ..ListenTuning::default()
    };
    tune(&mut tuning);
    let env = setup_with(pool, move |config| config.mcp_listen = tuning).await;
    Rig { env, ticks, drain }
}

// ---- requests ---------------------------------------------------------------------------------

async fn call(env: &Env, token: &str, method: &str, params: Value) -> Reply {
    let mut params = params;
    params["_meta"] = modern_meta();
    let name = params
        .get("uri")
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut headers = vec![
        ("mcp-protocol-version".to_string(), "2026-07-28".to_string()),
        ("mcp-method".to_string(), method.to_string()),
    ];
    if let Some(name) = name {
        headers.push(("mcp-name".to_string(), name));
    }
    let headers: Vec<(&str, &str)> = headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    mcp(
        &env.app,
        Some(token),
        &headers,
        json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
    )
    .await
}

async fn legacy(env: &Env, token: &str, method: &str, params: Value) -> Reply {
    mcp(
        &env.app,
        Some(token),
        &[],
        json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
    )
    .await
}

async fn read(env: &Env, token: &str, uri: &str) -> Reply {
    call(env, token, "resources/read", json!({"uri": uri})).await
}

fn contents(reply: &Reply) -> Value {
    let text = reply.body["result"]["contents"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("no contents: {:?}", reply.body));
    serde_json::from_str(text).unwrap()
}

// ---- the stream ---------------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
enum Frame {
    Message(Value),
    KeepAlive,
}

struct Sse {
    body: Body,
    buffer: Vec<u8>,
    ended: bool,
}

enum Opened {
    Stream(Sse),
    Refused(Reply),
}

async fn listen_to(env: &Env, token: &str, uris: &[&str]) -> Opened {
    let params = json!({"notifications": {"resourceSubscriptions": uris}, "_meta": modern_meta()});
    let request = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "subscriptions/listen")
        .body(Body::from(
            json!({"jsonrpc": "2.0", "id": 7, "method": "subscriptions/listen", "params": params})
                .to_string(),
        ))
        .unwrap();
    let response = env.app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let is_stream = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    if is_stream {
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(headers["x-accel-buffering"], "no");
        return Opened::Stream(Sse {
            body: response.into_body(),
            buffer: Vec::new(),
            ended: false,
        });
    }
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Opened::Refused(Reply {
        status,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        bytes: bytes.to_vec(),
        cookie: None,
        location: None,
        headers,
    })
}

async fn listen(env: &Env, token: &str, uris: &[&str]) -> Sse {
    match listen_to(env, token, uris).await {
        Opened::Stream(sse) => sse,
        Opened::Refused(reply) => panic!("not a stream: {} {:?}", reply.status, reply.body),
    }
}

impl Sse {
    /// The next event, or `None` when the stream has ended.
    async fn next(&mut self) -> Option<Frame> {
        loop {
            if let Some(end) = self.buffer.windows(2).position(|w| w == b"\n\n") {
                let chunk: Vec<u8> = self.buffer.drain(..end + 2).collect();
                let text = String::from_utf8(chunk).unwrap();
                let text = text.trim_end_matches('\n');
                if text.starts_with(':') {
                    return Some(Frame::KeepAlive);
                }
                assert!(
                    !text.contains("\nid:") && !text.contains("retry:"),
                    "{text}"
                );
                let mut event = None;
                let mut data = String::new();
                for line in text.lines() {
                    if let Some(name) = line.strip_prefix("event: ") {
                        event = Some(name.to_string());
                    } else if let Some(part) = line.strip_prefix("data: ") {
                        data.push_str(part);
                    }
                }
                assert_eq!(event.as_deref(), Some("message"), "{text}");
                return Some(Frame::Message(serde_json::from_str(&data).unwrap()));
            }
            if self.ended {
                assert!(self.buffer.is_empty(), "a cut-off event");
                return None;
            }
            match tokio::time::timeout(WAIT, self.body.frame())
                .await
                .expect("a frame that should have come did not")
            {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        self.buffer.extend_from_slice(&data);
                    }
                }
                Some(Err(_)) | None => self.ended = true,
            }
        }
    }

    async fn message(&mut self) -> Value {
        match self.next().await {
            Some(Frame::Message(value)) => value,
            other => panic!("expected a message, got {other:?}"),
        }
    }

    /// The URI of the next `notifications/resources/updated`.
    async fn updated(&mut self) -> String {
        let message = self.message().await;
        assert_eq!(
            message["method"], "notifications/resources/updated",
            "{message}"
        );
        assert_eq!(
            message["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"],
            7
        );
        assert!(
            message["params"].as_object().unwrap().len() == 2,
            "a notice carries the URI and the subscription id, nothing else: {message}"
        );
        message["params"]["uri"].as_str().unwrap().to_string()
    }

    /// The acknowledgment, and the URIs it honours.
    async fn acknowledged(&mut self) -> Vec<String> {
        let message = self.message().await;
        assert_eq!(
            message["method"], "notifications/subscriptions/acknowledged",
            "{message}"
        );
        assert_eq!(
            message["params"]["_meta"]["io.modelcontextprotocol/subscriptionId"],
            7
        );
        message["params"]["notifications"]["resourceSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|uri| uri.as_str().unwrap().to_string())
            .collect()
    }

    /// Nothing was written since the last frame: a keep-alive that is asked for now is the next thing.
    async fn silent(&mut self, ticks: &ManualTicks) {
        ticks.send(Tick::KeepAlive);
        assert_eq!(self.next().await, Some(Frame::KeepAlive));
    }

    async fn ended(&mut self) {
        assert_eq!(self.next().await, None, "the stream should have ended");
    }
}

// ---- fixtures ---------------------------------------------------------------------------------

async fn new_project(env: &Env, name: &str) -> String {
    rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn new_ticket(env: &Env, token: &str, project: &str, title: &str) -> Value {
    mcp_ok(
        env,
        token,
        "ticket_create",
        json!({"projectId": project, "title": title}),
    )
    .await
}

fn ticket_uri(ticket: &Value) -> String {
    format!("penfii://tickets/{}", ticket["id"].as_str().unwrap())
}

fn comments_uri(ticket: &Value) -> String {
    format!("{}/comments", ticket_uri(ticket))
}

fn list_uri(project: &str) -> String {
    format!("penfii://projects/{project}/tickets")
}

/// A write through the web API: a priority change, from the revision the Ticket has now.
async fn web_update(env: &Env, ticket: &Value) {
    let path = format!("/v1/tickets/{}", ticket["id"].as_str().unwrap());
    let now = rest(env, "GET", &path, &env.owner_cookie, None, None).await;
    let priority = if now.body["priority"] == "URGENT" {
        "LOW"
    } else {
        "URGENT"
    };
    let reply = rest(
        env,
        "PATCH",
        &path,
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"expectedRevision": now.body["revisionNo"], "priority": priority})),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
}

/// A comment through the web API.
async fn web_comment(env: &Env, ticket: &Value, text: &str) {
    let reply = rest(
        env,
        "POST",
        &format!("/v1/tickets/{}/comments", ticket["id"].as_str().unwrap()),
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"bodyMd": text})),
    )
    .await;
    assert_eq!(reply.status, StatusCode::CREATED, "{:?}", reply.body);
}

async fn set_mcp_enabled(env: &Env, enabled: bool) {
    let put = api(
        &env.app,
        "PUT",
        &format!("/v1/workspaces/{}/mcp-policy", env.workspace_id),
        Some(&env.owner_cookie),
        Some(json!({"mcpEnabled": enabled, "allowWrite": true,
                    "allowDestructive": false, "allowAdministrative": false})),
    )
    .await;
    assert_eq!(put.status, StatusCode::OK, "{:?}", put.body);
}

fn code(reply: &Reply) -> i64 {
    reply.body["error"]["code"].as_i64().unwrap_or(0)
}

// ---- discovery, list, read ----------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn resources_are_advertised_listed_and_read_like_their_tools(pool: PgPool) {
    let Rig { env, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Docs").await;
    let ticket = new_ticket(&env, &token, &project, "First").await;
    mcp_ok(
        &env,
        &token,
        "ticket_comment",
        json!({"ticketId": ticket["id"], "body": {"format": "markdown", "value": "hello **there**"}}),
    )
    .await;

    // The capability, in both eras: subscriptions only where the revision has them.
    let discover = call(&env, &token, "server/discover", json!({})).await;
    assert_eq!(
        discover.body["result"]["capabilities"]["resources"],
        json!({"subscribe": true, "listChanged": false})
    );
    let initialize = legacy(
        &env,
        &token,
        "initialize",
        json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
    )
    .await;
    assert_eq!(
        initialize.body["result"]["capabilities"]["resources"],
        json!({})
    );
    assert_eq!(
        initialize.body["result"]["capabilities"]["tools"],
        json!({"listChanged": false})
    );

    // Templates and the list.
    let templates = call(&env, &token, "resources/templates/list", json!({})).await;
    let templates = templates.body["result"]["resourceTemplates"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(templates.len(), 3);
    let listed = call(&env, &token, "resources/list", json!({})).await;
    assert_eq!(listed.status, StatusCode::OK, "{:?}", listed.body);
    assert_eq!(listed.body["result"]["resultType"], "complete");
    let uris: Vec<&str> = listed.body["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert_eq!(uris, vec![list_uri(&project)]);
    // Without ticket:read nothing is offered.
    let narrow = token_for_client(
        &env,
        &env.owner_cookie,
        "https://narrow.example/oauth/client.json",
        "Narrow",
        "workspace:read",
    )
    .await;
    let nothing = call(&env, &narrow, "resources/list", json!({})).await;
    assert_eq!(nothing.body["result"]["resources"], json!([]));

    // A Resource is its tool's own result.
    let tool_ticket = mcp_ok(
        &env,
        &token,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    let r = read(&env, &token, &ticket_uri(&ticket)).await;
    assert_eq!(r.status, StatusCode::OK, "{:?}", r.body);
    assert_eq!(r.body["result"]["resultType"], "complete");
    assert_eq!(r.body["result"]["cacheScope"], "private");
    assert_eq!(r.body["result"]["ttlMs"], 0);
    assert_eq!(
        r.body["result"]["contents"][0]["mimeType"],
        "application/json"
    );
    assert_eq!(r.body["result"]["contents"][0]["uri"], ticket_uri(&ticket));
    assert_eq!(contents(&r), tool_ticket);
    let tool_comments = mcp_ok(
        &env,
        &token,
        "ticket_comments_list",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    assert_eq!(
        contents(&read(&env, &token, &comments_uri(&ticket)).await),
        tool_comments
    );
    assert!(
        tool_comments.to_string().contains("hello **there**"),
        "{tool_comments}"
    );
    let tool_list = mcp_ok(
        &env,
        &token,
        "ticket_list",
        json!({"projectId": project, "limit": 50}),
    )
    .await;
    assert_eq!(
        contents(&read(&env, &token, &list_uri(&project)).await),
        tool_list
    );

    // The legacy era reads the same, without the modern fields.
    let old = legacy(
        &env,
        &token,
        "resources/read",
        json!({"uri": ticket_uri(&ticket)}),
    )
    .await;
    assert_eq!(contents(&old), tool_ticket);
    assert!(old.body["result"].get("resultType").is_none());
    let old_list = legacy(&env, &token, "resources/list", json!({})).await;
    assert_eq!(
        old_list.body["result"]["resources"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let old_templates = legacy(&env, &token, "resources/templates/list", json!({})).await;
    assert_eq!(
        old_templates.body["result"]["resourceTemplates"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // The header that mirrors the URI must match it.
    let mismatch = mcp(
        &env.app,
        Some(&token),
        &[
            ("mcp-protocol-version", "2026-07-28"),
            ("mcp-method", "resources/read"),
            ("mcp-name", "penfii://tickets/someone-else"),
        ],
        json!({"jsonrpc": "2.0", "id": 1, "method": "resources/read",
               "params": {"uri": ticket_uri(&ticket), "_meta": modern_meta()}}),
    )
    .await;
    assert_eq!(mismatch.status, StatusCode::BAD_REQUEST);
    assert_eq!(code(&mismatch), -32020);

    // The reads are in the call history, with no URI in it.
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT operation, outcome, resource_type FROM penfii.mcp_call_log
          WHERE operation = 'resources.read' ORDER BY at",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert!(rows.len() >= 4, "{rows:?}");
    assert!(
        rows.iter().all(|(_, outcome, _)| outcome == "ok"),
        "{rows:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_a_person_may_not_read_is_not_found_like_what_does_not_exist(pool: PgPool) {
    let Rig { env, .. } = rig(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Private").await;
    let ticket = new_ticket(&env, &owner, &project, "Secret").await;
    // Someone in another Workspace, someone in this one without a role in the Project, and nobody at all.
    let outsider = token_for(&env, &env.outsider_cookie, SCOPES).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let ghost = Uuid::new_v4();
    let unknown = [
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
    ];
    for uri in &unknown {
        for token in [&outsider, &member] {
            let reply = read(&env, token, uri).await;
            assert_eq!(code(&reply), -32602, "{uri}: {:?}", reply.body);
            assert_eq!(reply.body["error"]["message"], "Resource not found");
            assert_eq!(reply.body["error"]["data"]["uri"], json!(uri));
            assert!(reply.body["result"].is_null());
        }
    }
    // The same answer as for ids that never existed, and for a spelling that is not a Resource at all.
    for uri in [
        format!("penfii://tickets/{ghost}"),
        format!("penfii://tickets/{ghost}/comments"),
        format!("penfii://projects/{ghost}/tickets"),
        "penfii://tickets/not-an-id".to_string(),
        format!("penfii://tickets/{}", ghost.to_string().to_uppercase()),
        "https://example.com/x".to_string(),
    ] {
        let reply = read(&env, &owner, &uri).await;
        assert_eq!(code(&reply), -32602, "{uri}: {:?}", reply.body);
        assert_eq!(reply.body["error"]["message"], "Resource not found");
        assert_eq!(reply.body["error"]["data"]["uri"], json!(uri));
    }
    // The era before 2026-07-28 says -32002.
    let old = legacy(
        &env,
        &outsider,
        "resources/read",
        json!({"uri": ticket_uri(&ticket)}),
    )
    .await;
    assert_eq!(code(&old), -32002);
    // Neither list shows what is not theirs.
    for token in [&outsider, &member] {
        let listed = call(&env, token, "resources/list", json!({})).await;
        assert_eq!(listed.body["result"]["resources"], json!([]));
    }

    // A Workspace that turned MCP off hides its Resources the same way.
    assert_eq!(
        read(&env, &owner, &ticket_uri(&ticket)).await.status,
        StatusCode::OK
    );
    set_mcp_enabled(&env, false).await;
    let off = read(&env, &owner, &ticket_uri(&ticket)).await;
    assert_eq!(code(&off), -32602, "{:?}", off.body);
    let listed = call(&env, &owner, "resources/list", json!({})).await;
    assert_eq!(listed.body["result"]["resources"], json!([]));

    // A connection without the scope is asked for it, as for a tool.
    set_mcp_enabled(&env, true).await;
    let narrow = token_for_client(
        &env,
        &env.owner_cookie,
        "https://narrow.example/oauth/client.json",
        "Narrow",
        "workspace:read",
    )
    .await;
    let reply = read(&env, &narrow, &ticket_uri(&ticket)).await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN);
    let challenge = reply.header("www-authenticate").unwrap();
    assert!(challenge.contains("insufficient_scope") && challenge.contains("ticket:read"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_legacy_era_has_no_subscription(pool: PgPool) {
    let Rig { env, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let uri = format!("penfii://tickets/{}", Uuid::new_v4());
    for method in [
        "resources/subscribe",
        "resources/unsubscribe",
        "subscriptions/listen",
    ] {
        let old = legacy(&env, &token, method, json!({"uri": uri})).await;
        assert_eq!(code(&old), -32601, "{method}: {:?}", old.body);
    }
    // The modern revision replaced the two requests: they are unknown methods there.
    for method in ["resources/subscribe", "resources/unsubscribe"] {
        let modern = call(&env, &token, method, json!({"uri": uri})).await;
        assert_eq!(modern.status, StatusCode::NOT_FOUND);
        assert_eq!(code(&modern), -32601);
    }
    // And there is still no GET stream and no session.
    let got = send_get(&env).await;
    assert_eq!(got.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(got.header("allow"), Some("POST"));
}

async fn send_get(env: &Env) -> Reply {
    common::send(
        &env.app,
        Request::builder()
            .method("GET")
            .uri("/mcp")
            .header("accept", "text/event-stream")
            .body(Body::empty())
            .unwrap(),
    )
    .await
}

// ---- subscriptions ------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_subscription_is_told_of_related_changes_only(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Watched").await;
    let other_project = new_project(&env, "Elsewhere").await;
    let ticket = new_ticket(&env, &token, &project, "Watched ticket").await;
    let sibling = new_ticket(&env, &token, &project, "Sibling").await;
    let elsewhere = new_ticket(&env, &token, &other_project, "Far away").await;

    let mut stream = listen(
        &env,
        &token,
        &[
            &ticket_uri(&ticket),
            &comments_uri(&ticket),
            &list_uri(&project),
        ],
    )
    .await;
    let mut honoured = stream.acknowledged().await;
    honoured.sort();
    let mut wanted = vec![
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
    ];
    wanted.sort();
    assert_eq!(honoured, wanted);

    // A change of the Ticket made on the web: the Ticket and the list, not the comments.
    web_update(&env, &ticket).await;
    let mut told = vec![stream.updated().await, stream.updated().await];
    told.sort();
    let mut expected = vec![ticket_uri(&ticket), list_uri(&project)];
    expected.sort();
    assert_eq!(told, expected);
    stream.silent(&ticks).await;

    // A comment is not a revision of the Ticket: only the comments change.
    let before = mcp_ok(
        &env,
        &token,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    web_comment(&env, &ticket, "first").await;
    assert_eq!(stream.updated().await, comments_uri(&ticket));
    stream.silent(&ticks).await;
    let after = mcp_ok(
        &env,
        &token,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    assert_eq!(before["revisionNo"], after["revisionNo"]);

    // The same kind of change through MCP.
    mcp_ok(
        &env,
        &token,
        "ticket_comment",
        json!({"ticketId": ticket["id"], "body": {"format": "plain", "value": "second"}}),
    )
    .await;
    assert_eq!(stream.updated().await, comments_uri(&ticket));
    stream.silent(&ticks).await;
    let current = mcp_ok(
        &env,
        &token,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "ticket_update",
        json!({"ticketId": ticket["id"], "expectedRevision": current["revisionNo"], "priority": "LOW"}),
    )
    .await;
    let mut told = vec![stream.updated().await, stream.updated().await];
    told.sort();
    assert_eq!(told, expected);

    // Another Ticket of the Project: the list, and nothing of this Ticket.
    web_update(&env, &sibling).await;
    assert_eq!(stream.updated().await, list_uri(&project));
    stream.silent(&ticks).await;
    web_comment(&env, &sibling, "not ours").await;
    stream.silent(&ticks).await;

    // Another Project, and everything that is not a Ticket change: nothing.
    web_update(&env, &elsewhere).await;
    web_comment(&env, &elsewhere, "far").await;
    let _ = env.changes.send(penfii_core::ChangeNotice::Inbox {
        user_id: env.owner_id,
    });
    stream.silent(&ticks).await;

    // A change that is only in the notice's own word (no revision, no URI) never reaches the client: the notice
    // is the URI. What changed is read.
    let read_now = read(&env, &token, &comments_uri(&ticket)).await;
    assert_eq!(contents(&read_now)["comments"].as_array().unwrap().len(), 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_client_of_the_same_person_is_told_whoever_made_the_change(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let first = token_for(&env, &env.owner_cookie, SCOPES).await;
    let second = token_for_client(
        &env,
        &env.owner_cookie,
        "https://second.example/oauth/client.json",
        "Second",
        SCOPES,
    )
    .await;
    let project = new_project(&env, "Shared").await;
    let ticket = new_ticket(&env, &first, &project, "Shared ticket").await;
    let uri = comments_uri(&ticket);
    let mut a = listen(&env, &first, &[&uri]).await;
    let mut b = listen(&env, &second, &[&uri]).await;
    a.acknowledged().await;
    b.acknowledged().await;

    // The change is made by the second client itself: the same person, another client, and the web.
    mcp_ok(
        &env,
        &second,
        "ticket_comment",
        json!({"ticketId": ticket["id"], "body": {"format": "plain", "value": "from the second client"}}),
    )
    .await;
    assert_eq!(a.updated().await, uri);
    assert_eq!(b.updated().await, uri);
    web_comment(&env, &ticket, "from the web").await;
    assert_eq!(a.updated().await, uri);
    assert_eq!(b.updated().await, uri);
    a.silent(&ticks).await;
    b.silent(&ticks).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_changes_of_an_automation_run_are_told_too(pool: PgPool) {
    use penfii_contracts::CreateAutomationRuleRequest;
    use penfii_core::automation::{rules, runner};

    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Rules").await;
    let doing: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1::text::uuid AND category='IN_PROGRESS' AND retired_at IS NULL ORDER BY position LIMIT 1",
    )
    .bind(&project)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let made = rules::create_rule(
        &env.pool,
        env.owner_id,
        CreateAutomationRuleRequest {
            workspace_id: env.workspace_id,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: "Say so".into(),
            description: None,
            owner_user_id: None,
            definition: Some(json!({
                "schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                            "filter": {"field": "status", "operator": "changedTo", "value": doing}},
                "branches": [{"name": "", "actions": [{"kind": "comment", "params": {"text": "noted by the rule"}}]}],
                "scope": {"projectIds": [project], "channelIds": []}
            })),
        },
    )
    .await
    .unwrap();
    let validation = rules::validate_rule(&env.pool, env.owner_id, made.summary.id)
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.problems);
    rules::activate_rule(
        &env.pool,
        env.owner_id,
        made.summary.id,
        &validation.scope_hash,
    )
    .await
    .unwrap();

    let ticket = new_ticket(&env, &token, &project, "Ruled").await;
    let mut stream = listen(&env, &token, &[&comments_uri(&ticket)]).await;
    stream.acknowledged().await;
    mcp_ok(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": ticket["id"], "statusId": doing, "expectedRevision": ticket["revisionNo"]}),
    )
    .await;
    // The status change is not a comment.
    stream.silent(&ticks).await;
    // The rule's run comments, and tells the broadcast the stream listens to.
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(env.workspace_id);
    penfii_core::events::run_until_idle(&env.pool, &registry)
        .await
        .unwrap();
    runner::run_pending(&env.pool, Some(env.workspace_id), Some(&env.changes))
        .await
        .unwrap();
    assert_eq!(stream.updated().await, comments_uri(&ticket));
    let comments = contents(&read(&env, &token, &comments_uri(&ticket)).await);
    assert_eq!(comments["comments"].as_array().unwrap().len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_subscription_never_honours_what_the_person_may_not_read(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Closed").await;
    let ticket = new_ticket(&env, &owner, &project, "Closed ticket").await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let outsider = token_for(&env, &env.outsider_cookie, SCOPES).await;
    let mine = new_project(&env, "Mine").await;
    let ghost = format!("penfii://tickets/{}", Uuid::new_v4());
    let spellings = [ghost.as_str(), "penfii://tickets/x", "file:///etc/passwd"];

    // Not honoured is indistinguishable from not there: the same acknowledgment for all of them.
    let uris = [
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
        list_uri(&mine),
    ];
    let mut wanted: Vec<&str> = uris.iter().map(String::as_str).collect();
    wanted.extend(spellings);
    for token in [&member, &outsider] {
        let mut stream = listen(&env, token, &wanted).await;
        assert_eq!(stream.acknowledged().await, Vec::<String>::new());
        // Changes the person may not hear of are not told, whatever they are.
        web_update(&env, &ticket).await;
        web_comment(&env, &ticket, "hidden").await;
        stream.silent(&ticks).await;
    }
    // The owner has all four of the real ones.
    let mut stream = listen(&env, &owner, &wanted).await;
    assert_eq!(stream.acknowledged().await.len(), 4);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn losing_access_while_subscribed_stops_the_notices(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Team").await;
    let ticket = new_ticket(&env, &owner, &project, "Shared").await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let member_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind("member@penfii.test")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let put = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        &env.owner_cookie,
        Some("grant-1"),
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert_eq!(put.status, StatusCode::NO_CONTENT, "{:?}", put.body);

    let uris = [
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
    ];
    let wanted: Vec<&str> = uris.iter().map(String::as_str).collect();
    let mut stream = listen(&env, &member, &wanted).await;
    assert_eq!(stream.acknowledged().await.len(), 3);
    web_comment(&env, &ticket, "seen").await;
    assert_eq!(stream.updated().await, comments_uri(&ticket));

    // The role is taken away. The person's own access notice makes the stream look again: every URI is
    // announced once (the read says what became of it) and then forgotten.
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        &env.owner_cookie,
        Some("grant-2"),
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{:?}", removed.body);
    let mut told = vec![
        stream.updated().await,
        stream.updated().await,
        stream.updated().await,
    ];
    told.sort();
    let mut expected: Vec<String> = uris.to_vec();
    expected.sort();
    assert_eq!(told, expected);
    let gone = read(&env, &member, &ticket_uri(&ticket)).await;
    assert_eq!(code(&gone), -32602);

    // Nothing after that, whatever happens to the Ticket.
    web_update(&env, &ticket).await;
    web_comment(&env, &ticket, "not for them").await;
    stream.silent(&ticks).await;
    ticks.send(Tick::Recheck);
    stream.silent(&ticks).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_workspace_that_turns_mcp_off_loses_its_subscriptions_at_the_next_check(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Policy").await;
    let ticket = new_ticket(&env, &token, &project, "Policed").await;
    let mut stream = listen(&env, &token, &[&ticket_uri(&ticket), &list_uri(&project)]).await;
    assert_eq!(stream.acknowledged().await.len(), 2);

    set_mcp_enabled(&env, false).await;
    // The policy change is not announced by itself. The next write is: each URI is told once (the read says what
    // became of it) and dropped.
    web_update(&env, &ticket).await;
    let mut told = [stream.updated().await, stream.updated().await];
    told.sort();
    let mut expected = [ticket_uri(&ticket), list_uri(&project)];
    expected.sort();
    assert_eq!(told, expected, "each URI is told once and dropped");
    stream.silent(&ticks).await;
    ticks.send(Tick::Recheck);
    stream.silent(&ticks).await;
    assert_eq!(
        code(&read(&env, &token, &ticket_uri(&ticket)).await),
        -32602
    );

    // The Workspace turns it on again: the stream does not come back by itself, a new one is made.
    set_mcp_enabled(&env, true).await;
    web_update(&env, &ticket).await;
    stream.silent(&ticks).await;
    let mut again = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    assert_eq!(again.acknowledged().await.len(), 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_revoked_grant_an_expired_token_and_a_disabled_account_end_their_streams(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let setup = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Ends").await;
    let ticket = new_ticket(&env, &setup, &project, "Ticket").await;
    let uri = ticket_uri(&ticket);
    let revoked = token_for_client(
        &env,
        &env.owner_cookie,
        "https://one.example/oauth/client.json",
        "One",
        SCOPES,
    )
    .await;
    let expiring = token_for_client(
        &env,
        &env.owner_cookie,
        "https://two.example/oauth/client.json",
        "Two",
        SCOPES,
    )
    .await;
    let keeps = token_for_client(
        &env,
        &env.owner_cookie,
        "https://three.example/oauth/client.json",
        "Three",
        SCOPES,
    )
    .await;
    let mut a = listen(&env, &revoked, &[&uri]).await;
    let mut b = listen(&env, &expiring, &[&uri]).await;
    let mut c = listen(&env, &keeps, &[&uri]).await;
    for stream in [&mut a, &mut b, &mut c] {
        stream.acknowledged().await;
    }

    // One grant is revoked from "connected apps", one token runs out.
    let grants = api(
        &env.app,
        "GET",
        "/v1/me/oauth-grants",
        Some(&env.owner_cookie),
        None,
    )
    .await;
    let one = grants.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["clientName"] == "One")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let revoke = api(
        &env.app,
        "DELETE",
        &format!("/v1/me/oauth-grants/{one}"),
        Some(&env.owner_cookie),
        None,
    )
    .await;
    assert_eq!(revoke.status, StatusCode::NO_CONTENT);
    let two: Uuid = sqlx::query_scalar(
        "SELECT t.id FROM penfii.oauth_tokens t JOIN penfii.oauth_grants g ON g.id = t.grant_id
           JOIN penfii.oauth_clients c ON c.id = g.client_pk
          WHERE c.client_name = 'Two' AND t.kind = 'access'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(two)
    .execute(&env.pool)
    .await
    .unwrap();

    ticks.send(Tick::Recheck);
    a.ended().await;
    b.ended().await;
    // The grant that stands is untouched, and sees the next change.
    c.silent(&ticks).await;
    web_update(&env, &ticket).await;
    assert_eq!(c.updated().await, uri);

    // An account that is disabled ends its streams at the next check too.
    sqlx::query("UPDATE penfii.users SET disabled_at = now() WHERE id = $1")
        .bind(env.owner_id)
        .execute(&env.pool)
        .await
        .unwrap();
    ticks.send(Tick::Recheck);
    c.ended().await;
}

/// A change that is committed after a grant is revoked, a token has run out or an account is disabled, and
/// before any timer has fired: the stream ends and no notice is written for it. The ticks are never sent, so
/// only the check made before a write can be what ends the stream.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn no_notice_is_written_for_a_grant_that_ended_before_the_next_check(pool: PgPool) {
    let Rig { env, .. } = rig(pool).await;
    let setup = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Before the check").await;
    let ticket = new_ticket(&env, &setup, &project, "Ticket").await;
    let uri = ticket_uri(&ticket);
    let comments = comments_uri(&ticket);
    let list = list_uri(&project);
    let revoked = token_for_client(
        &env,
        &env.owner_cookie,
        "https://one.example/oauth/client.json",
        "One",
        SCOPES,
    )
    .await;
    let expiring = token_for_client(
        &env,
        &env.owner_cookie,
        "https://two.example/oauth/client.json",
        "Two",
        SCOPES,
    )
    .await;
    let keeps = token_for_client(
        &env,
        &env.owner_cookie,
        "https://three.example/oauth/client.json",
        "Three",
        SCOPES,
    )
    .await;
    let member_cookie = add_member(&env, "viewer@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let member_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind("viewer@penfii.test")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let put = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        &env.owner_cookie,
        Some("grant-1"),
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert_eq!(put.status, StatusCode::NO_CONTENT, "{:?}", put.body);

    let wanted = [uri.as_str(), comments.as_str(), list.as_str()];
    let mut a = listen(&env, &revoked, &wanted).await;
    let mut b = listen(&env, &expiring, &wanted).await;
    let mut c = listen(&env, &keeps, &wanted).await;
    let mut d = listen(&env, &member, &wanted).await;
    for stream in [&mut a, &mut b, &mut c, &mut d] {
        assert_eq!(stream.acknowledged().await.len(), 3);
    }

    let grants = api(
        &env.app,
        "GET",
        "/v1/me/oauth-grants",
        Some(&env.owner_cookie),
        None,
    )
    .await;
    let one = grants.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["clientName"] == "One")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let revoke = api(
        &env.app,
        "DELETE",
        &format!("/v1/me/oauth-grants/{one}"),
        Some(&env.owner_cookie),
        None,
    )
    .await;
    assert_eq!(revoke.status, StatusCode::NO_CONTENT);
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET expires_at = now() - interval '1 second'
          WHERE id = (SELECT t.id FROM penfii.oauth_tokens t
                        JOIN penfii.oauth_grants g ON g.id = t.grant_id
                        JOIN penfii.oauth_clients c ON c.id = g.client_pk
                       WHERE c.client_name = 'Two' AND t.kind = 'access')",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE penfii.users SET disabled_at = now() WHERE id = $1")
        .bind(member_id)
        .execute(&env.pool)
        .await
        .unwrap();

    // The watched Ticket changes, a comment is added, and no timer has fired: the stream of the grant
    // that stands is told, the three others end without one word.
    web_update(&env, &ticket).await;
    web_comment(&env, &ticket, "after the end").await;
    a.ended().await;
    b.ended().await;
    d.ended().await;
    let mut told = vec![c.updated().await, c.updated().await, c.updated().await];
    told.sort();
    let mut expected = vec![uri, comments, list];
    expected.sort();
    assert_eq!(told, expected);
}

/// Revokes the grant of the client called `client` from the person's "connected apps".
async fn revoke_grant(env: &Env, cookie: &str, client: &str) {
    let grants = api(&env.app, "GET", "/v1/me/oauth-grants", Some(cookie), None).await;
    let id = grants.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["clientName"] == client)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let revoke = api(
        &env.app,
        "DELETE",
        &format!("/v1/me/oauth-grants/{id}"),
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(revoke.status, StatusCode::NO_CONTENT);
}

/// Two Resources are waiting to be told. The stream is held after the first notice, the grant is revoked, and
/// the stream goes on: the second notice is never written and the stream ends. No timer is involved: the
/// stream is held by [`NoticeSteps`] and ticks are never sent.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_grant_revoked_between_two_notices_stops_the_second(pool: PgPool) {
    let steps = NoticeSteps::default();
    let held = steps.clone();
    let Rig { env, .. } = rig_with(pool, move |tuning| tuning.steps = Some(held)).await;
    let setup = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Between").await;
    let ticket = new_ticket(&env, &setup, &project, "Ticket").await;
    let (uri, list) = (ticket_uri(&ticket), list_uri(&project));
    let token = token_for_client(
        &env,
        &env.owner_cookie,
        "https://one.example/oauth/client.json",
        "One",
        SCOPES,
    )
    .await;
    let mut stream = listen(&env, &token, &[&uri, &list]).await;
    assert_eq!(stream.acknowledged().await.len(), 2);

    // One change makes both Resources dirty in the same flush.
    web_update(&env, &ticket).await;
    steps.written().await;
    revoke_grant(&env, &env.owner_cookie, "One").await;
    steps.go_on();

    let first = stream.updated().await;
    assert!(first == uri || first == list, "{first}");
    stream.ended().await;
}

/// The same for the check the stream makes by itself: the person loses their role, so every URI is to be
/// announced as gone; the grant is revoked after the first of them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_grant_revoked_between_two_gone_notices_stops_the_second(pool: PgPool) {
    let steps = NoticeSteps::default();
    let held = steps.clone();
    let Rig { env, .. } = rig_with(pool, move |tuning| tuning.steps = Some(held)).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Between gone").await;
    let ticket = new_ticket(&env, &owner, &project, "Shared").await;
    let member_cookie = add_member(&env, "between@penfii.test", "MEMBER").await;
    let member = token_for_client(
        &env,
        &member_cookie,
        "https://member.example/oauth/client.json",
        "Member",
        SCOPES,
    )
    .await;
    let member_id: Uuid = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind("between@penfii.test")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let put = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        &env.owner_cookie,
        Some("grant-1"),
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert_eq!(put.status, StatusCode::NO_CONTENT, "{:?}", put.body);
    let uris = [
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
    ];
    let wanted: Vec<&str> = uris.iter().map(String::as_str).collect();
    let mut stream = listen(&env, &member, &wanted).await;
    assert_eq!(stream.acknowledged().await.len(), 3);

    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/projects/{project}/grants/{member_id}"),
        &env.owner_cookie,
        Some("grant-2"),
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT, "{:?}", removed.body);
    steps.written().await;
    revoke_grant(&env, &member_cookie, "Member").await;
    steps.go_on();

    let first = stream.updated().await;
    assert!(uris.contains(&first), "{first}");
    stream.ended().await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn limits_are_refused_before_a_stream_is_opened(pool: PgPool) {
    let Rig { env, .. } = rig_with(pool, |tuning| {
        tuning.max_uris = 2;
        tuning.max_per_grant = 2;
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let narrow = token_for_client(
        &env,
        &env.owner_cookie,
        "https://narrow.example/oauth/client.json",
        "Narrow",
        "workspace:read",
    )
    .await;
    let project = new_project(&env, "Limits").await;
    let a = new_ticket(&env, &token, &project, "A").await;
    let b = new_ticket(&env, &token, &project, "B").await;

    // Too many URIs in one request.
    let Opened::Refused(too_many) = listen_to(
        &env,
        &token,
        &[&ticket_uri(&a), &ticket_uri(&b), &list_uri(&project)],
    )
    .await
    else {
        panic!("a stream")
    };
    assert_eq!(code(&too_many), -32602);
    assert_eq!(too_many.body["error"]["data"]["limit"], 2);
    // Not a list of URIs.
    let bad = call(
        &env,
        &token,
        "subscriptions/listen",
        json!({"notifications": {"resourceSubscriptions": "penfii://tickets/x"}}),
    )
    .await;
    assert_eq!(code(&bad), -32602);
    // No scope.
    let Opened::Refused(unscoped) = listen_to(&env, &narrow, &[&ticket_uri(&a)]).await else {
        panic!("a stream")
    };
    assert_eq!(unscoped.status, StatusCode::FORBIDDEN);
    assert!(
        unscoped
            .header("www-authenticate")
            .unwrap()
            .contains("ticket:read")
    );

    // Streams of one grant.
    let _first = listen(&env, &token, &[&ticket_uri(&a)]).await;
    let _second = listen(&env, &token, &[&ticket_uri(&b)]).await;
    let Opened::Refused(third) = listen_to(&env, &token, &[&ticket_uri(&a)]).await else {
        panic!("a third stream")
    };
    assert_eq!(third.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(code(&third), -32000);
    assert_eq!(third.body["error"]["data"]["limit"], 2);
    // Another grant has its own.
    let other = token_for_client(
        &env,
        &env.owner_cookie,
        "https://other.example/oauth/client.json",
        "Other",
        SCOPES,
    )
    .await;
    let _theirs = listen(&env, &other, &[&ticket_uri(&a)]).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_closed_connection_gives_its_place_back(pool: PgPool) {
    let Rig { env, .. } = rig_with(pool, |tuning| tuning.max_per_grant = 1).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Close").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let baseline = env.changes.receiver_count();
    let mut stream = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    stream.acknowledged().await;
    assert_eq!(env.changes.receiver_count(), baseline + 1);
    let Opened::Refused(busy) = listen_to(&env, &token, &[&ticket_uri(&ticket)]).await else {
        panic!("a second stream")
    };
    assert_eq!(busy.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(busy.body["error"]["data"]["retryAfterSeconds"], 60);
    assert_eq!(busy.header("retry-after"), Some("60"));

    // The client goes away; the task behind the stream notices that nobody reads and ends.
    drop(stream);
    for _ in 0..10_000 {
        if env.changes.receiver_count() == baseline {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(env.changes.receiver_count(), baseline);
    let mut again = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    again.acknowledged().await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn keep_alives_and_checks_do_not_spend_the_call_budget(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Budget").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let mut stream = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    stream.acknowledged().await;
    // More ticks than the 120 calls a grant may make in a minute.
    for _ in 0..70 {
        ticks.send(Tick::Recheck);
        stream.silent(&ticks).await;
    }
    mcp_ok(
        &env,
        &token,
        "ticket_get",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    // Opening a stream, and reading a Resource, each count as one call.
    let mut second = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    second.acknowledged().await;
    assert_eq!(
        read(&env, &token, &ticket_uri(&ticket)).await.status,
        StatusCode::OK
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_the_broadcast_missed_is_found_in_the_project_feed(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Feed").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let mut stream = listen(
        &env,
        &token,
        &[
            &ticket_uri(&ticket),
            &comments_uri(&ticket),
            &list_uri(&project),
        ],
    )
    .await;
    stream.acknowledged().await;

    // A comment committed, and its notice never sent (the process stopped between the two, or another
    // instance made it). Nothing is told until the stream looks at the feed.
    let (_, notice) = penfii_core::work::create_comment(
        &env.pool,
        env.owner_id,
        ticket["id"].as_str().unwrap().parse().unwrap(),
        "unannounced".into(),
        &[],
        None,
    )
    .await
    .unwrap();
    drop(notice);
    stream.silent(&ticks).await;
    ticks.send(Tick::Recheck);
    assert_eq!(stream.updated().await, comments_uri(&ticket));
    stream.silent(&ticks).await;

    // A change that was announced is not found again in the feed.
    web_comment(&env, &ticket, "announced").await;
    assert_eq!(stream.updated().await, comments_uri(&ticket));
    ticks.send(Tick::Recheck);
    stream.silent(&ticks).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn stopping_the_process_ends_every_stream_gracefully(pool: PgPool) {
    let Rig { env, drain, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Stop").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let mut stream = listen(&env, &token, &[&ticket_uri(&ticket)]).await;
    stream.acknowledged().await;
    drain.send_replace(true);
    // The answer to the request that opened the stream, as the protocol says a server ends one on its own.
    let finished = stream.message().await;
    assert_eq!(finished["id"], 7);
    assert_eq!(finished["result"]["resultType"], "complete");
    assert_eq!(
        finished["result"]["_meta"]["io.modelcontextprotocol/subscriptionId"],
        7
    );
    stream.ended().await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_log_lines_of_a_stream_hold_no_uri_and_no_token(pool: PgPool) {
    let logs = common::capture_logs();
    let Rig { env, drain, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Logged").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let mut stream = listen(&env, &token, &[&ticket_uri(&ticket), &list_uri(&project)]).await;
    stream.acknowledged().await;
    web_update(&env, &ticket).await;
    stream.updated().await;
    stream.updated().await;
    drain.send_replace(true);
    stream.message().await;
    stream.ended().await;

    // The close line is written after the last frame; the call history row is written right after it.
    for _ in 0..10_000 {
        let rows: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM penfii.mcp_call_log WHERE operation = 'subscriptions.listen'",
        )
        .fetch_one(&env.pool)
        .await
        .unwrap();
        if rows > 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
    let lines: Vec<String> = logs
        .lines()
        .into_iter()
        .filter(|line| line.contains("penfii::diag") && line.contains("mcp stream"))
        .collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].contains("stream opened") && lines[0].contains("honoured=2"),
        "{}",
        lines[0]
    );
    assert!(
        lines[1].contains("stream closed")
            && lines[1].contains("reason=\"shutdown\"")
            && lines[1].contains("notices=2"),
        "{}",
        lines[1]
    );
    let everything = logs.text();
    for line in &lines {
        assert!(!line.contains("penfii://"), "{line}");
        assert!(!line.contains(&token), "{line}");
        assert!(!line.contains("pfa_"), "{line}");
        assert!(!line.contains("Bearer"), "{line}");
    }
    assert!(!everything.contains(&token), "the token is in a log line");
    let (outcome, tool, resource): (String, String, Option<String>) = sqlx::query_as(
        "SELECT outcome, tool, resource_id FROM penfii.mcp_call_log WHERE operation = 'subscriptions.listen'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        (outcome.as_str(), tool.as_str()),
        ("ok", "subscriptions_listen")
    );
    assert_eq!(resource, None);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stream_that_missed_notices_tells_everything_it_watches(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Lag").await;
    let ticket = new_ticket(&env, &token, &project, "T").await;
    let uris = [
        ticket_uri(&ticket),
        comments_uri(&ticket),
        list_uri(&project),
    ];
    let wanted: Vec<&str> = uris.iter().map(String::as_str).collect();
    let mut stream = listen(&env, &token, &wanted).await;
    stream.acknowledged().await;
    // The stream's task does not run while this test sends: more than the broadcast holds is sent at once, so
    // the receiver lost some and cannot know which.
    for _ in 0..1_000 {
        let _ = env.changes.send(penfii_core::ChangeNotice::Inbox {
            user_id: env.owner_id,
        });
    }
    let mut told = vec![
        stream.updated().await,
        stream.updated().await,
        stream.updated().await,
    ];
    told.sort();
    let mut expected = uris.to_vec();
    expected.sort();
    assert_eq!(told, expected);
    stream.silent(&ticks).await;
}

/// PFI-294: a Project deleted for good takes its Tickets' changes out of other Projects' feeds, which continue at a higher
/// number. A stream of such a Project tells everything it watches there once, by the notice or by its own look at the feed.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_feed_that_moved_on_without_its_rows_makes_a_stream_tell_everything(pool: PgPool) {
    let Rig { env, ticks, .. } = rig(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (gone, board) = (
        new_project(&env, "Gone").await,
        new_project(&env, "Board").await,
    );
    let own = new_ticket(&env, &token, &board, "Own").await;
    let shown = new_ticket(&env, &token, &gone, "Shown").await;
    let workflow = format!("/v1/projects/{board}/workflow");
    let workflow = rest(&env, "GET", &workflow, &env.owner_cookie, None, None).await;
    let post = async |path: String, body: Option<Value>| {
        let key = Uuid::new_v4().to_string();
        let reply = rest(
            &env,
            "POST",
            &path,
            &env.owner_cookie,
            Some(&key),
            body.clone(),
        )
        .await;
        assert!(reply.status.is_success(), "{path}: {:?}", reply.body);
    };
    post(
        format!("/v1/tickets/{}/mirrors", shown["id"].as_str().unwrap()),
        Some(json!({"projectId": board, "statusId": workflow.body["states"][0]["id"]})),
    )
    .await;
    post(format!("/v1/projects/{gone}/commands/trash"), None).await;

    let mut wanted = [ticket_uri(&own), list_uri(&board)];
    wanted.sort();
    let mut stream = listen(&env, &token, &[&wanted[0], &wanted[1]]).await;
    assert_eq!(stream.acknowledged().await.len(), 2);
    let mut both = async |tick: Option<Tick>| {
        if let Some(tick) = tick {
            ticks.send(tick);
        }
        let mut told = [stream.updated().await, stream.updated().await];
        told.sort();
        assert_eq!(told, wanted);
        // Its own look finds nothing more.
        ticks.send(Tick::Recheck);
        stream.silent(&ticks).await;
    };
    post(
        format!("/v1/projects/{gone}/purge"),
        Some(json!({"confirmName": "Gone"})),
    )
    .await;
    both(None).await;

    // The same without a notice.
    sqlx::query("UPDATE penfii.projects SET change_floor = change_floor + 1 WHERE id = $1::uuid")
        .bind(&board)
        .execute(&env.pool)
        .await
        .unwrap();
    both(Some(Tick::Recheck)).await;
}
