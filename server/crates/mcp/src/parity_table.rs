//! The API/MCP parity checks over the coverage table (owner addendum of the parity sweep).
//!
//! Every `tool` row of `coverage/*.tsv` pairs an HTTP route with the tools that do the same work. Both
//! sides end in the same core function, so what can still differ is what each side *asks for and
//! promises*: the concurrency token, the idempotency key, how text is sent, the limits, and which
//! fields and filters exist. This test reads the route from `api/openapi.json` and the tool from the
//! catalog's own input schema and compares them, for every row, by rule:
//!
//! - `revision`: a write route that takes an expected revision/version has a tool that takes one, and
//!   the other way round.
//! - `idempotency`: a route with an `Idempotency-Key` header has a tool with `idempotencyKey`, and the
//!   other way round (a creating tool is keyed).
//! - `text`: a text field of the route (Markdown, or a short text) is a `{format, value}` field of the tool.
//! - `limit`: `maxLength`, `maxItems`, `minimum`, `maximum` that both sides state are equal.
//! - `field`: every body field of the route has a field in one of the row's tools.
//! - `filter`: every query parameter of a read route has an argument in one of the row's tools (the
//!   ones that change which items come back; `limit` and `cursor` are paging and are skipped).
//! - `toolfield`: every argument of a tool (but ids and the keys the gateway adds) has a counterpart
//!   in the route.
//!
//! **A new tool/route pair joins by adding a row to the coverage table.** A difference that is
//! deliberate is written in `coverage/parity-exceptions.tsv` (`rule`, `tool`, `key`, `reason`): the
//! reason says why the two sides differ, and an exception that no longer matches a difference fails,
//! so the file cannot rot. Runtime: under a second, no database.
//!
//! `cargo test -p penfii-mcp print_parity_findings -- --ignored --nocapture` prints every difference
//! as exception lines (to triage a new row).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::coverage::tests::{OPENAPI, rows};

const EXCEPTIONS: &str = include_str!("../coverage/parity-exceptions.tsv");

type Finding = (String, String, String);

fn spec() -> Value {
    serde_json::from_str(OPENAPI).expect("openapi.json parses")
}

fn resolve<'a>(spec: &'a Value, mut node: &'a Value) -> &'a Value {
    for _ in 0..8 {
        let Some(reference) = node.get("$ref").and_then(Value::as_str) else {
            break;
        };
        let mut target = spec;
        for part in reference.trim_start_matches("#/").split('/') {
            target = &target[part];
        }
        node = target;
    }
    node
}

/// Names the route and the tool spell differently for the same thing (route name, tool name). A new one is added here
/// with the row that needs it; a difference of meaning is not a naming difference and goes to the exceptions file.
const ALIASES: &[(&str, &str)] = &[
    // The Doc routes say `expectedRevisionNo`, the tools say `expectedRevision` like every other tool.
    ("expectedRevisionNo", "expectedRevision"),
    // Search and list routes: the short query-string names.
    ("q", "query"),
    ("q", "text"),
    ("tz", "timeZone"),
    ("projects", "projectIds"),
    ("ids", "folderIds"),
    ("payload", "body"),
    ("inputs", "templateInputs"),
    // A tool sends one flat argument where the route has one object (`placement` = afterId / beforeId / position).
    ("placement", "afterId"),
    ("placement", "beforeId"),
    ("placement", "position"),
    // The paged ticket tools call the page cursor `before`.
    ("cursor", "before"),
    // Path segment names.
    ("revision_no", "revisionNo"),
    // File upload: the route's size field.
    ("filename", "filename"),
];

/// A name without its case and without the `Md` of a Markdown field: `descriptionMd` is `description`.
fn norm(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    let base = lower.strip_suffix("md").unwrap_or(&lower).to_string();
    // One spelling for both sides of an alias: the route's name.
    for (route, tool) in ALIASES {
        if base == tool.to_ascii_lowercase() {
            return route.to_ascii_lowercase();
        }
    }
    base
}

fn is_revision(name: &str) -> bool {
    matches!(
        name,
        "expectedRevision"
            | "expectedRevisionNo"
            | "expectedVersion"
            | "revisionNo"
            | "baseVersion"
            | "version"
            | "expectedUpdatedAt"
    )
}

fn is_text_name(name: &str) -> bool {
    name.ends_with("Md")
        || matches!(
            name,
            "description" | "body" | "content" | "text" | "reason" | "comment" | "goal" | "note"
        )
}

#[derive(Default)]
struct Route {
    body: BTreeMap<String, Value>,
    required: BTreeSet<String>,
    query: BTreeMap<String, Value>,
    idempotency_header: bool,
    write: bool,
}

