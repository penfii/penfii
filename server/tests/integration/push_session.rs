//! PFI-254: a Web Push subscription belongs to the web session that registered it, and ends when that session is
//! ended on purpose. A session that only expires keeps it.

use crate::common::smtp::{FakeSmtp, Mode};
use crate::common::{self, Env, MEMBER_PASSWORD, OWNER_EMAIL, OWNER_PASSWORD, Person};
use axum::http::StatusCode;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use penfii_core::{CoreError, identity, push, retention};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

async fn session_of(env: &Env, cookie: &str) -> Uuid {
    let me = common::call(&env.app, "GET", "/v1/me", Some(cookie), None).await;
    assert_eq!(me.status, StatusCode::OK, "{}", me.body);
    me.body["sessionId"].as_str().unwrap().parse().unwrap()
}

async fn register(pool: &PgPool, user: Uuid, session: Uuid, name: &str) -> Result<(), CoreError> {
    let endpoint = format!("https://fcm.googleapis.com/fcm/send/{name}");
    let p256dh =
        "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
    let auth = URL_SAFE_NO_PAD.encode([7; 16]);
    push::subscribe(
        pool,
        user,
        session,
        push::NewSubscription {
            endpoint: &endpoint,
            p256dh,
            auth: &auth,
            user_agent: None,
            label: None,
        },
    )
    .await
    .map(|_| ())
}

/// The names of the person's subscriptions; `old` is the row an earlier release left, with no session.
async fn devices(pool: &PgPool, user: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT CASE WHEN endpoint LIKE '%/send/%' THEN regexp_replace(endpoint, '.*/', '') ELSE 'old' END
         FROM penfii.push_subscriptions WHERE user_id = $1 ORDER BY 1",
    )
    .bind(user)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Two signed-in browsers of one person, each registered, and one old registration.
struct Two {
    person: Person,
    here: (String, Uuid),
    there: (String, Uuid),
}

