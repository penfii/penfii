//! The request id of every answer, and the one diagnostic line of a failed MCP or OAuth request:
//! where it stopped, with fixed words only, and nothing secret or of the client unless the operator
//! asked for it.

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{self, Reply, send};
use crate::mcp_oauth::{Env, mcp, modern_call, setup, setup_with, token_for};

/// The log lines of this test, and the diagnostic line of one request in them.
struct Captured(common::LogCaptureGuard);

impl Captured {
    fn text(&self) -> String {
        self.0.text()
    }
    fn diag_line(&self, request_id: &str) -> Option<String> {
        self.0
            .lines()
            .into_iter()
            .find(|line| line.contains("penfii::diag") && line.contains(request_id))
    }
}

fn capture() -> (Captured, ()) {
    (Captured(common::capture_logs()), ())
}

fn field<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let start = line.find(&format!("{name}="))? + name.len() + 1;
    let rest = &line[start..];
    let end = rest.find(' ').unwrap_or(rest.len());
    Some(rest[..end].trim_matches('"'))
}

fn request_id(reply: &Reply) -> String {
    let id = reply
        .header("x-request-id")
        .expect("an X-Request-Id header");
    Uuid::parse_str(id).expect("the id is a UUID");
    id.to_string()
}

const SCOPES: &str = "workspace:read workspace:write";

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_answer_carries_an_id_the_server_made(pool: PgPool) {
    let env = setup(pool).await;
    let first = mcp(
        &env.app,
        None,
        &[("x-request-id", "client-chosen-id")],
        json!({}),
    )
    .await;
    let second = mcp(&env.app, None, &[], json!({})).await;
    assert_ne!(request_id(&first), "client-chosen-id");
    assert_ne!(request_id(&first), request_id(&second));
    // Not only the MCP routes: the web API answers carry it too.
    let health = send(
        &env.app,
        Request::builder()
            .uri("/healthz")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    request_id(&health);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_request_is_found_by_its_id_and_says_where_it_stopped(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (captured, _guard) = capture();

    // Each case: the request, the status, the stage and the code the line must say, and the tool.
    let wrong_origin = mcp(
        &env.app,
        Some(&token),
        &[("origin", "https://evil.example")],
        json!({}),
    )
    .await;
    let no_token = mcp(&env.app, None, &[], json!({})).await;
    let bad_token = mcp(&env.app, Some("not-a-token"), &[], json!({})).await;
    let not_json = send(
        &env.app,
        Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from("{ this is not json"))
            .unwrap(),
    )
    .await;
    let unknown_tool = modern_call(&env.app, &token, "no_such_tool", json!({})).await;
    let bad_arguments = modern_call(
        &env.app,
        &token,
        "workspace_overview",
        json!({"workspaceId": "nope"}),
    )
    .await;
    let no_scope = modern_call(
        &env.app,
        &token,
        "member_list",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;

    let cases = [
        (
            "wrong origin",
            &wrong_origin,
            403,
            "transport",
            "origin_or_host",
            None,
        ),
        ("no token", &no_token, 401, "auth", "missing_token", None),
        ("bad token", &bad_token, 401, "auth", "invalid_token", None),
        ("not json", &not_json, 400, "protocol", "parse_error", None),
        (
            "unknown tool",
            &unknown_tool,
            200,
            "input",
            "unknown_tool",
            None,
        ),
        (
            "bad arguments",
            &bad_arguments,
            200,
            "input",
            "invalid_arguments",
            Some("workspace_overview"),
        ),
        (
            "missing scope",
            &no_scope,
            403,
            "policy",
            "insufficient_scope",
            Some("member_list"),
        ),
    ];
    for (name, reply, status, stage, code, tool) in cases {
        let id = request_id(reply);
        assert_eq!(
            reply.status,
            StatusCode::from_u16(status).unwrap(),
            "{name}"
        );
        let line = captured
            .diag_line(&id)
            .unwrap_or_else(|| panic!("{name}: no diagnostic line for {id}\n{}", captured.text()));
        assert_eq!(field(&line, "stage"), Some(stage), "{name}: {line}");
        assert_eq!(field(&line, "code"), Some(code), "{name}: {line}");
        assert_eq!(
            field(&line, "status"),
            Some(&status.to_string()[..]),
            "{name}: {line}"
        );
        assert_eq!(field(&line, "route"), Some("/mcp"), "{name}: {line}");
        assert_eq!(
            field(&line, "tool").filter(|t| *t != "None"),
            tool,
            "{name}: {line}"
        );
        assert!(line.contains("elapsed_ms="), "{name}: {line}");
    }

    // The error the client reads carries the same id: in `data` for a protocol error, in `_meta` for a tool.
    assert_eq!(
        not_json.body["error"]["data"]["requestId"],
        request_id(&not_json)
    );
    assert_eq!(
        unknown_tool.body["error"]["data"]["requestId"],
        request_id(&unknown_tool)
    );
    assert_eq!(
        no_scope.body["result"]["_meta"]["penfii/requestId"],
        request_id(&no_scope)
    );
    // The 403 challenge of a missing scope is unchanged.
    assert!(no_scope.header("www-authenticate").is_some());
    assert!(no_scope.body["result"]["_meta"]["mcp/www_authenticate"].is_array());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_id_of_a_tool_call_is_the_one_of_its_call_log_row(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let reply = modern_call(&env.app, &token, "workspace_list", json!({})).await;
    let id = request_id(&reply);
    assert_eq!(reply.body["result"]["_meta"]["penfii/requestId"], id);
    let logged: Vec<String> = sqlx::query_scalar("SELECT request_id FROM penfii.mcp_call_log")
        .fetch_all(&env.pool)
        .await
        .unwrap();
    assert!(logged.contains(&id), "{logged:?} should hold {id}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn too_many_calls_are_a_policy_failure_with_their_tool(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (captured, _guard) = capture();
    let mut last = modern_call(&env.app, &token, "workspace_list", json!({})).await;
    for _ in 0..125 {
        last = modern_call(&env.app, &token, "workspace_list", json!({})).await;
        if last.status == StatusCode::TOO_MANY_REQUESTS {
            break;
        }
    }
    assert_eq!(last.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(last.body["error"]["code"], -32000);
    assert_eq!(last.body["error"]["message"], "Too many requests");
    let wait = last.body["error"]["data"]["retryAfterSeconds"]
        .as_u64()
        .unwrap();
    assert!((1..=61).contains(&wait), "{wait}");
    assert_eq!(last.header("retry-after"), Some(wait.to_string().as_str()));
    let line = captured
        .diag_line(&request_id(&last))
        .expect("a diagnostic line");
    assert_eq!(field(&line, "stage"), Some("policy"));
    assert_eq!(field(&line, "code"), Some("rate_limited"));
    assert_eq!(field(&line, "tool"), Some("workspace_list"));
}

const SECRET_TOKEN: &str = "very-secret-bearer-0123456789";
const SECRET_CODE: &str = "AUTHCODE-SECRET-777";
const SECRET_TEXT: &str = "BODY-SECRET-TEXT-42";
const AGENT: &str = "probe-agent/9.9";

async fn probe(env: &Env) {
    // A wrong bearer token, an OAuth code in the query, text in the body, a client with an address.
    let mut request = Request::builder()
        .method("POST")
        .uri(format!("/mcp?code={SECRET_CODE}"))
        .header("authorization", format!("Bearer {SECRET_TOKEN}"))
        .header("user-agent", AGENT)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"jsonrpc": "2.0", "id": 1, "text": SECRET_TEXT}).to_string(),
        ))
        .unwrap();
    request.extensions_mut().insert(ConnectInfo(
        "203.0.113.9:4000".parse::<SocketAddr>().unwrap(),
    ));
    send(&env.app, request).await;
    let mut token_request = Request::builder()
        .method("POST")
        .uri(format!("/oauth/token?code={SECRET_CODE}"))
        .header("user-agent", AGENT)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(format!("grant_type=authorization_code&code={SECRET_CODE}&refresh_token={SECRET_TOKEN}&note={SECRET_TEXT}")))
        .unwrap();
    token_request.extensions_mut().insert(ConnectInfo(
        "203.0.113.9:4000".parse::<SocketAddr>().unwrap(),
    ));
    send(&env.app, token_request).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn by_default_the_log_has_no_secret_no_client_address_and_no_user_agent(pool: PgPool) {
    let env = setup(pool).await;
    let (captured, _guard) = capture();
    probe(&env).await;
    let text = captured.text();
    assert!(text.contains("penfii::diag"), "{text}");
    for secret in [
        SECRET_TOKEN,
        SECRET_CODE,
        SECRET_TEXT,
        AGENT,
        "203.0.113.9",
        "client_ip",
        "user_agent",
    ] {
        assert!(!text.contains(secret), "{secret} is in the log:\n{text}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_operator_can_ask_for_the_client_address_and_user_agent_and_nothing_else_changes(
    pool: PgPool,
) {
    let env = setup_with(pool, |config| {
        config.diag = penfii_http_api::Diag::new(true)
    })
    .await;
    let (captured, _guard) = capture();
    probe(&env).await;
    let text = captured.text();
    assert!(
        text.contains("203.0.113.9") && text.contains(AGENT),
        "{text}"
    );
    // Even then: no token, code or text of the request.
    for secret in [SECRET_TOKEN, SECRET_CODE, SECRET_TEXT] {
        assert!(!text.contains(secret), "{secret} is in the log:\n{text}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_catalog_fingerprint_is_the_same_everywhere_and_does_not_depend_on_the_person(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    // `initialize` (legacy), `server/discover` and `tools/list` (modern) all say it.
    let init = mcp(
        &env.app,
        Some(&token),
        &[],
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
               "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}),
    )
    .await;
    let discover = mcp(
        &env.app,
        Some(&token),
        &[("mcp-protocol-version", "2026-07-28"), ("mcp-method", "server/discover")],
        json!({"jsonrpc": "2.0", "id": 2, "method": "server/discover", "params": {"_meta": crate::mcp_oauth::modern_meta()}}),
    )
    .await;
    let list = crate::mcp_oauth::modern_list(&env.app, &token).await;
    let from_init = init.body["result"]["_meta"]["penfii/catalogVersion"]
        .as_str()
        .unwrap();
    let from_discover = discover.body["result"]["_meta"]["penfii/catalogVersion"]
        .as_str()
        .unwrap();
    let from_list = list.body["result"]["_meta"]["penfii/catalogVersion"]
        .as_str()
        .unwrap();
    assert_eq!(from_init.len(), 16);
    assert!(from_init.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!((from_init, from_discover), (from_list, from_list));
    // The tool list itself is unchanged by it.
    assert!(list.body["result"]["tools"].is_array());
}
