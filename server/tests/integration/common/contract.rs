//! The answers the tests get, held against `api/openapi.json`: [`check_reply`] is called by [`super::send`] for
//! every request, so what is checked is every JSON answer of success the suite produces, not a chosen list.
//!
//! With `PENFII_CONTRACT_OPS_DIR` set, the operations checked are written there, one per line, for
//! `scripts/contract-coverage.sh` to count over the whole suite (the shards of it together).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::sync::{Arc, LazyLock, Mutex};

use axum::http::{HeaderMap, Method, StatusCode};
use jsonschema::Validator;
use serde_json::{Value, json};

pub static SPEC: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../api/openapi.json")).expect("openapi.json is JSON")
});

/// Every component and every answer's own schema is held strictly (PFI-231): an answer may carry no property the
/// contract does not declare. Strictness exists only in the tests: the published document says nothing about further
/// properties, so that adding one breaks no client.
static CHECKED: LazyLock<Value> = LazyLock::new(|| strict(&SPEC));

/// `spec` with the objects of every component and every answer's own schema closed (`unevaluatedProperties: false`). An object marked `x-penfii-free-form` stays open.
pub fn strict(spec: &Value) -> Value {
    fn close(schema: &mut Value, bases: &mut BTreeSet<String>) {
        let Some(map) = schema.as_object_mut() else {
            return;
        };
        if map.get("x-penfii-free-form") == Some(&Value::Bool(true)) {
            return;
        }
        let composed = map.contains_key("allOf");
        if composed {
            // The parts are judged together: each stays open, and the whole is closed.
            for part in map["allOf"].as_array_mut().into_iter().flatten() {
                if let Some(name) = part["$ref"]
                    .as_str()
                    .and_then(|r| r.strip_prefix("#/components/schemas/"))
                {
                    let open = format!("#/components/schemas/{name}__open");
                    bases.insert(name.to_owned());
                    part["$ref"] = json!(open);
                } else if let Some(properties) = part["properties"].as_object_mut() {
                    properties.values_mut().for_each(|v| close(v, bases));
                }
            }
        }
        if (composed || map.contains_key("properties")) && !map.contains_key("additionalProperties")
        {
            map.insert("unevaluatedProperties".into(), Value::Bool(false));
        }
        for (key, value) in map.iter_mut() {
            match key.as_str() {
                "properties" => {
                    for property in value
                        .as_object_mut()
                        .into_iter()
                        .flat_map(|m| m.values_mut())
                    {
                        close(property, bases);
                    }
                }
                "items" | "additionalProperties" => close(value, bases),
                "anyOf" | "oneOf" => {
                    value
                        .as_array_mut()
                        .into_iter()
                        .flatten()
                        .for_each(|v| close(v, bases));
                }
                _ => {}
            }
        }
    }
    let mut checked = spec.clone();
    let mut bases = BTreeSet::new();
    for schema in checked["components"]["schemas"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        close(schema, &mut bases);
    }
    for item in checked["paths"].as_object_mut().unwrap().values_mut() {
        for operation in item.as_object_mut().unwrap().values_mut() {
            for response in operation["responses"]
                .as_object_mut()
                .into_iter()
                .flat_map(|m| m.values_mut())
            {
                if let Some(content) = response.pointer_mut("/content/application~1json/schema") {
                    close(content, &mut bases);
                }
            }
        }
    }
    for name in bases {
        checked["components"]["schemas"][format!("{name}__open")] =
            spec["components"]["schemas"][&name].clone();
    }
    checked
}

pub fn check_reply(
    method: &Method,
    path: &str,
    status: StatusCode,
    headers: &HeaderMap,
    body: &Value,
) {
    let json = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    if !status.is_success() || !json {
        return;
    }
    let method = method.as_str().to_ascii_lowercase();
    let Some(template) = template_of(&SPEC, &method, path) else {
        panic!("{method} {path}: openapi.json has no such operation");
    };
    static COMPILED: LazyLock<Mutex<HashMap<String, Arc<Validator>>>> =
        LazyLock::new(Default::default);
    let key = format!("{method} {template} {}", status.as_u16());
    let cached = COMPILED.lock().unwrap().get(&key).cloned();
    let validator = cached.unwrap_or_else(|| {
        let validator = validator(&CHECKED, &method, template, status.as_u16())
            .unwrap_or_else(|problem| panic!("{key}: {problem}"));
        let validator = Arc::new(validator);
        COMPILED
            .lock()
            .unwrap()
            .insert(key.clone(), Arc::clone(&validator));
        validator
    });
    let problems = problems(&validator, body);
    assert!(
        problems.is_empty(),
        "{method} {path} answered {status} with a body openapi.json ({template}) does not allow:\n{}\nbody: {body}",
        problems.join("\n")
    );
    record(format!("{} {template}", method.to_ascii_uppercase()));
}

