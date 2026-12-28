//! `?toolsets=` narrows what `tools/list` shows and nothing else (PFI-229).

use axum::body::Body;
use axum::http::{Request, StatusCode};
use penfii_mcp::catalog::{ALWAYS_LISTED, CORE_TOOLS, Toolset};
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::{Reply, send};
use crate::mcp_oauth::{Env, modern_meta, setup, token_for, tool_names};
use crate::mcp_support::set_policy;

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read doc:read doc:write file:read file:write";
const MODERN: &str = "2026-07-28";

/// One request to `/mcp{query}`: of the modern revision, or (`initialize`, `modern: false`) of the one before.
pub(crate) async fn rpc(
    env: &Env,
    token: &str,
    query: &str,
    modern: bool,
    method: &str,
    params: Value,
) -> Reply {
    let mut params = params;
    let tool = params["name"].as_str().map(str::to_owned);
    let mut builder = Request::builder()
        .method("POST")
        .uri(format!("/mcp{query}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {token}"));
    if modern {
        params["_meta"] = modern_meta();
        builder = builder
            .header("mcp-protocol-version", MODERN)
            .header("mcp-method", method);
        if let Some(tool) = &tool {
            builder = builder.header("mcp-name", tool);
        }
    }
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    send(
        &env.app,
        builder.body(Body::from(body.to_string())).unwrap(),
    )
    .await
}

async fn list(env: &Env, token: &str, query: &str) -> Reply {
    let reply = rpc(env, token, query, true, "tools/list", json!({})).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    reply
}

/// The names of `all` that `keep` accepts, in the order of the list.
fn only(all: &Reply, keep: impl Fn(&str, &str) -> bool) -> Vec<String> {
    all.body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|tool| {
            keep(
                tool["name"].as_str().unwrap(),
                tool["_meta"]["penfii/toolset"].as_str().unwrap(),
            )
        })
        .map(|tool| tool["name"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_selection_narrows_the_list_and_nothing_else(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let info = crate::common::request("GET", "/v1/server-info", None, None, None);
    let info = send(&env.app, info).await;
    let url = info.body["mcpUrl"]
        .as_str()
        .expect("the address while MCP is on");
    assert!(url.ends_with("/mcp"), "{url}");
    let whole = list(&env, &token, "").await;
    for query in [
        "?toolsets=all",
        "?toolsets=",
        "?other=1",
        "?toolsets=doc,all",
    ] {
        assert_eq!(list(&env, &token, query).await.body, whole.body, "{query}");
    }

    let core = list(&env, &token, "?toolsets=core").await;
    let expected = only(&whole, |name, _| {
        CORE_TOOLS.contains(&name) || ALWAYS_LISTED.contains(&name)
    });
    assert_eq!(
        expected.len(),
        36,
        "every core tool is in the standard list"
    );
    assert_eq!(tool_names(&core), expected);
    let two = list(&env, &token, "?toolsets=doc%2Cfile").await;
    let (doc, file) = (Toolset::Doc.as_str(), Toolset::File.as_str());
    assert_eq!(
        tool_names(&two),
        only(&whole, |name, set| set == doc
            || set == file
            || ALWAYS_LISTED.contains(&name))
    );
    assert_eq!(
        core.body["result"]["_meta"], whole.body["result"]["_meta"],
        "the fingerprint is of the whole catalog"
    );

    // A workspace that does not allow writing lists the reads of the selection only, and a destructive tool is
    // listed only where the policy allows it, selection or not.
    set_policy(&env, false, false, false).await;
    let reads = list(&env, &token, "").await;
    assert_eq!(
        tool_names(&list(&env, &token, "?toolsets=core").await),
        only(&reads, |name, _| CORE_TOOLS.contains(&name)
            || ALWAYS_LISTED.contains(&name))
    );
    assert!(!tool_names(&reads).contains(&"doc_delete".to_string()));
    assert!(!tool_names(&two).contains(&"doc_delete".to_string()));
    set_policy(&env, true, true, false).await;
    let listed = tool_names(&list(&env, &token, "?toolsets=doc").await);
    assert!(listed.contains(&"doc_delete".to_string()), "{listed:?}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_unknown_toolset_is_refused_and_calls_are_not_filtered(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let legacy = json!({"protocolVersion": "2025-06-18", "capabilities": {},
                        "clientInfo": {"name": "t", "version": "1"}});
    for query in ["?toolsets=docs", "?toolsets=doc&toolsets=file"] {
        for (modern, method, params) in [
            (false, "initialize", legacy.clone()),
            (false, "tools/list", json!({})),
            (true, "server/discover", json!({})),
            (true, "tools/list", json!({})),
        ] {
            let reply = rpc(&env, &token, query, modern, method, params).await;
            assert_eq!(
                reply.body["error"]["code"], -32602,
                "{query} {method}: {}",
                reply.body
            );
            let data = &reply.body["error"]["data"];
            assert_eq!(data["code"], "unknown_toolset", "{}", reply.body);
            assert_eq!(data["toolsets"].as_array().unwrap().len(), 15);
        }
    }

    // The sentence about the selection, in both revisions, after the instructions everybody gets.
    for (modern, method, params) in [
        (false, "initialize", legacy),
        (true, "server/discover", json!({})),
    ] {
        let whole = rpc(&env, &token, "", modern, method, params.clone()).await;
        let whole = whole.body["result"]["instructions"]
            .as_str()
            .unwrap()
            .to_string();
        let core = rpc(&env, &token, "?toolsets=core", modern, method, params).await;
        let core = core.body["result"]["instructions"]
            .as_str()
            .unwrap()
            .to_string();
        let added = core.strip_prefix(&whole).expect(method);
        assert!(
            added.starts_with(" This connection lists only the toolsets: core."),
            "{added}"
        );
        assert!(core.chars().count() <= 4096);
    }

    // A tool outside the selection answers as it does without one: it works with the scope and is refused without.
    let call = json!({"name": "department_list", "arguments": {"workspaceId": env.workspace_id}});
    let answers = async |token: &str, status: StatusCode| {
        for query in ["", "?toolsets=core", "?toolsets=nonsense"] {
            let reply = rpc(&env, token, query, true, "tools/call", call.clone()).await;
            assert_eq!(reply.status, status, "{query}: {}", reply.body);
            assert_eq!(
                reply.body["result"]["isError"],
                status != StatusCode::OK,
                "{}",
                reply.body
            );
        }
    };
    answers(&token, StatusCode::OK).await;
    // A new connection of the same person replaces the one above.
    let without = token_for(&env, &env.owner_cookie, "ticket:read").await;
    answers(&without, StatusCode::FORBIDDEN).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_server_without_the_gateway_names_no_address(pool: PgPool) {
    let env = crate::common::Env::new(pool).await;
    let info = crate::common::request("GET", "/v1/server-info", None, None, None);
    let info = send(&env.app, info).await;
    assert_eq!(info.status, StatusCode::OK, "{}", info.body);
    assert!(info.body.get("mcpUrl").is_none(), "{}", info.body);
}