async fn two(env: &Env, name: &str) -> Two {
    let person = env.person(name, "MEMBER").await;
    let other = common::sign_in(&env.app, &person.email, MEMBER_PASSWORD).await;
    let here = session_of(env, &person.cookie).await;
    let there = session_of(env, &other).await;
    register(&env.pool, person.id, here, "here").await.unwrap();
    register(&env.pool, person.id, there, "there")
        .await
        .unwrap();
    common::add_push_subscription(&env.pool, person.id).await;
    Two {
        here: (person.cookie.clone(), here),
        there: (other, there),
        person,
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ending_a_session_removes_the_subscriptions_it_should(pool: PgPool) {
    let env = Env::new(pool).await;

    let out = two(&env, "out").await;
    let reply = common::call(
        &env.app,
        "POST",
        "/v1/session/logout",
        Some(&out.here.0),
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert_eq!(devices(&env.pool, out.person.id).await, ["old", "there"]);

    let one = two(&env, "one").await;
    identity::revoke_session(&env.pool, one.person.id, one.there.1)
        .await
        .unwrap();
    assert_eq!(devices(&env.pool, one.person.id).await, ["here", "old"]);

    let others = two(&env, "others").await;
    let reply = common::call(
        &env.app,
        "DELETE",
        "/v1/me/sessions",
        Some(&others.here.0),
        None,
    )
    .await;
    assert!(reply.status.is_success(), "{}", reply.body);
    assert_eq!(devices(&env.pool, others.person.id).await, ["here"]);

    let all = two(&env, "all").await;
    identity::operator_set_email(&env.pool, &all.person.email, "moved@penfii.test")
        .await
        .unwrap();
    assert!(devices(&env.pool, all.person.id).await.is_empty());

    // Expiry is not a revocation: also after the row of the long expired session is swept away.
    let old = two(&env, "expired").await;
    sqlx::query(
        "UPDATE penfii.sessions SET expires_at = now() - interval '400 days' WHERE id = $1",
    )
    .bind(old.here.1)
    .execute(&env.pool)
    .await
    .unwrap();
    retention::purge(&env.pool, retention::Settings::default())
        .await
        .unwrap();
    assert_eq!(
        devices(&env.pool, old.person.id).await,
        ["here", "old", "there"]
    );
    let unbound: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.push_subscriptions WHERE user_id = $1 AND session_id IS NULL",
    )
    .bind(old.person.id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(unbound, 2);
}

/// A registration that is on its way when its session is revoked leaves nothing behind.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_subscribe_overtaken_by_a_revocation_is_refused(pool: PgPool) {
    let env = Env::new(pool).await;
    let session = session_of(&env, &env.owner.cookie).await;
    let mut revoking = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.sessions WHERE id = $1 FOR UPDATE")
        .bind(session)
        .execute(&mut *revoking)
        .await
        .unwrap();
    let subscribe = register(&env.pool, env.owner.id, session, "late");
    let revoke = async {
        // Until the registration waits for the session.
        loop {
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if blocked > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        sqlx::query("UPDATE penfii.sessions SET revoked_at = now() WHERE id = $1")
            .bind(session)
            .execute(&mut *revoking)
            .await
            .unwrap();
        revoking.commit().await.unwrap();
    };
    let (subscribed, ()) = tokio::join!(subscribe, revoke);
    assert!(
        matches!(subscribed, Err(CoreError::Unauthenticated)),
        "{subscribed:?}"
    );
    assert!(devices(&env.pool, env.owner.id).await.is_empty());
}

/// An administrator or a recovery ending the account's sessions holds the user row first: a registration made then
/// waits for it and is refused, instead of holding the session and deadlocking.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_subscribe_during_an_account_action_does_not_deadlock(pool: PgPool) {
    let env = Env::new(pool).await;
    let session = session_of(&env, &env.owner.cookie).await;
    let mut revoking = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.users WHERE id = $1 FOR UPDATE")
        .bind(env.owner.id)
        .execute(&mut *revoking)
        .await
        .unwrap();
    let subscribe = register(&env.pool, env.owner.id, session, "late");
    let revoke = async {
        // Until the registration waits for the user.
        loop {
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if blocked > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        sqlx::query("UPDATE penfii.sessions SET revoked_at = now() WHERE id = $1")
            .bind(session)
            .execute(&mut *revoking)
            .await
            .unwrap();
        revoking.commit().await.unwrap();
    };
    let (subscribed, ()) = tokio::join!(subscribe, revoke);
    assert!(
        matches!(subscribed, Err(CoreError::Unauthenticated)),
        "{subscribed:?}"
    );
    assert!(devices(&env.pool, env.owner.id).await.is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sign_out_that_names_a_session_touches_no_other(pool: PgPool) {
    let env = Env::new(pool).await;
    let two = two(&env, "named").await;
    let logout = async |cookie: &str, body: Option<Value>| {
        common::call(&env.app, "POST", "/v1/session/logout", Some(cookie), body).await
    };
    let alive = async |cookie: &str| {
        common::call(&env.app, "GET", "/v1/me", Some(cookie), None)
            .await
            .status
    };

    // The cookie is another session than the one meant: nothing happens, and the cookie stays.
    let reply = logout(&two.here.0, Some(json!({"sessionId": two.there.1}))).await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert_eq!(reply.header("set-cookie"), None);
    assert_eq!(alive(&two.here.0).await, StatusCode::OK);
    assert_eq!(alive(&two.there.0).await, StatusCode::OK);
    assert_eq!(
        devices(&env.pool, two.person.id).await,
        ["here", "old", "there"]
    );

    // The one meant, and again once it is already over: the cookie goes both times.
    for _ in 0..2 {
        let reply = logout(&two.here.0, Some(json!({"sessionId": two.here.1}))).await;
        assert_eq!(reply.status, StatusCode::NO_CONTENT);
        assert!(reply.header("set-cookie").is_some());
        assert_eq!(alive(&two.here.0).await, StatusCode::UNAUTHORIZED);
        assert_eq!(devices(&env.pool, two.person.id).await, ["old", "there"]);
    }

    // `{}` is a sign-out like one without a body.
    let reply = logout(&two.there.0, Some(json!({}))).await;
    assert!(reply.header("set-cookie").is_some());
    assert_eq!(alive(&two.there.0).await, StatusCode::UNAUTHORIZED);
    assert_eq!(devices(&env.pool, two.person.id).await, ["old"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sign_in_replaces_the_session_of_the_browser(pool: PgPool) {
    let env = Env::new(pool).await;
    // Invited while the owner's first session lives.
    let member = env.person("next", "MEMBER").await;
    let session = session_of(&env, &env.owner.cookie).await;
    register(&env.pool, env.owner.id, session, "browser")
        .await
        .unwrap();
    let sign_in = async |cookie: &str, email: &str, password: &str| {
        common::call(
            &env.app,
            "POST",
            "/v1/session/login",
            Some(cookie),
            Some(json!({"email": email, "password": password})),
        )
        .await
    };
    let bound = async || -> Vec<Option<Uuid>> {
        sqlx::query_scalar("SELECT session_id FROM penfii.push_subscriptions")
            .fetch_all(&env.pool)
            .await
            .unwrap()
    };

    // A wrong password changes nothing.
    let refused = sign_in(&env.owner.cookie, OWNER_EMAIL, "not-the-password-at-all").await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    assert_eq!(bound().await, [Some(session)]);
    assert_eq!(session_of(&env, &env.owner.cookie).await, session);

    // The same person: the subscription moves to the new session.
    let again = sign_in(&env.owner.cookie, OWNER_EMAIL, OWNER_PASSWORD).await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    let cookie = again.cookie.clone().unwrap();
    let new = session_of(&env, &cookie).await;
    assert_eq!(bound().await, [Some(new)]);
    let old = common::call(&env.app, "GET", "/v1/me", Some(&env.owner.cookie), None).await;
    assert_eq!(old.status, StatusCode::UNAUTHORIZED);

    // Someone else in the same browser: it is removed.
    let next = sign_in(&cookie, &member.email, MEMBER_PASSWORD).await;
    assert_eq!(next.status, StatusCode::OK, "{}", next.body);
    assert!(bound().await.is_empty());
}

/// Upgrade: a row of an earlier release is tied to the session that registers the same subscription again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_old_subscription_is_tied_to_the_session_that_registers_it_again(pool: PgPool) {
    let env = Env::new(pool).await;
    let session = session_of(&env, &env.owner.cookie).await;
    register(&env.pool, env.owner.id, session, "kept")
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.push_subscriptions SET session_id = NULL")
        .execute(&env.pool)
        .await
        .unwrap();
    register(&env.pool, env.owner.id, session, "kept")
        .await
        .unwrap();
    let bound: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT session_id FROM penfii.push_subscriptions")
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert_eq!(bound, [Some(session)]);
}

// The revocations a person or a Workspace Owner makes: each ends the other sessions, and their subscriptions and
// the unbound ones with them.

/// Turns two-step sign-in on from the first browser; the secret it was set up with.
async fn turn_mfa_on(env: &Env, cookie: &str) -> String {
    let path = "/v1/me/mfa/setup";
    let started = common::call(&env.app, "POST", path, Some(cookie), Some(json!(null))).await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let secret = started.body["secret"].as_str().unwrap().to_string();
    let body = json!({"code": common::totp_code(&secret, 0)});
    let path = "/v1/me/mfa/enable";
    let enabled = common::call(&env.app, "POST", path, Some(cookie), Some(body)).await;
    assert_eq!(enabled.status, StatusCode::OK, "{}", enabled.body);
    secret
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_password_change_removes_the_other_browsers_subscriptions(pool: PgPool) {
    let env = Env::new(pool).await;
    let two = two(&env, "password").await;
    let body = json!({
        "displayName": "Password",
        "email": two.person.email,
        "currentPassword": MEMBER_PASSWORD,
        "newPassword": "another member passphrase",
    });
    let reply = env.call(&two.person, "PATCH", "/v1/me", Some(body)).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    assert_eq!(devices(&env.pool, two.person.id).await, ["here"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn turning_two_step_sign_in_on_removes_the_other_browsers_subscriptions(pool: PgPool) {
    let env = Env::new(pool).await;
    let two = two(&env, "mfaon").await;
    turn_mfa_on(&env, &two.here.0).await;
    assert_eq!(devices(&env.pool, two.person.id).await, ["here"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn turning_two_step_sign_in_off_removes_the_other_browsers_subscriptions(pool: PgPool) {
    let env = Env::new(pool).await;
    let two = two(&env, "mfaoff").await;
    let secret = turn_mfa_on(&env, &two.here.0).await;
    // A second browser again, as one that signed in with a code would be.
    sqlx::query("UPDATE penfii.sessions SET revoked_at = NULL WHERE id = $1")
        .bind(two.there.1)
        .execute(&env.pool)
        .await
        .unwrap();
    register(&env.pool, two.person.id, two.there.1, "there")
        .await
        .unwrap();
    common::add_push_subscription(&env.pool, two.person.id).await;
    assert_eq!(
        devices(&env.pool, two.person.id).await,
        ["here", "old", "there"]
    );
    sqlx::query("UPDATE penfii.mfa_totp SET last_step = 0")
        .execute(&env.pool)
        .await
        .unwrap();
    let body = json!({"code": common::totp_code(&secret, 0)});
    let reply = env
        .call(&two.person, "POST", "/v1/me/mfa/disable", Some(body))
        .await;
    assert!(reply.status.is_success(), "{}", reply.body);
    assert_eq!(devices(&env.pool, two.person.id).await, ["here"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_confirmed_new_address_removes_every_subscription(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let env = Env::with_mailer(pool, smtp.mailer(Duration::from_secs(5))).await;
    let two = two(&env, "address").await;
    let body = json!({"email": "new.address@penfii.test"});
    let asked = env
        .call(&two.person, "POST", "/v1/me/email-change", Some(body))
        .await;
    assert_eq!(asked.status, StatusCode::ACCEPTED, "{}", asked.body);
    // Asking changes nothing yet.
    assert_eq!(
        devices(&env.pool, two.person.id).await,
        ["here", "old", "there"]
    );
    let token = smtp
        .received()
        .iter()
        .find_map(|mail| {
            let text = mail.text();
            let link = text
                .split_whitespace()
                .find(|word| word.contains("/confirm-email#"))?;
            link.split_once('#').map(|(_, token)| token.to_string())
        })
        .expect("a confirmation link");
    let path = "/v1/auth/email-change/confirm";
    let body = json!({"token": token});
    let done = common::call(&env.app, "POST", path, None, Some(body)).await;
    assert_eq!(done.status, StatusCode::NO_CONTENT, "{}", done.body);
    assert!(devices(&env.pool, two.person.id).await.is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_disabled_account_keeps_no_subscription(pool: PgPool) {
    let env = Env::new(pool).await;
    let two = two(&env, "disabled").await;
    let path = format!(
        "/v1/workspaces/{}/members/{}/account",
        env.ws, two.person.id
    );
    let reply = env
        .call(&env.owner, "PUT", &path, Some(json!({"disabled": true})))
        .await;
    assert!(reply.status.is_success(), "{}", reply.body);
    assert!(devices(&env.pool, two.person.id).await.is_empty());
}