fn route(spec: &Value, method: &str, path: &str) -> Option<Route> {
    let op = spec["paths"].get(path)?.get(method.to_ascii_lowercase())?;
    let mut out = Route {
        write: matches!(method, "POST" | "PUT" | "PATCH" | "DELETE"),
        ..Route::default()
    };
    for parameter in op["parameters"].as_array().into_iter().flatten() {
        let parameter = resolve(spec, parameter);
        let name = parameter["name"].as_str().unwrap_or_default();
        match parameter["in"].as_str() {
            Some("query") => {
                out.query.insert(
                    name.to_string(),
                    resolve(spec, &parameter["schema"]).clone(),
                );
            }
            Some("header") if name.eq_ignore_ascii_case("idempotency-key") => {
                out.idempotency_header = true;
            }
            _ => {}
        }
    }
    let schema = &op["requestBody"]["content"]["application/json"]["schema"];
    if !schema.is_null() {
        let schema = resolve(spec, schema);
        let mut parts = vec![schema];
        for key in ["allOf", "oneOf", "anyOf"] {
            for alt in schema[key].as_array().into_iter().flatten() {
                parts.push(resolve(spec, alt));
            }
        }
        for part in parts {
            for (name, value) in part["properties"].as_object().into_iter().flatten() {
                out.body.insert(name.clone(), resolve(spec, value).clone());
            }
            for name in part["required"].as_array().into_iter().flatten() {
                if let Some(name) = name.as_str() {
                    out.required.insert(name.to_string());
                }
            }
        }
    }
    Some(out)
}

