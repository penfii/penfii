//! The API contract against the routes the router serves.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::{Env, contract};

#[test]
fn no_schema_uses_the_keyword_nullable() {
    fn walk(value: &Value, at: &str, found: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                if map.contains_key("nullable") {
                    found.push(at.to_string());
                }
                for (key, value) in map {
                    walk(value, &format!("{at}/{key}"), found);
                }
            }
            Value::Array(list) => list
                .iter()
                .enumerate()
                .for_each(|(i, value)| walk(value, &format!("{at}/{i}"), found)),
            _ => {}
        }
    }
    let mut found = Vec::new();
    walk(&contract::SPEC, "", &mut found);
    // OpenAPI 3.1 has no `nullable`: a validator ignores it and refuses the null the server sends.
    assert!(found.is_empty(), "write `type: [.., \"null\"]`: {found:#?}");
}

#[test]
fn every_success_answer_is_described() {
    let loose = contract::loose_answers(&contract::SPEC);
    assert!(
        loose.is_empty(),
        "these success answers have no properties, describe them: {loose:#?}"
    );
}

#[test]
fn an_answer_that_does_not_fit_its_schema_is_reported() {
    let problems = |spec: &Value, body: Value| {
        let validator = contract::validator(spec, "get", "/v1/me/email-change", 200).unwrap();
        contract::problems(&validator, &body)
    };
    let pending = json!({"email": "a@b.test", "expiresAt": "2026-01-01T00:00:00Z"});
    assert!(problems(&contract::SPEC, Value::Null).is_empty());
    assert!(problems(&contract::SPEC, pending.clone()).is_empty());
    // The same answers against a schema that is wrong about them.
    let mut wrong = contract::SPEC.clone();
    let schema = wrong
        .pointer_mut(
            "/paths/~1v1~1me~1email-change/get/responses/200/content/application~1json/schema",
        )
        .unwrap();
    schema["type"] = json!("object");
    schema["properties"]["email"] = json!({"type": "integer"});
    assert!(!problems(&wrong, Value::Null).is_empty());
    assert!(!problems(&wrong, pending).is_empty());
    assert_eq!(
        contract::template_of(&contract::SPEC, "get", "/v1/me/email-change"),
        Some("/v1/me/email-change")
    );
}

#[test]
fn a_strict_component_reports_an_undeclared_field_and_a_missing_one() {
    let spec = contract::strict(&contract::SPEC);
    let found = |body: &Value| {
        let validator =
            contract::validator(&spec, "get", "/v1/messages/{id}/history", 200).unwrap();
        contract::problems(&validator, body)
    };
    let version = json!({"version": 1, "bodyMd": "x", "changedBy": "a", "recordedAt": "b"});
    let whole = json!({"messageId": "m", "versions": [version]});
    assert_eq!(found(&whole), Vec::<String>::new());
    let mut extra = whole.clone();
    extra["versions"][0]["secret"] = json!(1);
    assert!(
        found(&extra).iter().any(|p| p.contains("secret")),
        "{:?}",
        found(&extra)
    );
    let mut missing = whole.clone();
    missing.as_object_mut().unwrap().remove("messageId");
    assert!(found(&missing).iter().any(|p| p.contains("messageId")));
    // The published document is not closed: a new field breaks no client.
    let open = contract::validator(&contract::SPEC, "get", "/v1/me/email-change", 200).unwrap();
    assert!(
        contract::problems(
            &open,
            &json!({"email": "a@b.test", "expiresAt": "2026-01-01T00:00:00Z", "more": 1})
        )
        .is_empty()
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn input_that_does_not_fit_is_refused_in_the_problem_shape(pool: PgPool) {
    let env = Env::new(pool).await;
    let cookie = env.owner.cookie.clone();
    let id = env.ws;
    // One path per shape the router has: one id, two, an id with a number, and a query.
    for (method, path, message) in [
        (
            "GET",
            "/v1/tickets/not-a-uuid".to_string(),
            "invalid path parameter `id`",
        ),
        (
            "GET",
            format!("/v1/workspaces/{id}/doc-templates/nope"),
            "invalid path parameter `templateId`",
        ),
        (
            "GET",
            format!("/v1/docs/{id}/versions/x"),
            "invalid path parameter `versionNo`",
        ),
        (
            "GET",
            format!("/v1/workspaces/{id}/views"),
            "the query parameter `targetKind` is required",
        ),
        (
            "GET",
            format!("/v1/workspaces/{id}/views?targetKind=TEAM&teamId=nope"),
            "invalid query parameter `teamId`",
        ),
        (
            "GET",
            format!("/v1/docs/{id}/ticket-source"),
            "the query parameter `projectId` is required",
        ),
        (
            "DELETE",
            format!("/v1/projects/{id}/workflow/states/{id}"),
            "the query parameter `expectedWorkflowVersion` is required",
        ),
    ] {
        let reply = crate::common::call(&env.app, method, &path, Some(&cookie), None).await;
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{path}: {}",
            reply.body
        );
        assert_eq!(
            reply.header("content-type"),
            Some("application/json"),
            "{path}"
        );
        assert_eq!(
            reply.body,
            json!({"code": "validation", "message": message}),
            "{path}"
        );
    }
}

/// An operation that asks for a query parameter refuses a request without it, so the refusal is described.
#[test]
fn an_operation_with_a_required_query_parameter_describes_its_refusal() {
    let mut silent = Vec::new();
    for (path, item) in contract::SPEC["paths"].as_object().unwrap() {
        for (verb, operation) in item.as_object().unwrap() {
            let asks = operation["parameters"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|one| one["in"] == "query" && one["required"] == true)
            });
            if asks && operation["responses"].get("400").is_none() {
                silent.push(format!("{verb} {path}"));
            }
        }
    }
    assert!(silent.is_empty(), "describe the 400 of: {silent:#?}");
}

