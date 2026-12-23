//! `workspace_overview` stays small however large the Workspace is, and everything it leaves out can still be read
//! (PFI-224). The protocol details of the same ticket are here too.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, mcp, modern_call, modern_meta, rest, setup, structured, token_for,
};
use crate::mcp_support::mcp_err;

const SECTIONS: [&str; 4] = ["teams", "projects", "channels", "dms"];
const SCOPE: &str = "workspace:read";

async fn create(env: &Env, path: &str, body: Value) -> Value {
    let reply = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/{path}", env.workspace_id),
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(body),
    )
    .await;
    assert!(reply.status.is_success(), "{path}: {:?}", reply.body);
    reply.body
}

async fn user_id(pool: &PgPool, email: &str) -> String {
    sqlx::query_scalar::<_, Uuid>("SELECT id FROM penfii.users WHERE email=$1")
        .bind(email)
        .fetch_one(pool)
        .await
        .unwrap()
        .to_string()
}

async fn overview(env: &Env, token: &str, args: Value) -> (Value, usize) {
    let mut arguments = args;
    arguments["workspaceId"] = json!(env.workspace_id);
    let reply = modern_call(&env.app, token, "workspace_overview", arguments).await;
    assert_eq!(reply.body["result"]["isError"], false, "{:?}", reply.body);
    let bytes = reply.bytes.len();
    assert!(bytes <= 16 * 1024, "the response is {bytes} bytes");
    let text = reply.body["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        &serde_json::from_str::<Value>(text).unwrap(),
        structured(&reply)
    );
    (structured(&reply).clone(), bytes)
}

/// The overview as the person's own screens get it.
async fn everything(env: &Env, person: &str) -> Value {
    let space =
        penfii_core::organization::space(&env.pool, person.parse().unwrap(), env.workspace_id)
            .await
            .unwrap();
    serde_json::to_value(space).unwrap()
}