fn findings() -> Vec<Finding> {
    let spec = spec();
    let by_tool: BTreeMap<&str, Value> = crate::catalog::all()
        .iter()
        .map(|op| (op.tool, (op.input_schema)()))
        .collect();
    let mut out = Vec::new();
    // Every name a tool's routes know (body, query, path), to judge a tool's own arguments after all rows are read.
    let mut known: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for ((method, path), found) in rows() {
        let tools: BTreeSet<&str> = found
            .iter()
            .filter(|(_, status, _)| status == "tool")
            .flat_map(|(_, _, cell)| {
                cell.split(|c: char| !(c.is_ascii_lowercase() || c == '_'))
                    .filter(|token| by_tool.contains_key(token))
                    .collect::<Vec<_>>()
            })
            .collect();
        if tools.is_empty() {
            continue;
        }
        let Some(route) = route(&spec, &method, &path) else {
            continue;
        };
        let counterpart = |field: &str| -> bool {
            tools.iter().any(|tool| {
                by_tool[tool]["properties"]
                    .as_object()
                    .is_some_and(|props| props.keys().any(|key| norm(key) == norm(field)))
            })
        };
        let route_fields: BTreeSet<String> = route
            .body
            .keys()
            .chain(route.query.keys())
            .map(|name| norm(name))
            .collect();
        let route_has_revision = route
            .body
            .keys()
            .chain(route.query.keys())
            .any(|k| is_revision(k));
        let path_names: Vec<String> = path
            .split('/')
            .filter_map(|segment| segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')))
            .map(norm)
            .collect();
        for tool in &tools {
            let names = known.entry((*tool).to_string()).or_default();
            names.extend(route_fields.iter().cloned());
            names.extend(path_names.iter().cloned());
        }
        for tool in &tools {
            let schema = &by_tool[tool];
            let props = schema["properties"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            let mut add =
                |rule: &str, key: String| out.push((rule.to_string(), tool.to_string(), key));
            if route.write {
                let tool_has_revision = props.keys().any(|k| is_revision(k));
                if route_has_revision != tool_has_revision {
                    add("revision", String::new());
                }
                let keyed_tool = props.contains_key("idempotencyKey");
                if route.idempotency_header != keyed_tool {
                    add(
                        "idempotency",
                        if keyed_tool {
                            "tool_only"
                        } else {
                            "route_only"
                        }
                        .to_string(),
                    );
                }
            }
            for (name, value) in &route.body {
                let Some((tool_name, tool_value)) =
                    props.iter().find(|(key, _)| norm(key) == norm(name))
                else {
                    continue;
                };
                if is_text_name(name) && value["type"] == "string" && value["format"].is_null() {
                    let text = tool_value.to_string();
                    if !(text.contains("\"format\"") && text.contains("markdown")) {
                        add("text", name.clone());
                    }
                }
                for limit in ["maxLength", "maxItems", "minimum", "maximum"] {
                    if let (Some(a), Some(b)) = (value.get(limit), tool_value.get(limit))
                        && a != b
                    {
                        add("limit", format!("{tool_name}.{limit}"));
                    }
                }
            }
            if !route.query.is_empty() || !route.body.is_empty() {
                for name in route.query.keys() {
                    if !matches!(name.as_str(), "limit" | "cursor" | "before" | "after")
                        && !counterpart(name)
                    {
                        add("filter", name.clone());
                    }
                }
            }
        }
        for name in route.body.keys() {
            if name != "idempotencyKey" && !counterpart(name) {
                let first = tools.iter().next().copied().unwrap_or_default();
                out.push(("field".to_string(), first.to_string(), name.clone()));
            }
        }
    }
    // A tool argument that no route of the tool knows (ids and the keys the gateway adds are not counted).
    for (tool, schema) in &by_tool {
        let Some(names) = known.get(*tool) else {
            continue;
        };
        for name in schema["properties"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, _)| name)
        {
            if matches!(
                name.as_str(),
                "workspaceId" | "idempotencyKey" | "limit" | "cursor"
            ) || name.ends_with("Id")
            {
                continue;
            }
            if !names.contains(&norm(name)) {
                out.push(("toolfield".to_string(), tool.to_string(), name.clone()));
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

fn exceptions() -> BTreeMap<Finding, String> {
    let mut out = BTreeMap::new();
    for line in EXCEPTIONS
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
    {
        let cells: Vec<&str> = line.split('\t').collect();
        assert!(
            cells.len() == 4,
            "parity-exceptions.tsv: want rule, tool, key, reason in {line:?}"
        );
        assert!(
            [
                "revision",
                "idempotency",
                "text",
                "limit",
                "field",
                "filter",
                "toolfield"
            ]
            .contains(&cells[0]),
            "parity-exceptions.tsv: unknown rule in {line:?}"
        );
        assert!(
            cells[3].trim().len() >= 12,
            "parity-exceptions.tsv: a reason is required: {line:?}"
        );
        let key = (
            cells[0].to_string(),
            cells[1].to_string(),
            cells[2].to_string(),
        );
        assert!(
            out.insert(key, cells[3].to_string()).is_none(),
            "parity-exceptions.tsv: duplicate {line:?}"
        );
    }
    out
}

#[test]
fn a_tool_and_its_route_ask_for_and_promise_the_same_things() {
    let all = findings();
    let known = exceptions();
    let open: Vec<String> = all
        .iter()
        .filter(|f| !known.contains_key(*f))
        .map(|(rule, tool, key)| format!("{rule}\t{tool}\t{key}\t<why the two sides differ>"))
        .collect();
    assert!(
        open.is_empty(),
        "{} difference(s) between a tool and its route are neither fixed nor explained. Fix the tool, or add the line to \
         coverage/parity-exceptions.tsv with the reason:\n{}",
        open.len(),
        open.join("\n")
    );
}

#[test]
fn every_parity_exception_still_matches_a_difference() {
    let all: BTreeSet<Finding> = findings().into_iter().collect();
    let stale: Vec<String> = exceptions()
        .keys()
        .filter(|key| !all.contains(*key))
        .map(|(rule, tool, key)| format!("{rule}\t{tool}\t{key}"))
        .collect();
    assert!(
        stale.is_empty(),
        "parity-exceptions.tsv lines that no longer match a difference (remove them):\n{}",
        stale.join("\n")
    );
}

#[test]
#[ignore = "prints the differences as exception lines, to triage a new row"]
fn print_parity_findings() {
    for (rule, tool, key) in findings() {
        println!("{rule}\t{tool}\t{key}\t<why the two sides differ>");
    }
}

/// `PARITY_TOOLS="a_tool b_tool" cargo test -p penfii-mcp print_tool_fields -- --ignored --nocapture`: the advertised
/// arguments of those tools (name, type, required), to compare with the route by eye.
#[test]
#[ignore = "prints the arguments of the tools named in PARITY_TOOLS"]
fn print_tool_fields() {
    let wanted = std::env::var("PARITY_TOOLS").unwrap_or_default();
    for op in crate::catalog::all() {
        if !wanted.split_whitespace().any(|name| name == op.tool) {
            continue;
        }
        let schema = (op.input_schema)();
        let required: Vec<&str> = schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        println!("== {}", op.tool);
        for (name, value) in schema["properties"].as_object().into_iter().flatten() {
            let kind = value["type"].to_string();
            println!(
                "   {name} {kind}{}",
                if required.contains(&name.as_str()) {
                    " (required)"
                } else {
                    ""
                }
            );
        }
    }
}
