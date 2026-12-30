//! PFI-365: one refresh token sent twice. The same request again gets the same answer; everything that is not that is
//! still a copy in somebody else's hands and ends the connection.

use std::sync::Arc;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use penfii_core::oauth::{OAuthConfig, TokenRequest};
use serde_json::json;
use sqlx::PgPool;

use crate::common::{OWNER_EMAIL, OWNER_PASSWORD, Reply, capture_logs, limits, sign_in};
use crate::mcp_oauth::{
    ALL_SCOPE_TEXT, ALL_SCOPES, CALLBACK, CLIENT, Env, PUBLIC, VERIFIER, api, authorize_path,
    challenge_of, form, get_plain, mcp_alive, request_id, setup, setup_with, token_pair,
};

const GATE: i64 = 71_365;

type Pair = (String, String);

async fn refresh_as(app: &axum::Router, token: &str, client: &str, scope: Option<&str>) -> Reply {
    let mut fields = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", token),
        ("client_id", client),
    ];
    fields.extend(scope.map(|scope| ("scope", scope)));
    form(app, "/oauth/token", &fields).await
}

async fn refresh(env: &Env, token: &str) -> Reply {
    refresh_as(&env.app, token, CLIENT, None).await
}

fn pair(reply: &Reply) -> Pair {
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    let text = |name: &str| reply.body[name].as_str().unwrap().to_owned();
    (text("access_token"), text("refresh_token"))
}

async fn connect(env: &Env) -> Pair {
    token_pair(env, ALL_SCOPE_TEXT, ALL_SCOPES).await
}

/// Lets time pass for every token.
async fn later(env: &Env, seconds: i32) {
    sqlx::query(
        "UPDATE penfii.oauth_tokens SET created_at = created_at - d, used_at = used_at - d, expires_at = expires_at - d,
                absolute_expires_at = absolute_expires_at - d
         FROM make_interval(secs => $1) d",
    )
    .bind(f64::from(seconds))
    .execute(&env.pool)
    .await
    .unwrap();
}

async fn number(env: &Env, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(&env.pool).await.unwrap()
}

const TOKENS: &str = "SELECT count(*) FROM penfii.oauth_tokens";

/// What the audit log says of repeated refreshes.
async fn traces(env: &Env) -> Vec<serde_json::Value> {
    sqlx::query_scalar(
        "SELECT data FROM penfii.audit_entries WHERE action_code = 'oauth.refresh_repeated' ORDER BY occurred_at",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The refusal of a reuse, after which nothing of the connection works any more.
async fn assert_ended(env: &Env, reply: &Reply, newest: &Pair) {
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{:?}", reply.body);
    assert_eq!(reply.body["error"], "invalid_grant");
    assert!(!mcp_alive(env, &newest.0).await, "the newest access token");
    assert_eq!(refresh(env, &newest.1).await.status, 400);
    let live = "SELECT (SELECT count(*) FROM penfii.oauth_tokens WHERE revoked_at IS NULL)
                     + (SELECT count(*) FROM penfii.oauth_grants WHERE revoked_at IS NULL)";
    assert_eq!(number(env, live).await, 0);
}

/// Waits until `count` statements of this database wait for a lock.
async fn waiting(pool: &PgPool, count: i64) {
    loop {
        let now: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if now >= count {
            return;
        }
        tokio::task::yield_now().await;
    }
}

const NEW_TOKEN: &str = "TRIGGER qa_hold BEFORE INSERT ON penfii.oauth_tokens";
const NEW_GRANT: &str = "TRIGGER qa_hold BEFORE INSERT ON penfii.oauth_grants";
const NEW_AUDIT_ENTRY: &str = "TRIGGER qa_hold BEFORE INSERT ON penfii.audit_entries";
/// While the commit of a new token runs.
const COMMIT: &str =
    "CONSTRAINT TRIGGER qa_hold AFTER INSERT ON penfii.oauth_tokens DEFERRABLE INITIALLY DEFERRED";

/// Holds back whoever sets off `trigger`, at that moment, until the returned connection opens the gate.
async fn close_gate(env: &Env, trigger: &str) -> sqlx::pool::PoolConnection<sqlx::Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION public.qa_hold() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock_shared({GATE}); RETURN NEW; END $$;
         CREATE {trigger} FOR EACH ROW EXECUTE FUNCTION public.qa_hold();"
    ))
    .execute(&env.pool)
    .await
    .unwrap();
    let mut held = env.pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
    held
}