fn ids(list: &Value) -> Vec<String> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_overview_that_fits_is_the_whole_answer_as_before(pool: PgPool) {
    let env = setup(pool).await;
    add_member(&env, "mina@penfii.test", "MEMBER").await;
    let mina = user_id(&env.pool, "mina@penfii.test").await;
    create(
        &env,
        "teams",
        json!({"name": "Design", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    create(&env, "projects", json!({"name": "Launch", "teamIds": []})).await;
    create(
        &env,
        "channels",
        json!({"name": "general-talk", "visibility": "PUBLIC"}),
    )
    .await;
    create(&env, "dms", json!({"userIds": [env.owner_id, mina]})).await;
    let token = token_for(&env, &env.owner_cookie, SCOPE).await;

    let (answer, _) = overview(&env, &token, json!({})).await;

    assert_eq!(answer, everything(&env, &env.owner_id.to_string()).await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_large_overview_is_cut_says_so_and_can_be_read_to_the_end(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "mina@penfii.test", "MEMBER").await;
    let mina = user_id(&env.pool, "mina@penfii.test").await;
    for name in ["jun", "sora", "hana"] {
        add_member(&env, &format!("{name}@penfii.test"), "MEMBER").await;
    }
    let jun = user_id(&env.pool, "jun@penfii.test").await;
    let sora = user_id(&env.pool, "sora@penfii.test").await;
    let hana = user_id(&env.pool, "hana@penfii.test").await;
    for index in 0..12 {
        create(
            &env,
            "teams",
            json!({"name": format!("Team with a long descriptive name {index:03}"), "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
        )
        .await;
    }
    for index in 0..303 {
        create(&env, "projects", json!({"name": format!("Quarterly planning and delivery project {index:03}"), "teamIds": [], "ticketPrefix": format!("Q{index:03}")})).await;
    }
    for index in 0..613 {
        // Every third one is private: the member does not see those.
        let visibility = if index % 3 == 0 { "PRIVATE" } else { "PUBLIC" };
        create(&env, "channels", json!({"name": format!("announcements-and-discussion-{index:03}"), "visibility": visibility})).await;
    }
    for people in [
        vec![env.owner_id.to_string(), mina.clone()],
        vec![env.owner_id.to_string(), jun.clone()],
        vec![env.owner_id.to_string(), mina.clone(), jun, sora.clone()],
        vec![mina.clone(), hana],
        vec![mina.clone(), sora],
    ] {
        let creator = if people.contains(&env.owner_id.to_string()) {
            &env.owner_cookie
        } else {
            &member_cookie
        };
        let reply = rest(
            &env,
            "POST",
            &format!("/v1/workspaces/{}/dms", env.workspace_id),
            creator,
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"userIds": people})),
        )
        .await;
        assert!(reply.status.is_success(), "{:?}", reply.body);
    }

    let owner = token_for(&env, &env.owner_cookie, SCOPE).await;
    let member = token_for(&env, &member_cookie, SCOPE).await;
    let mut channels = Vec::new();
    for (person, token) in [(env.owner_id.to_string(), owner), (mina, member)] {
        let whole = everything(&env, &person).await;
        channels.push(ids(&whole["channels"]).len());
        let (first, bytes) = overview(&env, &token, json!({})).await;
        eprintln!(
            "large overview: {bytes} bytes, truncated {}",
            first["truncated"]
        );
        for cut in ["projects", "channels"] {
            assert_eq!(first["truncated"][cut], ids(&whole[cut]).len(), "{first}");
            assert!(first["notice"].as_str().unwrap().contains(cut), "{first}");
        }
        for section in SECTIONS {
            // No list is pushed out by a longer one.
            assert!(!ids(&first[section]).is_empty(), "{section}: {first}");
            let cut = !first["truncated"][section].is_null();
            assert_eq!(cut, !first["nextCursor"][section].is_null(), "{section}");
            // What the first answer showed, and then its cursor to the end.
            let mut read = ids(&first[section]);
            let mut cursor = first["nextCursor"][section].clone();
            while let Some(at) = cursor.as_str() {
                let (page, _) =
                    overview(&env, &token, json!({"section": section, "cursor": at})).await;
                for other in SECTIONS {
                    assert_eq!(page.get(other).is_some(), other == section, "{page}");
                }
                assert!(!ids(&page[section]).is_empty(), "{section} {at}");
                read.extend(ids(&page[section]));
                cursor = page["nextCursor"][section].clone();
            }
            let expected: BTreeSet<String> = ids(&whole[section]).into_iter().collect();
            assert_eq!(read.len(), expected.len(), "{section}: repeated or missing");
            assert_eq!(
                read.into_iter().collect::<BTreeSet<_>>(),
                expected,
                "{section}"
            );
        }
        // A list can also be asked for from its start.
        let (page, _) = overview(&env, &token, json!({"section": "dms"})).await;
        assert_eq!(
            ids(&page["dms"]).into_iter().collect::<BTreeSet<_>>(),
            ids(&whole["dms"]).into_iter().collect::<BTreeSet<_>>()
        );
        assert_eq!(
            mcp_err(
                &env,
                &token,
                "workspace_overview",
                json!({"workspaceId": env.workspace_id, "cursor": "3"})
            )
            .await,
            "invalid_arguments"
        );
        assert_eq!(
            mcp_err(
                &env,
                &token,
                "workspace_overview",
                json!({"workspaceId": env.workspace_id, "section": "teams", "cursor": "abc"})
            )
            .await,
            "invalid_arguments"
        );
    }
    assert!(
        channels[0] > channels[1],
        "the two people see different channels: {channels:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_protocol_names_every_version_it_accepts_and_refuses_a_cursor_it_never_gave(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPE).await;

    let unsupported = mcp(
        &env.app,
        Some(&token),
        &[("mcp-protocol-version", "1999-01-01")],
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
    )
    .await;
    assert_eq!(unsupported.body["error"]["code"], -32022);
    let supported = unsupported.body["error"]["data"]["supported"].clone();
    for version in supported.as_array().unwrap() {
        let accepted = mcp(
            &env.app,
            Some(&token),
            &[("mcp-protocol-version", "2025-11-25")],
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": version}}),
        )
        .await;
        assert!(
            accepted.body.get("error").is_none(),
            "{version}: {:?}",
            accepted.body
        );
    }
    for version in ["2025-06-18", "2025-03-26"] {
        assert!(
            supported.as_array().unwrap().contains(&json!(version)),
            "{supported}"
        );
    }

    let list = |cursor: Value| {
        let (app, token) = (env.app.clone(), token.clone());
        async move {
            mcp(
                &app,
                Some(&token),
                &[
                    ("mcp-protocol-version", "2026-07-28"),
                    ("mcp-method", "tools/list"),
                ],
                json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list",
                       "params": {"cursor": cursor, "_meta": modern_meta()}}),
            )
            .await
        }
    };
    let refused = list(json!("abc")).await;
    assert_eq!(refused.body["error"]["code"], -32602, "{:?}", refused.body);
    assert!(list(Value::Null).await.body["result"]["tools"].is_array());
}
