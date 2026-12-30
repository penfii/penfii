//! Parity batch 4 (pin order, workflow draft, webhook revoke): the tool and the web route, called the same way,
//! leave the same rows and refuse the same people. Pins are shared state of a Project, a workflow draft is the
//! author's own, and a webhook revoke is the one recent-sign-in route that MCP may call (Destructive).

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::Request;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::Reply;
use crate::mcp_oauth::{Env, add_member, error_code, modern_call, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    conversation:read conversation:write admin:read";

/// The error code of a refused route call in the tools' vocabulary.
fn route_code(reply: &Reply) -> String {
    assert!(!reply.status.is_success(), "{:?}", reply.body);
    match reply.body["code"].as_str().unwrap_or_default() {
        "validation" => "invalid_arguments".to_string(),
        other => other.to_string(),
    }
}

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

async fn grant(env: &Env, project: &str, user: uuid::Uuid, role: &str) {
    let put = rest(
        env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{user}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": role})),
    )
    .await;
    assert!(put.status.is_success(), "{:?}", put.body);
}

fn titles(pins: &Value) -> Vec<String> {
    pins["pins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["title"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn pins_are_ordered_by_tool_as_by_route(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (a, b) = (
        new_project(&env, "Pins route").await,
        new_project(&env, "Pins tool").await,
    );
    let mut ids: Vec<Vec<String>> = Vec::new();
    for project in [&a, &b] {
        let mut made = Vec::new();
        for name in ["one", "two", "three"] {
            let pins = mcp_ok(&env, &owner, "project_pin_add", json!({"projectId": project, "url": format!("https://example.test/{name}"), "title": name})).await;
            made.push(
                pins["pins"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|p| p["title"] == name)
                    .unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            );
        }
        ids.push(made);
    }
    // Move the last pin to the front, then the first to the end: the same two moves on both.
    let route = rest(
        &env,
        "POST",
        &format!("/v1/projects/{a}/pins/order"),
        &env.owner_cookie,
        None,
        Some(json!({"pinId": ids[0][2], "beforePinId": ids[0][0]})),
    )
    .await;
    assert!(route.status.is_success(), "{:?}", route.body);
    let tool = mcp_ok(
        &env,
        &owner,
        "project_pin_order",
        json!({"projectId": b, "pinId": ids[1][2], "beforePinId": ids[1][0]}),
    )
    .await;
    assert_eq!(titles(&tool), titles(&route.body));
    assert_eq!(titles(&tool), ["three", "one", "two"]);
    assert_eq!(tool["canManage"], route.body["canManage"]);
    let route = rest(
        &env,
        "POST",
        &format!("/v1/projects/{a}/pins/order"),
        &env.owner_cookie,
        None,
        Some(json!({"pinId": ids[0][2]})),
    )
    .await;
    let tool = mcp_ok(
        &env,
        &owner,
        "project_pin_order",
        json!({"projectId": b, "pinId": ids[1][2]}),
    )
    .await;
    assert_eq!(titles(&tool), titles(&route.body));
    assert_eq!(
        titles(&tool),
        ["one", "two", "three"],
        "no beforePinId puts it last"
    );
    // The listing shows the same order; moving a pin where it is changes nothing.
    let listed = mcp_ok(&env, &owner, "project_pins_list", json!({"projectId": b})).await;
    assert_eq!(titles(&listed), titles(&tool));
    let same = mcp_ok(
        &env,
        &owner,
        "project_pin_order",
        json!({"projectId": b, "pinId": ids[1][2]}),
    )
    .await;
    assert_eq!(titles(&same), titles(&tool));

    // Refusals equal the route's: a pin that is not in the Project, before itself, and a person who may not order pins.
    for (body, args, what) in [
        (
            json!({"pinId": ids[1][0]}),
            json!({"projectId": a, "pinId": ids[1][0]}),
            "a pin of another Project",
        ),
        (
            json!({"pinId": ids[0][0], "beforePinId": ids[0][0]}),
            json!({"projectId": a, "pinId": ids[0][0], "beforePinId": ids[0][0]}),
            "before itself",
        ),
        (
            json!({"pinId": ids[0][0], "beforePinId": uuid::Uuid::new_v4()}),
            json!({"projectId": a, "pinId": ids[0][0], "beforePinId": uuid::Uuid::new_v4()}),
            "before an unknown pin",
        ),
    ] {
        let route = rest(
            &env,
            "POST",
            &format!("/v1/projects/{a}/pins/order"),
            &env.owner_cookie,
            None,
            Some(body),
        )
        .await;
        assert_eq!(
            mcp_err(&env, &owner, "project_pin_order", args).await,
            route_code(&route),
            "{what}"
        );
    }
    let viewer_cookie = add_member(&env, "viewer@penfii.test", "MEMBER").await;
    let viewer_id = user_id(&env, "viewer@penfii.test").await;
    grant(&env, &a, viewer_id, "VIEWER").await;
    let viewer = token_for(&env, &viewer_cookie, SCOPES).await;
    let route = rest(
        &env,
        "POST",
        &format!("/v1/projects/{a}/pins/order"),
        &viewer_cookie,
        None,
        Some(json!({"pinId": ids[0][0]})),
    )
    .await;
    assert_eq!(route.status.as_u16(), 403);
    assert_eq!(
        mcp_err(
            &env,
            &viewer,
            "project_pin_order",
            json!({"projectId": a, "pinId": ids[0][0]})
        )
        .await,
        route_code(&route)
    );
    let after = mcp_ok(&env, &owner, "project_pins_list", json!({"projectId": a})).await;
    assert_eq!(
        titles(&after),
        ["one", "two", "three"],
        "refused calls move nothing"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_workflow_draft_is_saved_and_discarded_by_tool_as_by_route_and_stays_the_authors(
    pool: PgPool,
) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (a, b) = (
        new_project(&env, "Draft route").await,
        new_project(&env, "Draft tool").await,
    );
    let draft_for = |states: &Value| json!({"mode": "CONTROLLED", "transitions": [{"name": "Start work", "fromStatusId": states[0]["id"], "toStatusId": states[1]["id"], "rules": []}]});
    let workflow = |project: String| {
        let (env, owner) = (&env, owner.clone());
        async move {
            mcp_ok(
                env,
                &owner,
                "project_workflow",
                json!({"projectId": project}),
            )
            .await
        }
    };
    for project in [&a, &b] {
        assert_eq!(workflow(project.clone()).await["draft"], Value::Null);
    }
    let (wa, wb) = (workflow(a.clone()).await, workflow(b.clone()).await);
    let (states_a, states_b) = (wa["states"].clone(), wb["states"].clone());
    let route = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{a}/workflow/draft"),
        &env.owner_cookie,
        None,
        {
            let mut body = draft_for(&states_a);
            body["baseVersion"] = wa["version"].clone();
            Some(body)
        },
    )
    .await;
    assert!(route.status.is_success(), "{:?}", route.body);
    let mut args = draft_for(&states_b);
    args["projectId"] = json!(b);
    args["baseVersion"] = wb["version"].clone();
    let tool = mcp_ok(&env, &owner, "workflow_draft_save", args.clone()).await;
    assert_eq!(tool["baseVersion"], route.body["baseVersion"]);
    assert_eq!(tool["body"]["mode"], route.body["body"]["mode"]);
    assert_eq!(tool["body"]["transitions"].as_array().unwrap().len(), 1);
    assert_eq!(
        tool["body"]["transitions"][0]["name"],
        route.body["body"]["transitions"][0]["name"]
    );
    // The workflow itself did not move, and the author reads the draft back with project_workflow (as the route does).
    let after = workflow(b.clone()).await;
    assert_eq!(after["version"], wb["version"]);
    assert_eq!(after["mode"], wb["mode"]);
    assert_eq!(after["draft"]["body"], tool["body"]);
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workflow_drafts WHERE project_id = ANY($1) AND author_id = $2",
    )
    .bind(vec![a.parse::<uuid::Uuid>().unwrap(), b.parse().unwrap()])
    .bind(env.owner_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(rows, 2);
    // Saving again replaces the draft: one row, new content.
    args["mode"] = json!("FLEXIBLE");
    let replaced = mcp_ok(&env, &owner, "workflow_draft_save", args.clone()).await;
    assert_eq!(replaced["body"]["mode"], "FLEXIBLE");
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.workflow_drafts WHERE project_id = $1")
            .bind(b.parse::<uuid::Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(rows, 1);

    // Private: another Project admin has no draft of their own, and their save does not touch this one.
    let second_cookie = add_member(&env, "admin2@penfii.test", "MEMBER").await;
    let second_id = user_id(&env, "admin2@penfii.test").await;
    grant(&env, &b, second_id, "ADMIN").await;
    let second = token_for(&env, &second_cookie, SCOPES).await;
    assert_eq!(
        mcp_ok(&env, &second, "project_workflow", json!({"projectId": b})).await["draft"],
        Value::Null
    );
    mcp_ok(
        &env,
        &second,
        "workflow_draft_discard",
        json!({"projectId": b}),
    )
    .await;
    assert_eq!(
        workflow(b.clone()).await["draft"]["body"]["mode"],
        "FLEXIBLE",
        "discarding yours leaves the author's draft"
    );

    // A person who is not a Project admin is refused as the route refuses them.
    let editor_cookie = add_member(&env, "editor@penfii.test", "MEMBER").await;
    let editor_id = user_id(&env, "editor@penfii.test").await;
    grant(&env, &b, editor_id, "EDITOR").await;
    let editor = token_for(&env, &editor_cookie, SCOPES).await;
    let refused = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{b}/workflow/draft"),
        &editor_cookie,
        None,
        Some(json!({"baseVersion": 1, "mode": "FLEXIBLE", "transitions": []})),
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &editor,
            "workflow_draft_save",
            json!({"projectId": b, "baseVersion": 1, "mode": "FLEXIBLE", "transitions": []})
        )
        .await,
        route_code(&refused)
    );
    let refused = rest(
        &env,
        "DELETE",
        &format!("/v1/projects/{b}/workflow/draft"),
        &editor_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &editor,
            "workflow_draft_discard",
            json!({"projectId": b})
        )
        .await,
        route_code(&refused)
    );
    // A malformed definition is refused like the route (unknown field, wrong mode), and nothing is stored.
    let bad = rest(&env, "PUT", &format!("/v1/projects/{a}/workflow/draft"), &env.owner_cookie, None, Some(json!({"baseVersion": 1, "mode": "FLEXIBLE", "transitions": [{"name": "x", "toStatusId": states_a[1]["id"], "bogus": 1}]}))).await;
    assert_eq!(
        mcp_err(&env, &owner, "workflow_draft_save", json!({"projectId": b, "baseVersion": 1, "mode": "FLEXIBLE", "transitions": [{"name": "x", "toStatusId": states_b[1]["id"], "bogus": 1}]})).await,
        route_code(&bad)
    );
    assert_eq!(
        workflow(b.clone()).await["draft"]["body"]["mode"],
        "FLEXIBLE"
    );

    // Discard: route on one Project, tool on the other; again is not an error.
    let gone = rest(
        &env,
        "DELETE",
        &format!("/v1/projects/{a}/workflow/draft"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(gone.status.as_u16(), 204);
    let discarded = mcp_ok(
        &env,
        &owner,
        "workflow_draft_discard",
        json!({"projectId": b}),
    )
    .await;
    assert_eq!(discarded["discarded"], true);
    mcp_ok(
        &env,
        &owner,
        "workflow_draft_discard",
        json!({"projectId": b}),
    )
    .await;
    for project in [&a, &b] {
        assert_eq!(workflow(project.clone()).await["draft"], Value::Null);
    }
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workflow_drafts WHERE project_id = ANY($1)",
    )
    .bind(vec![a.parse::<uuid::Uuid>().unwrap(), b.parse().unwrap()])
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(rows, 0);
}