async fn open_gate(mut held: sqlx::pool::PoolConnection<sqlx::Postgres>) {
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
}

/// A refresh that ends with its task. By way of the router it would not: `finish_writes` completes a request whose caller
/// has gone.
fn start_alone(env: &Env, config: OAuthConfig, token: &str) -> tokio::task::JoinHandle<()> {
    let pool = env.pool.clone();
    let request = TokenRequest {
        grant_type: Some("refresh_token".into()),
        refresh_token: Some(token.to_owned()),
        client_id: Some(CLIENT.into()),
        ..TokenRequest::default()
    };
    tokio::spawn(async move {
        let answer = penfii_core::oauth::server::token(&pool, &config, request).await;
        assert!(answer.is_ok());
    })
}

/// A second server over the same database, or the same one after a restart: its memory is empty.
fn another_server(env: &Env) -> axum::Router {
    let config = OAuthConfig::new(PUBLIC, Arc::new(env.clients.clone())).unwrap();
    penfii_http_api::router_from(penfii_http_api::RouterConfig {
        oauth: Some(config),
        ..penfii_http_api::RouterConfig::new(env.pool.clone(), limits(), false)
    })
}

fn start(env: &Env, token: &str) -> tokio::task::JoinHandle<Reply> {
    let (app, token) = (env.app.clone(), token.to_owned());
    tokio::spawn(async move { refresh_as(&app, &token, CLIENT, None).await })
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_refreshes_at_once_get_the_same_pair(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let gate = close_gate(&env, NEW_TOKEN).await;
    // The second one arrives while the first has used the token and not answered yet.
    let first = start(&env, &token);
    waiting(&env.pool, 1).await;
    let second = start(&env, &token);
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    let (first, second) = (pair(&first.await.unwrap()), pair(&second.await.unwrap()));
    assert_eq!(first, second);
    assert!(mcp_alive(&env, &first.0).await);
    pair(&refresh(&env, &first.1).await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_answer_that_was_lost_is_given_again(pool: PgPool) {
    let env = setup(pool).await;
    let (old_access, token) = connect(&env).await;
    let first = refresh(&env, &token).await;
    later(&env, 20).await;
    let again = refresh(&env, &token).await;
    let (access, next) = pair(&first);
    assert_eq!(first.body, again.body);
    assert!(mcp_alive(&env, &access).await);
    assert!(!mcp_alive(&env, &old_access).await);
    // Nothing was issued for the repeat, and it left one trace however often it is asked for.
    assert_eq!(refresh(&env, &token).await.body, first.body);
    assert_eq!(number(&env, TOKENS).await, 4);
    assert_eq!(traces(&env).await, [json!({"inARow": 1})]);
    pair(&refresh(&env, &next).await);
}

/// The app's connection breaks while the database commits: the refresh happened and nobody heard the answer.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_request_dropped_during_the_commit_can_be_sent_again(pool: PgPool) {
    let mut config = None;
    let env = setup_with(pool, |router| config = router.oauth.clone()).await;
    let config = config.unwrap();
    let (_, token) = connect(&env).await;
    let gate = close_gate(&env, COMMIT).await;
    let lost = start_alone(&env, config, &token);
    waiting(&env.pool, 1).await;
    lost.abort();
    assert!(lost.await.is_err_and(|error| error.is_cancelled()));
    open_gate(gate).await;
    let (access, next) = pair(&refresh(&env, &token).await);
    assert_eq!(
        number(&env, TOKENS).await,
        4,
        "the pair of the first request"
    );
    assert_eq!(traces(&env).await.len(), 1);
    assert!(mcp_alive(&env, &access).await);
    pair(&refresh(&env, &next).await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_commit_that_failed_leaves_no_answer(pool: PgPool) {
    let mut config = None;
    let env = setup_with(pool, |router| config = router.oauth.clone()).await;
    let config = config.unwrap();
    let (_, token) = connect(&env).await;
    sqlx::raw_sql(
        "CREATE FUNCTION public.qa_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'refused'; END $$;
         CREATE CONSTRAINT TRIGGER qa_refuse AFTER INSERT ON penfii.oauth_tokens DEFERRABLE INITIALLY DEFERRED
             FOR EACH ROW EXECUTE FUNCTION public.qa_refuse();",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    let failed = refresh(&env, &token).await;
    assert_eq!(failed.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(config.kept_answers(), 0);
    sqlx::raw_sql("DROP TRIGGER qa_refuse ON penfii.oauth_tokens")
        .execute(&env.pool)
        .await
        .unwrap();
    let first = pair(&refresh(&env, &token).await);
    assert_eq!(config.kept_answers(), 1);
    assert_eq!(pair(&refresh(&env, &token).await), first);
}

/// The answers are in the memory of one process: after a restart nobody can tell a repeat from a copy.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn after_a_restart_a_token_sent_twice_ends_the_connection(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    let again = refresh_as(&another_server(&env), &token, CLIENT, None).await;
    assert_ended(&env, &again, &newest).await;
}

/// The memory says what was answered, not what happened since: here another server has used the new token.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_kept_answer_is_not_given_when_its_token_was_used_elsewhere(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let (_, next) = pair(&refresh(&env, &token).await);
    let newest = pair(&refresh_as(&another_server(&env), &next, CLIENT, None).await);
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

/// The server has an answer whose commit never happened, and another server has refreshed since: nobody may get the
/// tokens that exist in the memory only.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_answer_that_was_never_committed_is_not_given(pool: PgPool) {
    let mut config = None;
    let env = setup_with(pool, |router| config = router.oauth.clone()).await;
    let config = config.unwrap();
    let (_, token) = connect(&env).await;
    let gate = close_gate(&env, COMMIT).await;
    let lost = start_alone(&env, config.clone(), &token);
    waiting(&env.pool, 1).await;
    lost.abort();
    assert!(lost.await.is_err_and(|error| error.is_cancelled()));
    sqlx::query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    open_gate(gate).await;
    assert_eq!(config.kept_answers(), 1);
    let newest = pair(&refresh_as(&another_server(&env), &token, CLIENT, None).await);
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

/// The app signs out while it is refreshing: the pair that the refresh adds must not outlive that.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sign_out_that_meets_a_rotation_ends_the_new_pair_too(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let gate = close_gate(&env, NEW_TOKEN).await;
    let rotation = start(&env, &token);
    waiting(&env.pool, 1).await;
    let (app, signed_out) = (env.app.clone(), token.clone());
    let sign_out =
        tokio::spawn(async move { form(&app, "/oauth/revoke", &[("token", &signed_out)]).await });
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    let newest = pair(&rotation.await.unwrap());
    assert_eq!(sign_out.await.unwrap().status, StatusCode::OK);
    assert_ended(&env, &refresh(&env, &newest.1).await, &newest).await;
}

/// The owner's condition: a copy of the database, of its log or of a replica gives nobody a token, with an old token or
/// without one.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn nothing_that_gives_a_token_is_stored_or_logged(pool: PgPool) {
    let env = setup(pool).await;
    let log = capture_logs();
    let first = connect(&env).await;
    let second = pair(&refresh(&env, &first.1).await);
    pair(&refresh(&env, &first.1).await);
    let third = pair(&refresh(&env, &second.1).await);
    let everything = async || {
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT table_name::text FROM information_schema.tables
             WHERE table_schema = 'penfii' AND table_type = 'BASE TABLE'",
        )
        .fetch_all(&env.pool)
        .await
        .unwrap();
        assert!(tables.iter().any(|table| table == "oauth_tokens"));
        let mut all = String::new();
        for table in tables {
            let sql = format!("SELECT string_agg(to_jsonb(t)::text, ' ') FROM penfii.{table} t");
            let rows: Option<String> = sqlx::query_scalar(&sql).fetch_one(&env.pool).await.unwrap();
            all += &rows.unwrap_or_default();
        }
        all
    };
    let mut seen = everything().await;
    refresh(&env, &first.1).await;
    seen += &everything().await;
    let log = log.text();
    assert!(
        log.contains("sent twice") && log.contains("token family revoked"),
        "{log}"
    );
    for token in [&first, &second, &third]
        .into_iter()
        .flat_map(|(a, r)| [a, r])
    {
        let secret = &token[4..];
        let bytes = URL_SAFE_NO_PAD.decode(secret).unwrap();
        for form in [secret.to_owned(), hex(secret.as_bytes()), hex(&bytes)] {
            assert!(!seen.contains(&form), "stored");
            assert!(!log.contains(&form), "logged");
        }
    }
    // The tokens are random and only their digests are here. A new column is to be judged by the same condition.
    let columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.columns
         WHERE table_schema = 'penfii' AND table_name = 'oauth_tokens' ORDER BY 1",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    let known = "absolute_expires_at created_at expires_at family_id grant_id id kind last_used_at parent_id replay_run \
                 resource revoked_at scope token_hash used_at";
    assert_eq!(columns.join(" "), known);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_used_token_after_the_window_ends_the_connection(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    later(&env, 31).await;
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_older_token_ends_the_connection_at_once(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let (_, second) = pair(&refresh(&env, &token).await);
    let newest = pair(&refresh(&env, &second).await);
    // All of it within the window; what the first token was exchanged for is used.
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn another_client_ends_the_connection(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    let other = refresh_as(&env.app, &token, "https://other.example/client.json", None).await;
    assert_ended(&env, &other, &newest).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_was_revoked_is_not_given_again(pool: PgPool) {
    let env = setup(pool).await;
    // The person disconnects the app.
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    let grants = api(
        &env.app,
        "GET",
        "/v1/me/oauth-grants",
        Some(&env.owner_cookie),
        None,
    )
    .await;
    let path = format!(
        "/v1/me/oauth-grants/{}",
        grants.body["items"][0]["id"].as_str().unwrap()
    );
    let gone = api(&env.app, "DELETE", &path, Some(&env.owner_cookie), None).await;
    assert_eq!(gone.status, StatusCode::NO_CONTENT);
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
    let reason: String = sqlx::query_scalar("SELECT revoked_reason FROM penfii.oauth_grants")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(reason, "user", "why it ended stays");

    // The app gives its new access token back.
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    form(&env.app, "/oauth/revoke", &[("token", &newest.0)]).await;
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;

    // The account is disabled.
    let (_, token) = connect(&env).await;
    let newest = pair(&refresh(&env, &token).await);
    sqlx::query("UPDATE penfii.users SET disabled_at = now() WHERE id = $1")
        .bind(env.owner_id)
        .execute(&env.pool)
        .await
        .unwrap();
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_the_same_scopes_get_the_answer_again(pool: PgPool) {
    let env = setup(pool).await;
    let narrow = Some("workspace:read");
    // None: all the token has. The last one: more than the token has.
    for other in [
        None,
        Some("workspace:read ticket:read"),
        Some("workspace:read not:granted"),
    ] {
        let (_, token) = connect(&env).await;
        let ask = async |scope| refresh_as(&env.app, &token, CLIENT, scope).await;
        let first = ask(narrow).await;
        assert_eq!(first.body["scope"], "workspace:read");
        let again = ask(Some("workspace:read offline_access")).await;
        assert_eq!(pair(&first), pair(&again));
        assert_eq!(again.body["scope"], "workspace:read");
        assert_ended(&env, &ask(other).await, &pair(&first)).await;
    }
}

/// Refused only, the app would stop here and nobody would present a used token again: the thief would keep the
/// connection to its end.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_thief_who_refreshes_first_with_a_scope_less_is_found(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let less = ALL_SCOPE_TEXT.replace("ticket:read ", "");
    assert_ne!(less, ALL_SCOPE_TEXT);
    let thief = pair(&refresh_as(&env.app, &token, CLIENT, Some(&less)).await);
    let app = refresh(&env, &token).await;
    assert_ended(&env, &app, &thief).await;
    // Written down once, however often the dead token comes back.
    refresh(&env, &token).await;
    let entries: Vec<(String, bool)> = sqlx::query_as(
        "SELECT action_code, target_id = (SELECT id FROM penfii.oauth_grants) FROM penfii.audit_entries
         WHERE action_code LIKE 'oauth.refresh%'",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(entries, [("oauth.refresh_reused".to_owned(), true)]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_that_got_the_answer_is_found_at_the_next_rotation(pool: PgPool) {
    let env = setup(pool).await;
    let (_, token) = connect(&env).await;
    let app = pair(&refresh(&env, &token).await);
    let copy = pair(&refresh(&env, &token).await);
    assert_eq!(app, copy, "one chain");
    let newest = pair(&refresh(&env, &app.1).await);
    later(&env, 31).await;
    assert_ended(&env, &refresh(&env, &copy.1).await, &newest).await;
}

/// Somebody who watches for the end of the access token can follow every rotation within the window. Both must present
/// every token for that, so every rotation is repeated.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_copy_that_follows_every_rotation_is_found_too(pool: PgPool) {
    let env = setup(pool).await;
    let (_, mut token) = connect(&env).await;
    // An app that repeats now and then: a rotation without a repeat starts the count again.
    for repeats in [true, true, true, false, true, true, true] {
        let next = pair(&refresh(&env, &token).await);
        if repeats {
            assert_eq!(pair(&refresh(&env, &token).await), next);
        }
        token = next.1;
    }
    let newest = pair(&refresh(&env, &token).await);
    assert_ended(&env, &refresh(&env, &token).await, &newest).await;
}

/// The late reuse meets a rotation that has not committed: the pair that one adds must end as well.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reuse_that_meets_a_rotation_ends_the_new_pair_too(pool: PgPool) {
    let env = setup(pool).await;
    let (_, old) = connect(&env).await;
    let (_, current) = pair(&refresh(&env, &old).await);
    later(&env, 31).await;
    let gate = close_gate(&env, NEW_TOKEN).await;
    let rotation = start(&env, &current);
    waiting(&env.pool, 1).await;
    let reuse = start(&env, &old);
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    let newest = pair(&rotation.await.unwrap());
    assert_ended(&env, &reuse.await.unwrap(), &newest).await;
}

/// A revocation holds many tokens of a connection; the clean-up must not wait for one of them while it holds others.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_clean_up_leaves_a_token_in_use_for_the_next_pass(pool: PgPool) {
    use penfii_core::oauth::retention::{Retention, purge};
    let env = setup(pool).await;
    connect(&env).await;
    later(&env, 100 * 86_400).await;
    let mut other = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.oauth_tokens WHERE kind = 'refresh' FOR NO KEY UPDATE")
        .execute(&mut *other)
        .await
        .unwrap();
    // Whoever waits for a row fails here instead of waiting for ever.
    let options = (*env.pool.connect_options()).clone();
    let impatient = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.options([("lock_timeout", "100ms")]))
        .await
        .unwrap();
    let first = purge(&impatient, Retention::defaults()).await.unwrap();
    assert_eq!(first.tokens, 1, "the access token");
    other.rollback().await.unwrap();
    let second = purge(&impatient, Retention::defaults()).await.unwrap();
    assert_eq!(second.tokens, 1, "the refresh token");
}

/// The page of a consent is open. Opening it makes the request this person's; the decision then writes no user id.
async fn open_consent(env: &Env) -> String {
    let challenge = challenge_of(VERIFIER);
    let page = authorize_path(CLIENT, CALLBACK, ALL_SCOPE_TEXT, &challenge, "s");
    let start = get_plain(&env.app, &page).await;
    let path = format!(
        "/v1/oauth/requests/{}",
        request_id(&start.location.unwrap())
    );
    let view = api(&env.app, "GET", &path, Some(&env.owner_cookie), None).await;
    assert_eq!(view.status, StatusCode::OK);
    path
}

fn approve(env: &Env, path: &str) -> tokio::task::JoinHandle<Reply> {
    let (app, cookie) = (env.app.clone(), env.owner_cookie.clone());
    let path = format!("{path}/decision");
    tokio::spawn(async move {
        let body = json!({"approve": true, "scopes": ALL_SCOPES});
        api(&app, "POST", &path, Some(&cookie), Some(body)).await
    })
}

const LIVE_GRANTS: &str = "SELECT count(*) FROM penfii.oauth_grants WHERE revoked_at IS NULL";

/// The consent has replaced the old grant and is about to add the new one when the account is disabled. The other way
/// round, the disabling would hold the account and wait for the grant, and the consent the reverse.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_consent_that_meets_the_end_of_all_access_does_not_deadlock(pool: PgPool) {
    let env = setup(pool).await;
    connect(&env).await;
    let page = open_consent(&env).await;
    let gate = close_gate(&env, NEW_GRANT).await;
    let consent = approve(&env, &page);
    waiting(&env.pool, 1).await;
    let pool = env.pool.clone();
    let disabling = tokio::spawn(async move {
        penfii_core::accounts::operator_set_account_disabled(&pool, OWNER_EMAIL, true).await
    });
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    let consent = consent.await.unwrap();
    assert_eq!(consent.status, StatusCode::OK, "{:?}", consent.body);
    disabling.await.unwrap().unwrap();
    assert_eq!(
        number(&env, LIVE_GRANTS).await,
        0,
        "the new grant ended with it"
    );
}

/// The token of a reset link that was mailed to the owner.
async fn reset_token(env: &Env) -> String {
    use crate::common::smtp::{FakeSmtp, Mode};
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let mailer = smtp.mailer(std::time::Duration::from_secs(5));
    penfii_core::identity::process_reset_request(&env.pool, &mailer, OWNER_EMAIL).await;
    let mail = smtp.received().remove(0).text();
    let link = mail
        .split_whitespace()
        .find(|word| word.contains("/reset-password"));
    link.unwrap().split_once('#').unwrap().1.to_owned()
}

fn reset(env: &Env, token: String) -> tokio::task::JoinHandle<()> {
    let pool = env.pool.clone();
    tokio::spawn(async move {
        penfii_core::identity::confirm_password_reset(&pool, &token, "reset passphrase one two")
            .await
            .unwrap();
    })
}

/// The password is being reset because somebody else is signed in; that somebody approves an app at the same moment.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_consent_during_a_password_reset_makes_no_connection(pool: PgPool) {
    let env = setup(pool).await;
    let page = open_consent(&env).await;
    let token = reset_token(&env).await;
    // The reset has ended everything and not committed yet.
    let gate = close_gate(&env, NEW_AUDIT_ENTRY).await;
    let reset = reset(&env, token);
    waiting(&env.pool, 1).await;
    let consent = approve(&env, &page);
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    reset.await.unwrap();
    let consent = consent.await.unwrap();
    assert_eq!(
        consent.status,
        StatusCode::UNAUTHORIZED,
        "{:?}",
        consent.body
    );
    assert_eq!(number(&env, LIVE_GRANTS).await, 0);
}

/// A device is signed out and about to say so in the audit log when the password is reset.
async fn sign_out_meets_a_password_reset(env: &Env, path: &str) {
    let token = reset_token(env).await;
    let gate = close_gate(env, NEW_AUDIT_ENTRY).await;
    let (app, cookie, path) = (env.app.clone(), env.owner_cookie.clone(), path.to_owned());
    let sign_out =
        tokio::spawn(async move { api(&app, "DELETE", &path, Some(&cookie), None).await });
    waiting(&env.pool, 1).await;
    let reset = reset(env, token);
    waiting(&env.pool, 2).await;
    open_gate(gate).await;
    let sign_out = sign_out.await.unwrap();
    assert!(sign_out.status.is_success(), "{:?}", sign_out.body);
    reset.await.unwrap();
    let live = "SELECT count(*) FROM penfii.sessions s JOIN penfii.users u ON u.id = s.user_id
                WHERE u.email = 'owner@penfii.test' AND s.revoked_at IS NULL";
    assert_eq!(number(env, live).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ending_one_session_and_a_password_reset_do_not_deadlock(pool: PgPool) {
    let env = setup(pool).await;
    sign_in(&env.app, OWNER_EMAIL, OWNER_PASSWORD).await;
    let sessions = api(
        &env.app,
        "GET",
        "/v1/me/sessions",
        Some(&env.owner_cookie),
        None,
    )
    .await;
    let items = sessions.body["items"].as_array().unwrap();
    let other = items
        .iter()
        .find(|session| session["current"] == false)
        .unwrap();
    let path = format!("/v1/me/sessions/{}", other["id"].as_str().unwrap());
    sign_out_meets_a_password_reset(&env, &path).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ending_the_other_sessions_and_a_password_reset_do_not_deadlock(pool: PgPool) {
    let env = setup(pool).await;
    sign_in(&env.app, OWNER_EMAIL, OWNER_PASSWORD).await;
    sign_out_meets_a_password_reset(&env, "/v1/me/sessions").await;
}