/// The lookup of people without `kind`: a person has no excerpt and no archived mark. The answer is held against
/// openapi.json by the call itself.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_directory_lookup_answers_as_described(pool: PgPool) {
    let env = Env::new(pool).await;
    env.person("found", "MEMBER").await;
    let path = format!("/v1/workspaces/{}/search?types=person", env.ws);
    let reply = env.call(&env.owner, "GET", &path, None).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    let people = reply.body["results"].as_array().unwrap();
    assert!(!people.is_empty(), "{}", reply.body);
    assert_eq!(people[0]["type"], "person");
}

#[test]
fn every_route_is_described_in_openapi_and_the_other_way_round() {
    let openapi: Value = serde_json::from_str(include_str!("../../../api/openapi.json")).unwrap();
    let paths = openapi["paths"].as_object().unwrap();
    // Every area of the router lists its routes next to its handlers, so read all of its sources.
    let mut sources = Vec::new();
    collect_sources(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../crates/http-api/src"),
        &mut sources,
    );
    let mut routes: std::collections::BTreeSet<String> = Default::default();
    // `ops.rs` is the operator listener (PFI-268): a port of its own that is never published, not part of this API.
    for source in sources
        .iter()
        .filter(|source| !source.contains("pub fn ops_router("))
    {
        for chunk in source.split(".route(").skip(1) {
            let path = chunk.split('"').nth(1).unwrap().to_owned();
            // A route ends at the next `.route(`; its methods are the verbs in it.
            // The last route of a table ends where its function does.
            let call = chunk.split("\n}").next().unwrap();
            for verb in ["get", "post", "put", "patch", "delete"] {
                let marker = format!("{verb}(");
                let mut rest = call;
                while let Some(at) = rest.find(&marker) {
                    // A verb is a call of its own, not the tail of another name (`mcp_get(`).
                    let own = rest[..at]
                        .chars()
                        .next_back()
                        .is_none_or(|before| !(before.is_alphanumeric() || before == '_'));
                    if own {
                        routes.insert(format!("{} {}", verb.to_uppercase(), path));
                    }
                    rest = &rest[at + marker.len()..];
                }
            }
        }
    }
    assert!(routes.len() > 150, "the route tables were not found");
    let mut documented: std::collections::BTreeSet<String> = Default::default();
    for (path, item) in paths {
        for verb in ["get", "post", "put", "patch", "delete"] {
            if item.get(verb).is_some() {
                documented.insert(format!("{} {}", verb.to_uppercase(), path));
            }
        }
    }
    // Older routes that were never described. The list may shrink; it must not grow.
    // Every route is described. If an older route must be left out, name it here; the list may shrink and must not grow.
    let undocumented_before_p62: std::collections::BTreeSet<&str> =
        std::collections::BTreeSet::new();
    let missing: Vec<&String> = routes
        .iter()
        .filter(|r| !documented.contains(*r) && !undocumented_before_p62.contains(r.as_str()))
        .collect();
    assert!(
        missing.is_empty(),
        "routes without an OpenAPI entry: {missing:#?}"
    );
    let stale: Vec<&String> = documented.iter().filter(|d| !routes.contains(*d)).collect();
    assert!(
        stale.is_empty(),
        "OpenAPI entries without a route: {stale:#?}"
    );
}

fn collect_sources(dir: &std::path::Path, into: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_sources(&path, into);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            into.push(std::fs::read_to_string(&path).unwrap());
        }
    }
}