/// What `body` breaks, a few lines at most.
pub fn problems(validator: &Validator, body: &Value) -> Vec<String> {
    validator
        .iter_errors(body)
        .take(5)
        .map(|error| format!("  at `{}`: {error}", error.instance_path()))
        .collect()
}

/// The path template of `spec` that serves `method path`: the one with the most literal segments, as the router
/// prefers a literal segment over a parameter.
pub fn template_of<'a>(spec: &'a Value, method: &str, path: &str) -> Option<&'a str> {
    let segments: Vec<&str> = path.split('/').collect();
    spec["paths"]
        .as_object()?
        .iter()
        .filter(|(_, item)| item.get(method).is_some())
        .filter_map(|(template, _)| {
            let mut literals = 0;
            let mut parts = template.split('/');
            for segment in &segments {
                let part = parts.next()?;
                if part == *segment {
                    literals += 1;
                } else if !(part.starts_with('{') && !segment.is_empty()) {
                    return None;
                }
            }
            parts.next().is_none().then_some((literals, template))
        })
        .max_by_key(|(literals, _)| *literals)
        .map(|(_, template)| template.as_str())
}

/// The validator of the JSON body that `spec` declares for one status of one operation (JSON Schema 2020-12;
/// `#/components` references are read within the document).
pub fn validator(
    spec: &Value,
    method: &str,
    template: &str,
    status: u16,
) -> Result<Validator, String> {
    let responses = &spec["paths"][template][method]["responses"];
    let mut response = &responses[status.to_string()];
    if let Some(reference) = response["$ref"].as_str() {
        response = spec
            .pointer(reference.trim_start_matches('#'))
            .ok_or_else(|| format!("{reference} does not resolve"))?;
    }
    if response.is_null() {
        return Err(format!("openapi.json declares no {status} answer"));
    }
    let schema = &response["content"]["application/json"]["schema"];
    if schema.is_null() {
        return Err("openapi.json declares no JSON body for this answer".to_string());
    }
    jsonschema::draft202012::new(&json!({"allOf": [schema], "components": spec["components"]}))
        .map_err(|error| format!("the schema does not compile: {error}"))
}

fn record(operation: String) {
    static SEEN: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
    let mut seen = SEEN.lock().unwrap();
    if !seen.insert(operation.clone()) {
        return;
    }
    let Ok(dir) = std::env::var("PENFII_CONTRACT_OPS_DIR") else {
        return;
    };
    let file = std::path::Path::new(&dir).join(format!("{}.txt", std::process::id()));
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .and_then(|mut file| writeln!(file, "{operation}"))
        .expect("PENFII_CONTRACT_OPS_DIR is a writable directory");
}

/// The success answers whose schema says nothing about what is in them: an object, or an array of objects, with no
/// properties and no `x-penfii-free-form` mark. Keyed by `METHOD /path status`.
pub fn loose_answers(spec: &Value) -> BTreeSet<String> {
    fn loose(schema: &Value) -> bool {
        match schema["type"].as_str() {
            Some("array") => loose(&schema["items"]),
            Some("object") => {
                schema.get("properties").is_none()
                    && schema["additionalProperties"] != false
                    && schema["x-penfii-free-form"] != true
            }
            _ => false,
        }
    }
    let mut found = BTreeSet::new();
    for (path, item) in spec["paths"].as_object().unwrap() {
        for (method, operation) in item.as_object().unwrap() {
            let Some(responses) = operation["responses"].as_object() else {
                continue;
            };
            for (status, response) in responses {
                if status.starts_with('2')
                    && loose(&response["content"]["application/json"]["schema"])
                {
                    found.insert(format!("{} {path} {status}", method.to_ascii_uppercase()));
                }
            }
        }
    }
    found
}
