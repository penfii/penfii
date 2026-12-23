//! A JSON write of a signed-in person refuses a field it does not know, by name, and writes nothing (PFI-223). Before,
//! a misspelt field was dropped and the answer said the write worked. The list of writes is read from `openapi.json`, so
//! a new one is held to the rule without anyone remembering it.
//!
//! The routes a person uses before signing in, OAuth and dynamic client registration stay lenient (RFC 6749 3.2 and
//! RFC 7591 2 ask them to ignore what they do not know).

use std::collections::BTreeSet;

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{CALLBACK, CLIENT, Env, VERIFIER, api, form, get_code, rest, setup};

/// JSON writes the rule does not cover: those that need no sign-in (the session, where there is one, is optional), the
/// OAuth consent decision, and incoming webhooks (strict already, and no session either).
const NOT_COVERED: [&str; 9] = [
    "/v1/session/login",
    "/v1/auth/password-reset/request",
    "/v1/auth/password-reset/confirm",
    "/v1/auth/email-change/confirm",
    "/v1/invitations/accept",
    "/v1/invitations/preview",
    "/v1/auth/{provider}/start",
    "/v1/oauth/requests/{id}/decision",
    "/v1/hooks/{token}",
];

/// Every `(method, path template, request schema)` under `/v1` that declares a JSON body and needs a sign-in.
fn writes() -> Vec<(String, String, Value)> {
    let document: Value = serde_json::from_str(include_str!("../../api/openapi.json")).unwrap();
    let mut found = Vec::new();
    for (path, item) in document["paths"].as_object().unwrap() {
        if !path.starts_with("/v1/") || NOT_COVERED.contains(&path.as_str()) {
            continue;
        }
        for (method, operation) in item.as_object().unwrap() {
            let schema = &operation["requestBody"]["content"]["application/json"]["schema"];
            if !schema.is_null() {
                let mut resolved = schema;
                while let Some(reference) = resolved["$ref"].as_str() {
                    resolved = document.pointer(reference.trim_start_matches('#')).unwrap();
                }
                found.push((method.to_uppercase(), path.clone(), resolved.clone()));
            }
        }
    }
    found
}

/// The template with something in each place: an id that names nothing, or a word.
fn concrete(template: &str) -> String {
    template
        .split('/')
        .map(|part| match part.strip_prefix('{') {
            Some(name) if name.ends_with("No}") => "1".into(),
            Some(name) if name.ends_with("id}") || name.ends_with("Id}") => {
                Uuid::new_v4().to_string()
            }
            Some(_) => "x".into(),
            None => part.into(),
        })
        .collect::<Vec<_>>()
        .join("/")
}

