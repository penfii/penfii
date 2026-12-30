//! PFI-360: a channel can be renamed, and no channel takes a name its place already has.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::Reply;
use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, rest, setup, setup_with, token_for,
};
use crate::mcp_search::{engine_for, index_now};

async fn send(env: &Env, cookie: &str, method: &str, path: &str, body: Value) -> Reply {
    let key = Uuid::new_v4().to_string();
    rest(env, method, path, cookie, Some(&key), Some(body)).await
}

async fn create(env: &Env, cookie: &str, name: &str, visibility: &str) -> Reply {
    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": name, "visibility": visibility});
    send(env, cookie, "POST", &path, body).await
}

async fn channel(env: &Env, cookie: &str, name: &str, visibility: &str) -> Uuid {
    let reply = create(env, cookie, name, visibility).await;
    assert_eq!(reply.status, 201, "{name}: {}", reply.body);
    reply.body["id"].as_str().unwrap().parse().unwrap()
}

async fn patch(env: &Env, cookie: &str, channel: Uuid, body: Value) -> Reply {
    send(
        env,
        cookie,
        "PATCH",
        &format!("/v1/channels/{channel}"),
        body,
    )
    .await
}

fn taken(reply: &Reply) {
    assert_eq!(reply.status, 409, "{}", reply.body);
    assert_eq!(reply.body["code"], "channel_name_taken", "{}", reply.body);
}

