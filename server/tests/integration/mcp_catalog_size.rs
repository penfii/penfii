//! The size of the tool catalog, for the record of PFI-016 (a measurement, not a check).

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::Reply;
use crate::mcp_oauth::{mcp, modern_meta, setup_with, token_for};

const WRITE_SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read doc:read doc:write file:read file:write";

async fn list(env: &crate::mcp_oauth::Env, token: &str) -> Reply {
    let meta = modern_meta();
    mcp(
        &env.app,
        Some(token),
        &[
            ("mcp-protocol-version", "2026-07-28"),
            ("mcp-method", "tools/list"),
        ],
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": meta}}),
    )
    .await
}

fn tools(reply: &Reply) -> Vec<Value> {
    reply.body["result"]["tools"].as_array().unwrap().clone()
}

/// Prints both catalogs for the response-size benchmark (including the runtime fingerprint).
#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "a measurement, not a check"]
async fn measure_catalog(pool: PgPool) {
    measure(pool, "default", None).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
#[ignore = "a measurement, not a check"]
async fn measure_catalog_at_maximum(pool: PgPool) {
    measure(pool, "maximum", Some(524_288)).await;
}

async fn measure(pool: PgPool, label: &str, limit: Option<usize>) {
    let env = setup_with(pool, |config| {
        config.limits.mcp_small_file_max_bytes = limit;
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, WRITE_SCOPES).await;
    let reply = list(&env, &token).await;
    let all = tools(&reply);
    let bytes = reply.body["result"]["tools"].to_string().len();
    let descriptions: usize = all
        .iter()
        .map(|t| t["description"].as_str().unwrap().len())
        .sum();
    let schemas: usize = all.iter().map(|t| t["inputSchema"].to_string().len()).sum();
    let fingerprint = reply.body["result"]["_meta"]["penfii/catalogVersion"]
        .as_str()
        .unwrap();
    eprintln!(
        "{label:8} version={fingerprint} tools={} bytes={bytes} (descriptions {descriptions}, input schemas {schemas}) ~tokens(bytes/4)={}",
        all.len(),
        bytes / 4
    );
    let automation: usize = all
        .iter()
        .filter(|t| t["name"].as_str().unwrap().starts_with("automation_"))
        .map(|t| t.to_string().len())
        .sum();
    eprintln!("{label:8} automation tools: {automation} bytes of {bytes}");
    let mut sizes: Vec<(usize, String)> = all
        .iter()
        .map(|t| (t.to_string().len(), t["name"].as_str().unwrap().to_string()))
        .collect();
    sizes.sort_by(|a, b| b.cmp(a));
    let key_bytes = |key: &str| {
        all.iter()
            .filter_map(|tool| tool.get(key))
            .map(|value| value.to_string().len())
            .sum::<usize>()
    };
    eprintln!(
        "{label:8} annotations={} securitySchemes={} _meta={} outputSchema={}",
        key_bytes("annotations"),
        key_bytes("securitySchemes"),
        key_bytes("_meta"),
        key_bytes("outputSchema")
    );
    eprintln!("{label:8} largest: {:?}", &sizes[..6]);
}
