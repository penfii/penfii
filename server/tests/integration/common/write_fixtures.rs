//! The shared write fixtures (`contracts/markdown-fixtures/write.json`, CONTRACT.md section 12). Each case is run by
//! the test that owns its surface; [`runner`] says which, and a case that no runner takes fails the build's tests.

use serde_json::Value;

/// Where a case runs. `core` is `penfii_core::mdbody`'s unit test (the check every area runs before it writes,
/// with the case's own `limitBytes`); the others are integration tests of this crate.
pub fn runner(case: &Value) -> &'static str {
    if case["surface"] == "any" || case["request"].get("limitBytes").is_some() {
        return "core";
    }
    match case["surface"].as_str().unwrap_or_default() {
        "message.send" | "http.message.send" | "message.delete" | "ticket.create"
        | "ticket.comment" | "doc.create" | "doc.save" => "http",
        "mcp.ticket_comment" => "mcp",
        "mcp.doc_text_edit" => "mcp_doc_text_edit",
        "webhook.post" => "webhook",
        _ => "none",
    }
}

fn all() -> Vec<Value> {
    let file: Value = serde_json::from_str(include_str!(
        "../../../../contracts/markdown-fixtures/write.json"
    ))
    .unwrap();
    file["cases"].as_array().unwrap().clone()
}

/// The cases `name` runs (never none).
pub fn cases(name: &str) -> Vec<Value> {
    let cases: Vec<Value> = all()
        .into_iter()
        .filter(|case| runner(case) == name)
        .collect();
    assert!(!cases.is_empty(), "no write fixture runs in {name}");
    cases
}

#[test]
fn every_write_fixture_has_a_runner() {
    let cases = all();
    let mut ids = std::collections::HashSet::new();
    for case in &cases {
        let id = case["id"].as_str().unwrap();
        assert!(ids.insert(id), "{id} is twice in write.json");
        assert_ne!(runner(case), "none", "{id}: no test runs its surface");
    }
}