async fn write(env: &Env, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let reply = rest(
        env,
        method,
        path,
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(body),
    )
    .await;
    (reply.status, reply.body)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_signed_in_json_write_refuses_an_unknown_field_by_name(pool: PgPool) {
    let env = setup(pool).await;
    let writes = writes();
    assert!(writes.len() > 120, "{}", writes.len());
    let mut wrong = Vec::new();
    for (method, template, schema) in &writes {
        let (status, body) = write(&env, method, &concrete(template), json!({"zzz": 1})).await;
        let message = body["message"].as_str().unwrap_or("");
        if status != StatusCode::BAD_REQUEST
            || body["code"] != "validation"
            || !message.contains("zzz")
        {
            wrong.push(format!("{method} {template}: {status} {body}"));
        }
        // serde names the fields it would have taken: they are the ones the description names.
        if let Some((_, expected)) = message.split_once(", expected ") {
            let expected = expected.split(" at line ").next().unwrap();
            let server: BTreeSet<&str> = expected.split('`').skip(1).step_by(2).collect();
            let described: BTreeSet<&str> = schema["properties"]
                .as_object()
                .map(|fields| fields.keys().map(String::as_str).collect())
                .unwrap_or_default();
            if server != described {
                wrong.push(format!("{method} {template}: server takes {server:?}, openapi.json describes {described:?}"));
            }
        }
        if schema["additionalProperties"] != false {
            wrong.push(format!(
                "{method} {template}: openapi.json does not say additionalProperties: false"
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {}:\n{}",
        wrong.len(),
        writes.len(),
        wrong.join("\n")
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_misspelt_field_writes_nothing(pool: PgPool) {
    let env = setup(pool).await;
    let workspace = env.workspace_id;
    let (status, project) = write(
        &env,
        "POST",
        &format!("/v1/workspaces/{workspace}/projects"),
        json!({"name": "Typos", "teamIds": []}),
    )
    .await;
    assert!(status.is_success(), "{project}");
    let project = project["id"].as_str().unwrap();
    let tickets = format!("/v1/projects/{project}/tickets");
    let (status, ticket) = write(&env, "POST", &tickets, json!({"title": "Kept"})).await;
    assert!(status.is_success(), "{ticket}");
    let ticket_path = format!("/v1/tickets/{}", ticket["id"].as_str().unwrap());
    let (status, channel) = write(
        &env,
        "POST",
        &format!("/v1/workspaces/{workspace}/channels"),
        json!({"name": "typos", "visibility": "PUBLIC"}),
    )
    .await;
    assert!(status.is_success(), "{channel}");
    let messages = format!(
        "/v1/conversations/{}/messages",
        channel["id"].as_str().unwrap()
    );

    let bulk = format!("/v1/workspaces/{workspace}/tickets/bulk");
    let validate = format!("/v1/projects/{project}/workflow/validate");
    let workflow = format!("/v1/projects/{project}/workflow/draft");
    let preferences = "/v1/me/notification-preferences".to_string();
    let status = ticket["statusId"].clone();
    let transition = |extra: Value, rules: Value| {
        let mut transition = json!({"name": "Start", "toStatusId": status, "rules": rules});
        transition
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        json!({"baseVersion": 1, "mode": "OPEN", "transitions": [transition]})
    };
    let validated = |extra: Value, rules: Value| {
        let mut body = transition(extra, rules);
        body.as_object_mut().unwrap().remove("baseVersion");
        body
    };
    let drafts = || async {
        sqlx::query_as::<_, (i64, i64)>(
            "SELECT (SELECT count(*) FROM penfii.workflow_drafts),
                    (SELECT count(*) FROM penfii.notification_preferences)",
        )
        .fetch_one(&env.pool)
        .await
        .unwrap()
    };
    let drafts_before = drafts().await;
    let count = || async {
        sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT (SELECT count(*) FROM penfii.tickets), (SELECT count(*) FROM penfii.messages),
                    (SELECT count(*) FROM penfii.ticket_comments), (SELECT sum(revision_no)::bigint FROM penfii.tickets)",
        )
        .fetch_one(&env.pool)
        .await
        .unwrap()
    };
    let before = count().await;
    for (method, path, body, field) in [
        (
            "POST",
            tickets.clone(),
            json!({"title": "Lost", "descriptionMD": "text"}),
            "descriptionMD",
        ),
        // A field of an object inside the body is named too.
        (
            "POST",
            tickets.clone(),
            json!({"title": "Lost", "schedule": {"plannedStartAtt": "2026-01-01T00:00:00Z"}}),
            "plannedStartAtt",
        ),
        (
            "PATCH",
            ticket_path.clone(),
            json!({"expectedRevision": 1, "title": "Lost", "priorty": "HIGH"}),
            "priorty",
        ),
        (
            "POST",
            format!("{ticket_path}/comments"),
            json!({"bodyMd": "lost", "fileids": []}),
            "fileids",
        ),
        (
            "POST",
            messages.clone(),
            json!({"bodyMd": "lost", "threadID": null}),
            "threadID",
        ),
        // A field a neighbouring route takes is not one this route takes.
        (
            "PUT",
            format!("/v1/workspaces/{workspace}/favorites"),
            json!({"kind": "TICKET", "targetId": ticket["id"], "note": "keep"}),
            "note",
        ),
        // Objects inside lists and inside objects the body holds.
        (
            "PUT",
            workflow.clone(),
            transition(json!({"fromStatus": null}), json!([])),
            "fromStatus",
        ),
        (
            "PUT",
            workflow.clone(),
            transition(json!({}), json!([{"kind": "ASSIGNEE", "userIds": []}])),
            "userIds",
        ),
        (
            "POST",
            validate.clone(),
            validated(json!({"typeId": []}), json!([])),
            "typeId",
        ),
        (
            "POST",
            validate.clone(),
            validated(
                json!({}),
                json!([{"kind": "NO_OPEN_BLOCKERS", "negate": true}]),
            ),
            "negate",
        ),
        (
            "POST",
            bulk.clone(),
            json!({"ticketIds": [ticket["id"]], "change": {"type": "ARCHIVE", "onlyFinshed": true}}),
            "onlyFinshed",
        ),
        (
            "POST",
            bulk.clone(),
            json!({"ticketIds": [ticket["id"]], "change": {"type": "TRASH", "statusId": null}}),
            "statusId",
        ),
        (
            "PUT",
            preferences.clone(),
            json!({"level": "ALL", "external": {}, "expectedVersion": 0, "dnd": {"enabled": false, "snoozedUntil": null}}),
            "snoozedUntil",
        ),
        (
            "PUT",
            preferences.clone(),
            json!({"level": "ALL", "external": {}, "expectedVersion": 0, "dnd": {"enabled": true, "schedule": {"days": [0], "start": "22:00", "end": "07:00", "timeZone": "Asia/Seoul", "zone": "x"}}}),
            "zone",
        ),
    ] {
        let (status, refused) = write(&env, method, &path, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {refused}");
        assert!(
            refused["message"].as_str().unwrap().contains(field),
            "{refused}"
        );
    }
    assert_eq!(count().await, before);
    assert_eq!(drafts().await, drafts_before);
}

/// RFC 6749 3.2 and RFC 7591 2: a parameter the server does not know is ignored.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn client_registration_and_token_requests_ignore_an_unknown_parameter(pool: PgPool) {
    let env = setup(pool).await;
    let registered = api(
        &env.app,
        "POST",
        "/oauth/register",
        None,
        Some(
            json!({"client_name": "Dyn", "redirect_uris": ["http://127.0.0.1:1234/cb"],
                    "token_endpoint_auth_method": "none", "zzz": 1}),
        ),
    )
    .await;
    assert_eq!(
        registered.status,
        StatusCode::CREATED,
        "{:?}",
        registered.body
    );

    let code = get_code(
        &env,
        &env.owner_cookie,
        "workspace:read",
        &["workspace:read"],
    )
    .await;
    let token = form(
        &env.app,
        "/oauth/token",
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", CALLBACK),
            ("client_id", CLIENT),
            ("code_verifier", VERIFIER),
            ("zzz", "1"),
        ],
    )
    .await;
    assert_eq!(token.status, StatusCode::OK, "{:?}", token.body);
}