async fn post_hook(env: &Env, secret: &str) -> Reply {
    let mut request = Request::builder()
        .method("POST")
        .uri(format!("/v1/hooks/{secret}"))
        .header("content-type", "application/json")
        .body(Body::from(json!({"text": "hello"}).to_string()))
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 9))));
    crate::common::send(&env.app, request).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn revoking_a_webhook_by_tool_is_the_route_without_a_secret_and_needs_the_destructive_policy(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let ws = env.workspace_id;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let channel = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "hooks", "visibility": "PUBLIC"})),
    )
    .await;
    let channel_id = channel.body["id"].as_str().unwrap().to_string();
    let mut hooks = Vec::new();
    for name in ["by route", "by tool"] {
        let created = rest(
            &env,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            &env.owner_cookie,
            None,
            Some(json!({"name": name, "authMode": "URL_SECRET", "displayName": "Bot"})),
        )
        .await;
        assert_eq!(created.status.as_u16(), 201, "{:?}", created.body);
        hooks.push((
            created.body["webhook"]["id"].as_str().unwrap().to_string(),
            created.body["secret"].as_str().unwrap().to_string(),
        ));
    }
    for (_, secret) in &hooks {
        assert_eq!(
            post_hook(&env, secret).await.status.as_u16(),
            201,
            "a live webhook posts"
        );
    }

    // Refusals first: a member of the channel who does not manage webhooks, the standard policy, a token without the scope.
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let route = rest(
        &env,
        "POST",
        &format!("/v1/webhooks/{}/revoke", hooks[1].0),
        &member_cookie,
        None,
        None,
    )
    .await;
    assert!(!route.status.is_success());
    assert_eq!(
        mcp_err(
            &env,
            &member,
            "webhook_revoke",
            json!({"webhookId": hooks[1].0})
        )
        .await,
        route_code(&route)
    );
    set_policy(&env, true, false, false).await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "webhook_revoke",
            json!({"webhookId": hooks[1].0})
        )
        .await,
        "policy_denied"
    );
    set_policy(&env, true, true, true).await;
    assert_eq!(
        post_hook(&env, &hooks[1].1).await.status.as_u16(),
        201,
        "refused calls revoke nothing"
    );

    let by_route = rest(
        &env,
        "POST",
        &format!("/v1/webhooks/{}/revoke", hooks[0].0),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(by_route.status.is_success(), "{:?}", by_route.body);
    let by_tool = mcp_ok(
        &env,
        &owner,
        "webhook_revoke",
        json!({"webhookId": hooks[1].0}),
    )
    .await;
    assert_eq!(by_tool["revoked"], true);
    for field in ["revoked", "authMode", "channelId", "rotatedAt"] {
        assert_eq!(by_tool[field], by_route.body[field], "{field}");
    }
    assert!(
        !by_tool.to_string().contains(&hooks[1].1),
        "no secret in the answer"
    );
    // Both stop posting, the same way; the audit row is the same business action.
    let (stopped_route, stopped_tool) = (
        post_hook(&env, &hooks[0].1).await,
        post_hook(&env, &hooks[1].1).await,
    );
    assert!(!stopped_route.status.is_success());
    assert_eq!(stopped_route.status, stopped_tool.status);
    let audit = |id: String| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, String>("SELECT action_code || ':' || outcome_code || ':' || actor_user_id::text || ':' || target_kind FROM penfii.audit_entries WHERE target_id = $1 AND action_code = 'webhook.revoked'")
                .bind(id.parse::<uuid::Uuid>().unwrap()).fetch_all(&pool).await.unwrap()
        }
    };
    assert_eq!(
        audit(hooks[0].0.clone()).await,
        audit(hooks[1].0.clone()).await
    );
    assert_eq!(audit(hooks[1].0.clone()).await.len(), 1);
    let logged: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'mcp.webhook_revoke' AND outcome_code = 'OK'").fetch_one(&env.pool).await.unwrap();
    assert_eq!(
        logged, 1,
        "the Destructive call is audited as a tool call too"
    );
    // A second call returns the webhook as it is and adds no audit row.
    let again = mcp_ok(
        &env,
        &owner,
        "webhook_revoke",
        json!({"webhookId": hooks[1].0}),
    )
    .await;
    assert_eq!(again, by_tool);
    assert_eq!(audit(hooks[1].0.clone()).await.len(), 1);
    // The listing shows it revoked, and no secret anywhere.
    let listed = mcp_ok(
        &env,
        &owner,
        "webhook_list",
        json!({"channelId": channel_id}),
    )
    .await;
    assert!(
        listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|w| w["revoked"] == true)
    );
    // The scope: conversation:write.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read admin:read").await;
    let denied = modern_call(
        &env.app,
        &reader,
        "webhook_revoke",
        json!({"webhookId": hooks[1].0}),
    )
    .await;
    assert_eq!(error_code(&denied), "insufficient_scope");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_draft_with_a_mode_the_contract_does_not_know_is_refused_and_a_stored_one_can_be_mended(
    pool: PgPool,
) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Draft mode").await;
    let path = format!("/v1/projects/{project}/workflow/draft");
    let body = |mode: &str| json!({"baseVersion": 1, "mode": mode, "transitions": []});
    let read = || async {
        mcp_ok(
            &env,
            &owner,
            "project_workflow",
            json!({"projectId": project}),
        )
        .await["draft"]
            .clone()
    };

    let route = rest(
        &env,
        "PUT",
        &path,
        &env.owner_cookie,
        None,
        Some(body("AAA")),
    )
    .await;
    assert_eq!(route_code(&route), "invalid_mode");
    let mut args = body("AAA");
    args["projectId"] = json!(project);
    // The tool's input schema refuses it before the draft is looked at.
    assert_eq!(
        mcp_err(&env, &owner, "workflow_draft_save", args).await,
        "invalid_arguments"
    );
    assert_eq!(read().await, Value::Null, "nothing was stored");

    // One stored before the refusal still opens, and is mended by saving a known mode or discarded.
    let store_old = || async {
        sqlx::query(
            "INSERT INTO penfii.workflow_drafts(project_id,author_id,base_version,body)
             VALUES($1,$2,1,'{\"mode\":\"AAA\",\"transitions\":[]}')",
        )
        .bind(project.parse::<uuid::Uuid>().unwrap())
        .bind(env.owner_id)
        .execute(&env.pool)
        .await
        .unwrap()
    };
    store_old().await;
    assert_eq!(read().await["body"]["mode"], "AAA");
    let mended = rest(
        &env,
        "PUT",
        &path,
        &env.owner_cookie,
        None,
        Some(body("FLEXIBLE")),
    )
    .await;
    assert!(mended.status.is_success(), "{:?}", mended.body);
    assert_eq!(read().await["body"]["mode"], "FLEXIBLE");
    let discarded = rest(&env, "DELETE", &path, &env.owner_cookie, None, None).await;
    assert!(discarded.status.is_success(), "{:?}", discarded.body);
    store_old().await;
    let discarded = rest(&env, "DELETE", &path, &env.owner_cookie, None, None).await;
    assert!(discarded.status.is_success(), "{:?}", discarded.body);
    assert_eq!(read().await, Value::Null);
}