async fn name_of(env: &Env, channel: Uuid) -> String {
    sqlx::query_scalar("SELECT name FROM penfii.channels WHERE id = $1")
        .bind(channel)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

async fn renames(env: &Env) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT data FROM penfii.audit_entries WHERE action_code = 'channel.renamed' ORDER BY occurred_at, id",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

/// The lock of the Workspace-wide names is held by somebody else while both requests are sent: one waits there, the
/// other behind it (at that lock or at one taken before it). A write that does not take the lock answers instead.
async fn together(
    env: &Env,
    first: impl Future<Output = Reply>,
    second: impl Future<Output = Reply>,
) -> (Reply, Reply) {
    let mut other = env.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('penfii.channel_name:' || $1::text || ':', 0))")
        .bind(env.workspace_id)
        .execute(&mut *other)
        .await
        .unwrap();
    let both = async { tokio::join!(first, second) };
    tokio::pin!(both);
    let waiting = async {
        loop {
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if blocked == 2 {
                break;
            }
        }
    };
    tokio::select! {
        () = waiting => {}
        _ = &mut both => panic!("a name was written without the lock of the names"),
    }
    other.commit().await.unwrap();
    both.await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn of_two_at_once_only_one_takes_a_name(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let (a, b) = together(
        &env,
        create(&env, &owner, "incidents", "PUBLIC"),
        create(&env, &owner, "Incidents", "PUBLIC"),
    )
    .await;
    let (won, lost) = if a.status == 201 { (a, b) } else { (b, a) };
    assert_eq!(won.status, 201, "{}", won.body);
    taken(&lost);

    let one = channel(&env, &owner, "one", "PUBLIC").await;
    let two = channel(&env, &owner, "two", "PUBLIC").await;
    let (a, b) = together(
        &env,
        patch(&env, &owner, one, json!({"name": "three"})),
        patch(&env, &owner, two, json!({"name": "three"})),
    )
    .await;
    let (won, lost) = if a.status == 200 { (a, b) } else { (b, a) };
    assert_eq!(won.status, 200, "{}", won.body);
    taken(&lost);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_name_is_compared_as_read_and_only_against_channels_the_person_may_know(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    // A Workspace admin changes Workspace-wide public channels, and reads no private channel they are not in.
    let member = add_member(&env, "mina@penfii.test", "ADMIN").await;
    let plain = add_member(&env, "noor@penfii.test", "MEMBER").await;
    channel(&env, &owner, "Pay ments", "PUBLIC").await;
    channel(&env, &owner, "\u{acb0}\u{c81c}", "PUBLIC").await; // composed Hangul
    taken(&create(&env, &member, "  pay   MENTS ", "PUBLIC").await);
    // The same word decomposed, as macOS types it.
    taken(
        &create(
            &env,
            &member,
            "\u{1100}\u{1167}\u{11af}\u{110c}\u{1166}",
            "PUBLIC",
        )
        .await,
    );

    // A private channel the member is not in: its name is free for them, and nothing tells that it exists.
    channel(&env, &owner, "secret", "PRIVATE").await;
    let theirs = channel(&env, &member, "open", "PUBLIC").await;
    let reply = patch(&env, &member, theirs, json!({"name": "secret"})).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(reply.body["name"], "secret");
    // Who can read the private one is refused, for another channel.
    taken(&create(&env, &owner, "Secret", "PUBLIC").await);

    // Without the right to change the channel there is no rename.
    let kept = channel(&env, &owner, "kept", "PUBLIC").await;
    let reply = patch(&env, &plain, kept, json!({"name": "mine"})).await;
    assert_eq!(reply.status, 403, "{}", reply.body);
    assert_eq!(name_of(&env, kept).await, "kept");

    // What was read is what may be replaced.
    let reply = patch(
        &env,
        &owner,
        kept,
        json!({"name": "new", "expected": {"name": "older"}}),
    )
    .await;
    assert_eq!(reply.status, 409, "{}", reply.body);
    assert_eq!(reply.body["code"], "version_conflict");
    assert!(
        renames(&env).await.len() == 1,
        "a refused write leaves no record"
    );
    let reply = patch(
        &env,
        &owner,
        kept,
        json!({"name": " new ", "expected": {"name": "kept"}}),
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(name_of(&env, kept).await, "new");
    let listed = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{}/space", env.workspace_id),
        &member,
        None,
        None,
    )
    .await;
    assert!(
        listed.body.to_string().contains("\"name\":\"new\""),
        "{}",
        listed.body
    );

    // The names are recorded for a public channel only.
    let private = channel(&env, &owner, "quiet", "PRIVATE").await;
    let reply = patch(&env, &owner, private, json!({"name": "quieter"})).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    let records = renames(&env).await;
    assert_eq!(records[1]["from"], "kept", "{records:?}");
    assert_eq!(records[1]["to"], "new");
    assert!(!records[2].to_string().contains("quiet"), "{records:?}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn names_that_already_collide_stay_and_a_retry_is_not_refused(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": "plans", "visibility": "PUBLIC"});
    let key = Uuid::new_v4().to_string();
    let first = rest(&env, "POST", &path, &owner, Some(&key), Some(body.clone())).await;
    let again = rest(&env, "POST", &path, &owner, Some(&key), Some(body)).await;
    assert_eq!(first.status, 201, "{}", first.body);
    assert_eq!(again.body["id"], first.body["id"], "{}", again.body);

    let twin = channel(&env, &owner, "twin", "PUBLIC").await;
    sqlx::query("UPDATE penfii.channels SET name = 'plans' WHERE id = $1")
        .bind(twin)
        .execute(&env.pool)
        .await
        .unwrap();
    for body in [
        json!({"description": "still editable"}),
        json!({"name": "Plans"}),
    ] {
        let reply = patch(&env, &owner, twin, body).await;
        assert_eq!(reply.status, 200, "{}", reply.body);
    }
    for command in ["archive", "unarchive"] {
        let path = format!("/v1/channels/{twin}/commands/{command}");
        let reply = send(&env, &owner, "POST", &path, json!({})).await;
        assert!(reply.status.is_success(), "{command}: {}", reply.body);
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_tool_renames_by_the_same_rule(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    channel(&env, &owner, "plans", "PUBLIC").await;
    let other = channel(&env, &owner, "other", "PUBLIC").await;
    let token = token_for(&env, &owner, "workspace:read conversation:write").await;
    let call = |name: &'static str| {
        modern_call(
            &env.app,
            &token,
            "channel_update",
            json!({"channelId": other, "name": name, "expected": {"name": "other"}}),
        )
    };
    let reply = call("PLANS").await;
    assert_eq!(error_code(&reply), "channel_name_taken", "{}", reply.body);
    let reply = call("ideas").await;
    assert_eq!(reply.body["result"]["isError"], false, "{}", reply.body);
    assert_eq!(name_of(&env, other).await, "ideas");
}

/// The channel's messages were indexed under the old name: what another member is shown and can ask for by `in:` is
/// the name it has now.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn search_knows_a_renamed_channel_by_its_new_name_only(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let searching = engine.clone();
    let env = setup_with(pool, move |config| config.search = Some(searching)).await;
    let owner = env.owner_cookie.clone();
    let member = add_member(&env, "mina@penfii.test", "MEMBER").await;
    let reply = create(&env, &owner, "payments", "PUBLIC").await;
    assert_eq!(reply.status, 201, "{}", reply.body);
    let channel: Uuid = reply.body["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/v1/conversations/{channel}/messages");
    let sent = send(
        &env,
        &owner,
        "POST",
        &path,
        json!({"bodyMd": "zebrafish release"}),
    )
    .await;
    assert!(sent.status.is_success(), "{}", sent.body);
    index_now(&engine, env.workspace_id).await;

    let found = async |name: &str| {
        let path = format!(
            "/v1/workspaces/{}/search?q=in%3A{name}%20zebrafish&kind=message&tz=Asia/Seoul",
            env.workspace_id
        );
        rest(&env, "GET", &path, &member, None, None).await
    };
    let hits = |reply: &Reply| {
        assert!(reply.status.is_success(), "{}", reply.body);
        reply.body["results"].as_array().unwrap().clone()
    };
    assert_eq!(hits(&found("payments").await).len(), 1);

    let reply = patch(&env, &owner, channel, json!({"name": "incidents"})).await;
    assert_eq!(reply.status, 200, "{}", reply.body);
    index_now(&engine, env.workspace_id).await;
    let found_now = hits(&found("incidents").await);
    assert_eq!(found_now.len(), 1, "{found_now:?}");
    assert!(
        found_now[0].to_string().contains("incidents"),
        "{found_now:?}"
    );
    assert!(
        !found_now[0].to_string().contains("payments"),
        "{found_now:?}"
    );
    let old = found("payments").await;
    assert_eq!(old.body["code"], "unknown_filter_value", "{}", old.body);
}
