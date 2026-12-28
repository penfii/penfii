//! Invitation links and their optional e-mail delivery (FEA-062): the link works without e-mail, an
//! e-mail has one open invitation which is re-issued, and a failed e-mail never fails the invitation.

use std::time::Duration;

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::smtp::{FakeSmtp, Mode};
use crate::common::{self, MEMBER_PASSWORD as PASSWORD, call};

fn invitations_url(env: &common::Env) -> String {
    format!("/v1/workspaces/{}/invitations", env.ws)
}

async fn preview(env: &common::Env, token: &Value) -> StatusCode {
    call(
        &env.app,
        "POST",
        "/v1/invitations/preview",
        None,
        Some(json!({"token": token})),
    )
    .await
    .status
}

async fn listed(env: &common::Env) -> Vec<Value> {
    let reply = env
        .call(&env.owner, "GET", &invitations_url(env), None)
        .await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    reply.body["items"].as_array().unwrap().clone()
}

/// `who` sends the invitation `id` again.
async fn reissue_as(env: &common::Env, who: &common::Person, id: &Value) -> common::Reply {
    env.call(
        who,
        "POST",
        &format!("{}/{}/reissue", invitations_url(env), id.as_str().unwrap()),
        None,
    )
    .await
}

async fn reissue(env: &common::Env, id: &Value) -> common::Reply {
    reissue_as(env, &env.owner, id).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn without_smtp_an_invitation_is_a_link_that_works(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["emailStatus"], "NOT_CONFIGURED");
    assert_eq!(sent.body["reissued"], false);
    let token = sent.body["inviteToken"].as_str().unwrap();
    assert!(token.len() >= 32);

    let items = listed(&env).await;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["status"], "PENDING");
    assert_eq!(items[0]["emailStatus"], "NOT_CONFIGURED");
    // The link is not listed, and no feature says the server sends e-mail.
    assert!(!items[0].to_string().contains(token));
    let info = call(&env.app, "GET", "/v1/server-info", None, None).await;
    assert!(
        !info.body["features"]
            .as_array()
            .unwrap()
            .contains(&json!("email"))
    );

    let accepted = call(
        &env.app,
        "POST",
        "/v1/invitations/accept",
        None,
        Some(json!({"token": token, "displayName": "Guest", "password": PASSWORD})),
    )
    .await;
    assert_eq!(accepted.status, StatusCode::CREATED, "{}", accepted.body);
    assert_eq!(listed(&env).await[0]["status"], "ACCEPTED");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn inviting_an_address_with_an_open_invitation_is_refused_and_keeps_its_link(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let first = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(first.status, StatusCode::CREATED);
    // A second request for the same address (written in another case, even with another role) is
    // refused and names the invitation that exists; nothing about the first one changes.
    let second = env.invite(&env.owner, "Guest@Penfii.test", "ADMIN").await;
    assert_eq!(second.status, StatusCode::CONFLICT, "{}", second.body);
    assert_eq!(second.body["code"], "invitation_open");
    assert_eq!(second.body["invitationId"], first.body["id"]);
    assert_eq!(
        preview(&env, &first.body["inviteToken"]).await,
        StatusCode::OK
    );
    assert_eq!(listed(&env).await.len(), 1);
    assert_eq!(listed(&env).await[0]["role"], "MEMBER");

    // The explicit re-issue is the way to a new link: the old one dies, the new one works.
    let again = reissue(&env, &first.body["id"]).await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    assert_eq!(again.body["reissued"], true);
    assert_eq!(again.body["id"], first.body["id"]);
    assert_ne!(again.body["inviteToken"], first.body["inviteToken"]);
    assert_eq!(
        preview(&env, &first.body["inviteToken"]).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        preview(&env, &again.body["inviteToken"]).await,
        StatusCode::OK
    );

    // An expired invitation is not an open one: inviting again makes a new invitation, and the old
    // one stays behind as expired.
    sqlx::query("UPDATE penfii.workspace_invitations SET expires_at = now() - interval '1 day'")
        .execute(&env.pool)
        .await
        .unwrap();
    assert_eq!(listed(&env).await[0]["status"], "EXPIRED");
    let third = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(third.status, StatusCode::CREATED, "{}", third.body);
    assert_ne!(third.body["id"], first.body["id"]);
    assert_ne!(
        third.body["inviteToken"], again.body["inviteToken"],
        "the new invitation has a link of its own, not the re-issued one"
    );
    let statuses: Vec<String> = listed(&env)
        .await
        .iter()
        .map(|item| item["status"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(statuses, ["PENDING", "EXPIRED"]);
    let actions: Vec<String> = sqlx::query_scalar(
        "SELECT action_code FROM penfii.audit_entries WHERE action_code LIKE 'invitation.%' ORDER BY occurred_at, id",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        actions,
        [
            "invitation.created",
            "invitation.reissued",
            "invitation.created"
        ]
    );

    // A revoked invitation is closed: inviting again makes a new one.
    let id = third.body["id"].clone();
    let revoked = env
        .call(
            &env.owner,
            "DELETE",
            &format!("{}/{}", invitations_url(&env), id.as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT);
    let fourth = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(fourth.status, StatusCode::CREATED);
    assert_ne!(fourth.body["id"], id);
    assert_eq!(listed(&env).await.len(), 3);
    // Neither a revoked nor an accepted invitation can be sent again.
    assert_eq!(reissue(&env, &id).await.status, StatusCode::CONFLICT);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_database_allows_one_open_invitation_per_address(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let first = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(first.status, StatusCode::CREATED);
    let duplicate = sqlx::query(
        "INSERT INTO penfii.workspace_invitations (id, workspace_id, email_key, role, token_hash, expires_at, created_by)
         VALUES ($1, $2, 'guest@penfii.test', 'MEMBER', $3, now() + interval '1 day', $4)",
    )
    .bind(Uuid::new_v4())
    .bind(env.ws)
    .bind(vec![1u8; 32])
    .bind(env.owner.id)
    .execute(&env.pool)
    .await;
    assert!(duplicate.is_err(), "a second open invitation was stored");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn simultaneous_invitations_of_one_address_end_as_one_row(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let calls = (0..8).map(|_| env.invite(&env.owner, "race@penfii.test", "MEMBER"));
    let replies = futures_util::future::join_all(calls).await;
    let mut created = Vec::new();
    for reply in &replies {
        match reply.status {
            StatusCode::CREATED => created.push(reply.body["inviteToken"].clone()),
            // The others find the invitation of the winner and replace nothing.
            StatusCode::CONFLICT => assert_eq!(reply.body["code"], "invitation_open"),
            other => panic!("{other} {}", reply.body),
        }
    }
    assert_eq!(created.len(), 1, "exactly one request makes the invitation");
    assert_eq!(listed(&env).await.len(), 1);
    // And its link is the one that works.
    assert_eq!(preview(&env, &created[0]).await, StatusCode::OK);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_admin_does_not_reissue_an_invitation_for_an_admin(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let admin = env.person("admin", "ADMIN").await;
    let member = env.person("member", "MEMBER").await;
    let admin_invite = env
        .invite(&env.owner, "future-admin@penfii.test", "ADMIN")
        .await;
    let plain_invite = env.invite(&env.owner, "plain@penfii.test", "MEMBER").await;
    assert_eq!(
        reissue_as(&env, &admin, &admin_invite.body["id"])
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    // Not by inviting the same address with the plain role either.
    assert_eq!(
        env.invite(&admin, "future-admin@penfii.test", "MEMBER")
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        reissue_as(&env, &member, &plain_invite.body["id"])
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        reissue_as(&env, &admin, &plain_invite.body["id"])
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        reissue(&env, &admin_invite.body["id"]).await.status,
        StatusCode::OK
    );
    assert_eq!(
        reissue(&env, &json!(Uuid::new_v4().to_string()))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn with_smtp_the_same_link_is_mailed_in_the_server_language(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let env = common::Env::with_mailer(pool, smtp.mailer(Duration::from_secs(5))).await;
    let info = call(&env.app, "GET", "/v1/server-info", None, None).await;
    assert!(
        info.body["features"]
            .as_array()
            .unwrap()
            .contains(&json!("email"))
    );

    let sent = env.invite(&env.owner, "Guest@Penfii.test", "MEMBER").await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["emailStatus"], "SENT");
    let token = sent.body["inviteToken"].as_str().unwrap();
    let mails = smtp.received();
    assert_eq!(mails.len(), 1);
    assert_eq!(mails[0].to, "guest@penfii.test");
    // The link starts with the public origin; the default language is Korean.
    assert!(
        mails[0]
            .text()
            .contains(&format!("https://penfii.example.com/invite/{token}")),
        "{}",
        mails[0].data
    );
    assert!(mails[0].text().contains("초대"));
    let items = listed(&env).await;
    assert_eq!(items[0]["emailStatus"], "SENT");
    assert!(items[0]["emailAttemptedAt"].is_string());
    assert!(items[0]["emailError"].is_null());

    // With the server language set to English the mail is English.
    sqlx::query("UPDATE penfii.instance_settings SET default_locale = 'en-US'")
        .execute(&env.pool)
        .await
        .unwrap();
    let again = env.invite(&env.owner, "other@penfii.test", "MEMBER").await;
    assert_eq!(again.body["emailStatus"], "SENT");
    assert!(smtp.received()[1].text().contains("invited you"));

    // Neither the audit log nor the invitation row keeps the link.
    let stored: String = sqlx::query_scalar(
        "SELECT COALESCE(string_agg(data::text, ' '), '') FROM penfii.audit_entries",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(!stored.contains(token));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_mail_leaves_a_working_invitation_that_can_be_sent_again(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Refuse).await;
    let env = common::Env::with_mailer(pool, smtp.mailer(Duration::from_secs(5))).await;
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["emailStatus"], "FAILED");
    let error = sent.body["emailError"].as_str().unwrap();
    assert_eq!(error, "the SMTP server refused the message");
    assert!(!error.contains("127.0.0.1") && !error.contains("550"));

    // The invitation itself is untouched by the failure.
    let items = listed(&env).await;
    assert_eq!(items[0]["status"], "PENDING");
    assert_eq!(items[0]["emailStatus"], "FAILED");
    assert_eq!(items[0]["emailError"], error);
    assert_eq!(
        preview(&env, &sent.body["inviteToken"]).await,
        StatusCode::OK
    );

    // The server recovers: "send again" gives a new link, mails it and kills the old one.
    smtp.set(Mode::Accept);
    let retried = reissue(&env, &sent.body["id"]).await;
    assert_eq!(retried.status, StatusCode::OK, "{}", retried.body);
    assert_eq!(retried.body["emailStatus"], "SENT");
    assert_eq!(retried.body["reissued"], true);
    assert_eq!(
        preview(&env, &sent.body["inviteToken"]).await,
        StatusCode::NOT_FOUND
    );
    let token = retried.body["inviteToken"].as_str().unwrap();
    assert_eq!(smtp.received().len(), 1);
    assert!(smtp.received()[0].text().contains(token));
    let accepted = call(
        &env.app,
        "POST",
        "/v1/invitations/accept",
        None,
        Some(json!({"token": token, "displayName": "Guest", "password": PASSWORD})),
    )
    .await;
    assert_eq!(accepted.status, StatusCode::CREATED);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_server_that_does_not_answer_fails_the_mail_in_time_and_not_the_invitation(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Hang).await;
    let env = common::Env::with_mailer(pool, smtp.mailer(Duration::from_secs(1))).await;
    let started = std::time::Instant::now();
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["emailStatus"], "FAILED");
    assert_eq!(
        sent.body["emailError"],
        "the SMTP server did not answer in time"
    );
    assert_eq!(
        preview(&env, &sent.body["inviteToken"]).await,
        StatusCode::OK
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_late_result_does_not_overwrite_the_state_of_a_newer_link(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    // The mailer's own time limit is only a hang guard here: the test decides when the slow mail fails.
    let mailer = smtp
        .mailer(Duration::from_secs(60))
        .with_answer_wait(Duration::from_secs(60));
    let env = common::Env::with_mailer(pool, mailer).await;
    // The invitation exists; its first "send again" hangs at the SMTP server, and a second one, made
    // while the first is still waiting there (its new link is stored), is quick. The slow mail fails
    // only after the quick one has stored its state, so its result is late.
    let made = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    smtp.next(Mode::Hang);
    let slow = reissue(&env, &made.body["id"]);
    let quick = async {
        smtp.hanging().await;
        let quick = reissue(&env, &made.body["id"]).await;
        smtp.release_hung();
        quick
    };
    let (slow, quick) = tokio::join!(slow, quick);
    assert_eq!(quick.body["emailStatus"], "SENT", "{}", quick.body);
    // The slow request reports its own failure to its caller ...
    assert_eq!(slow.body["emailStatus"], "FAILED");
    // ... but the stored state belongs to the link that is current now.
    let items = listed(&env).await;
    assert_eq!(items[0]["emailStatus"], "SENT");
    assert_eq!(
        preview(&env, &quick.body["inviteToken"]).await,
        StatusCode::OK
    );
    assert_eq!(
        preview(&env, &slow.body["inviteToken"]).await,
        StatusCode::NOT_FOUND
    );
}

/// PFI-238: the request waits only briefly for the mail server; the send goes on and records its result.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_slow_server_is_answered_pending_and_the_result_is_recorded(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::HoldThenAccept).await;
    let mailer = smtp
        .mailer(Duration::from_secs(60))
        .with_answer_wait(Duration::ZERO);
    let env = common::Env::with_mailer(pool, mailer.clone()).await;

    for (mode, address, status, error) in [
        (
            Mode::HoldThenAccept,
            "taken@penfii.test",
            "SENT",
            Value::Null,
        ),
        (
            Mode::HoldThenRefuse,
            "refused@penfii.test",
            "FAILED",
            json!("the SMTP server refused the message"),
        ),
    ] {
        smtp.set(mode);
        let sent = env.invite(&env.owner, address, "MEMBER").await;
        assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
        assert_eq!(sent.body["emailStatus"], "PENDING", "{}", sent.body);
        assert_eq!(
            preview(&env, &sent.body["inviteToken"]).await,
            StatusCode::OK
        );
        let items = listed(&env).await;
        assert_eq!(items[0]["emailStatus"], "PENDING", "{}", items[0]);
        smtp.hanging().await;
        smtp.release_hung();
        assert_eq!(mailer.drain(Duration::from_secs(60)).await, 0);
        let items = listed(&env).await;
        assert_eq!(items[0]["emailStatus"], status, "{}", items[0]);
        assert_eq!(items[0]["emailError"], error);
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_result_of_a_replaced_link_is_dropped(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let mailer = smtp
        .mailer(Duration::from_secs(60))
        .with_answer_wait(Duration::ZERO);
    let env = common::Env::with_mailer(pool, mailer.clone()).await;
    smtp.next(Mode::HoldThenRefuse);
    let first = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(first.body["emailStatus"], "PENDING", "{}", first.body);
    smtp.hanging().await;
    // Nothing holds the second mail, so its answer may already say SENT. The first is let go only once the result of the
    // second is recorded.
    let second = reissue(&env, &first.body["id"]).await;
    assert_eq!(second.status, StatusCode::OK, "{}", second.body);
    tokio::time::timeout(Duration::from_secs(60), async {
        while listed(&env).await[0]["emailStatus"] != "SENT" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the second mail is sent");
    smtp.release_hung();
    assert_eq!(mailer.drain(Duration::from_secs(60)).await, 0);
    let items = listed(&env).await;
    assert_eq!(items[0]["emailStatus"], "SENT", "{}", items[0]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_result_that_was_never_recorded_is_failed_after_a_while(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let env = common::Env::with_mailer(pool, smtp.mailer(Duration::from_secs(60))).await;
    let made = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(made.body["emailStatus"], "SENT", "{}", made.body);
    let lost = "the delivery result was not recorded";
    // As a process leaves it that stopped while it was sending; the last row is from before the state was kept.
    for (attempted, status, error) in [
        (Some(100), json!("PENDING"), Value::Null),
        (Some(151), json!("FAILED"), json!(lost)),
        (None, Value::Null, Value::Null),
    ] {
        sqlx::query(
            "UPDATE penfii.workspace_invitations SET email_status = NULL, email_error = NULL,
                    email_attempted_at = now() - make_interval(secs => $1::int)",
        )
        .bind(attempted)
        .execute(&env.pool)
        .await
        .unwrap();
        let items = listed(&env).await;
        assert_eq!(items[0]["emailStatus"], status, "{attempted:?}");
        assert_eq!(items[0]["emailError"], error, "{attempted:?}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_expired_invitation_does_not_stand_in_the_way_of_a_new_one(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let admin = env.person("admin", "ADMIN").await;
    let expire = || async {
        sqlx::query("UPDATE penfii.workspace_invitations SET expires_at = now() - interval '1 day' WHERE revoked_at IS NULL AND accepted_at IS NULL")
            .execute(&env.pool)
            .await
            .unwrap();
    };

    // An admin invitation that nobody used and that ran out.
    let old = env.invite(&env.owner, "later@penfii.test", "ADMIN").await;
    assert_eq!(old.status, StatusCode::CREATED);
    // While it is active, an admin still does not take it over.
    assert_eq!(
        env.invite(&admin, "later@penfii.test", "MEMBER")
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    expire().await;
    // An expired invitation cannot be revoked (it is not pending) ...
    let revoke = env
        .call(
            &env.owner,
            "DELETE",
            &format!(
                "{}/{}",
                invitations_url(&env),
                old.body["id"].as_str().unwrap()
            ),
            None,
        )
        .await;
    assert_eq!(revoke.status, StatusCode::CONFLICT);
    // ... and it no longer blocks a new invitation, not even one an admin makes for a plain member.
    let fresh = env.invite(&admin, "later@penfii.test", "MEMBER").await;
    assert_eq!(fresh.status, StatusCode::CREATED, "{}", fresh.body);
    assert_eq!(fresh.body["reissued"], false);
    assert_ne!(fresh.body["id"], old.body["id"]);
    assert_eq!(fresh.body["role"], "MEMBER");

    // The old one stays in the list as expired (not as revoked), the new one is pending.
    let items = listed(&env).await;
    let status_of = |id: &Value| {
        items
            .iter()
            .find(|item| item["id"] == *id)
            .map(|item| item["status"].clone())
    };
    assert_eq!(status_of(&old.body["id"]), Some(json!("EXPIRED")));
    assert_eq!(status_of(&fresh.body["id"]), Some(json!("PENDING")));
    assert_eq!(
        preview(&env, &old.body["inviteToken"]).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        preview(&env, &fresh.body["inviteToken"]).await,
        StatusCode::OK
    );
    // The database still holds one open row for the address, and it is the new one.
    let open: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM penfii.workspace_invitations WHERE email_key = 'later@penfii.test' AND accepted_at IS NULL AND revoked_at IS NULL",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        open,
        [Uuid::parse_str(fresh.body["id"].as_str().unwrap()).unwrap()]
    );

    // The active invitation is not replaced by inviting the address again, and an admin still has
    // nothing to do with an invitation for an owner or admin.
    let again = env.invite(&admin, "later@penfii.test", "MEMBER").await;
    assert_eq!(
        (
            again.status,
            &again.body["code"],
            &again.body["invitationId"]
        ),
        (
            StatusCode::CONFLICT,
            &json!("invitation_open"),
            &fresh.body["id"]
        )
    );
    assert_eq!(
        preview(&env, &fresh.body["inviteToken"]).await,
        StatusCode::OK
    );

    // "New link" on an expired invitation is still the way to send that very invitation again.
    expire().await;
    let revived = reissue(&env, &fresh.body["id"]).await;
    assert_eq!(revived.status, StatusCode::OK, "{}", revived.body);
    assert_eq!(
        preview(&env, &revived.body["inviteToken"]).await,
        StatusCode::OK
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn simultaneous_invitations_over_an_expired_one_end_as_one_open_row(pool: PgPool) {
    let env = common::Env::new(pool).await;
    env.invite(&env.owner, "race@penfii.test", "MEMBER").await;
    sqlx::query("UPDATE penfii.workspace_invitations SET expires_at = now() - interval '1 day'")
        .execute(&env.pool)
        .await
        .unwrap();
    let calls = (0..8).map(|_| env.invite(&env.owner, "race@penfii.test", "MEMBER"));
    for reply in futures_util::future::join_all(calls).await {
        assert!(
            matches!(reply.status, StatusCode::CREATED | StatusCode::CONFLICT),
            "{}",
            reply.body
        );
    }
    let open: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workspace_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(open, 1);
}

async fn invite_keyed(env: &common::Env, email: &str, key: &str) -> common::Reply {
    common::send(
        &env.app,
        common::request(
            "POST",
            &invitations_url(env),
            Some(&env.owner.cookie),
            Some(key),
            Some(json!({"email": email, "role": "MEMBER"})),
        ),
    )
    .await
}

async fn reissue_keyed(env: &common::Env, id: &Value, key: &str) -> common::Reply {
    common::send(
        &env.app,
        common::request(
            "POST",
            &format!("{}/{}/reissue", invitations_url(env), id.as_str().unwrap()),
            Some(&env.owner.cookie),
            Some(key),
            None,
        ),
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_link_starts_with_the_service_address_and_is_shown_only_when_it_is_made(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    let token = sent.body["inviteToken"].as_str().unwrap();
    assert_eq!(
        sent.body["inviteLink"],
        json!(format!("https://penfii.example.com/invite/{token}"))
    );
    assert!(sent.body.get("linkProblem").is_none());
    let again = reissue(&env, &sent.body["id"]).await;
    let new_token = again.body["inviteToken"].as_str().unwrap();
    assert_eq!(
        again.body["inviteLink"],
        json!(format!("https://penfii.example.com/invite/{new_token}"))
    );
    // The list never shows a token or a link, whatever the address the administrator used.
    let list = call(
        &env.app,
        "GET",
        &invitations_url(&env),
        Some(&env.owner.cookie),
        None,
    )
    .await;
    let text = list.body.to_string();
    assert!(!text.contains(token) && !text.contains(new_token) && !text.contains("/invite/"));
}

async fn no_link_without_a_usable_address(pool: PgPool, address: Option<&str>, problem: &str) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let env =
        common::Env::with_service_address(pool, address, Some(smtp.mailer(Duration::from_secs(5))))
            .await;
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(
        sent.status,
        StatusCode::CREATED,
        "{address:?} {}",
        sent.body
    );
    assert!(sent.body.get("inviteLink").is_none(), "{address:?}");
    assert_eq!(sent.body["linkProblem"], problem, "{address:?}");
    // No mail goes out with a link nobody can open, and the failure is told, not hidden.
    assert!(smtp.received().is_empty(), "{address:?}");
    assert_eq!(sent.body["emailStatus"], "FAILED");
    // The invitation itself stands.
    assert_eq!(listed(&env).await[0]["status"], "PENDING");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_unset_service_address_gives_an_invitation_without_a_link(pool: PgPool) {
    no_link_without_a_usable_address(pool, None, "public_url_not_set").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_loopback_service_address_gives_an_invitation_without_a_link(pool: PgPool) {
    no_link_without_a_usable_address(pool, Some("http://127.0.0.1:8080"), "public_url_loopback")
        .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_plain_http_service_address_gives_an_invitation_without_a_link(pool: PgPool) {
    no_link_without_a_usable_address(
        pool,
        Some("http://192.168.1.10:8080"),
        "public_url_insecure_http",
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn without_e_mail_and_without_a_usable_address_the_invitation_is_not_an_error(pool: PgPool) {
    let env = common::Env::with_service_address(pool, Some("http://localhost:8080"), None).await;
    let sent = env.invite(&env.owner, "guest@penfii.test", "MEMBER").await;
    assert_eq!(sent.status, StatusCode::CREATED, "{}", sent.body);
    assert_eq!(sent.body["emailStatus"], "NOT_CONFIGURED");
    assert_eq!(sent.body["linkProblem"], "public_url_loopback");
    assert!(sent.body.get("inviteLink").is_none());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retried_request_returns_the_invitation_without_a_link_and_voids_nothing(pool: PgPool) {
    let env = common::Env::new(pool).await;
    let first = invite_keyed(&env, "guest@penfii.test", "retry-create-1").await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    let token = first.body["inviteToken"].as_str().unwrap().to_string();
    let retry = invite_keyed(&env, "guest@penfii.test", "retry-create-1").await;
    assert_eq!(retry.status, StatusCode::CREATED, "{}", retry.body);
    assert_eq!(retry.body["id"], first.body["id"]);
    assert!(retry.body.get("inviteToken").is_none() && retry.body.get("inviteLink").is_none());
    assert_eq!(retry.body["linkProblem"], "link_not_recoverable");
    // The link of the first answer still works, and there is still one invitation.
    assert_eq!(preview(&env, &json!(token)).await, StatusCode::OK);
    assert_eq!(listed(&env).await.len(), 1);

    // The same key for another request is a conflict, not a replay.
    let other = invite_keyed(&env, "other@penfii.test", "retry-create-1").await;
    assert_eq!(other.status, StatusCode::CONFLICT);
    assert_eq!(other.body["code"], "idempotency_conflict");

    // A retried re-issue does not void the link the first re-issue handed out.
    let reissued = reissue_keyed(&env, &first.body["id"], "retry-reissue-1").await;
    assert_eq!(reissued.status, StatusCode::OK, "{}", reissued.body);
    let new_token = reissued.body["inviteToken"].as_str().unwrap().to_string();
    let retried = reissue_keyed(&env, &first.body["id"], "retry-reissue-1").await;
    assert_eq!(retried.status, StatusCode::OK, "{}", retried.body);
    assert!(retried.body.get("inviteLink").is_none());
    assert_eq!(retried.body["linkProblem"], "link_not_recoverable");
    assert_eq!(preview(&env, &json!(new_token)).await, StatusCode::OK);

    // No receipt, audit entry or other stored text holds a secret or a link.
    for table in ["penfii.commands", "penfii.audit_entries"] {
        let stored: String = sqlx::query_scalar(&format!(
            "SELECT COALESCE(string_agg(t::text, ' '), '') FROM {table} t"
        ))
        .fetch_one(&env.pool)
        .await
        .unwrap();
        for secret in [&token, &new_token] {
            assert!(!stored.contains(secret.as_str()), "{table} holds a secret");
        }
        assert!(!stored.contains("/invite/"), "{table} holds a link");
    }
}

/// PFI-238: a retry with the same key reads the delivery state as the list does, not as the row holds it: the row has
/// no state while the mail is on its way, and none for good when the process stopped before it could record one.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retried_request_reads_a_mail_on_its_way_as_pending_and_a_lost_one_as_failed(
    pool: PgPool,
) {
    let smtp = FakeSmtp::start(Mode::HoldThenAccept).await;
    let mailer = smtp
        .mailer(Duration::from_secs(60))
        .with_answer_wait(Duration::ZERO);
    let env = common::Env::with_mailer(pool, mailer.clone()).await;
    let first = invite_keyed(&env, "guest@penfii.test", "retry-pending-1").await;
    assert_eq!(first.body["emailStatus"], "PENDING", "{}", first.body);
    smtp.hanging().await;

    let retry = invite_keyed(&env, "guest@penfii.test", "retry-pending-1").await;
    assert_eq!(retry.body["id"], first.body["id"], "{}", retry.body);
    assert_eq!(retry.body["emailStatus"], "PENDING", "{}", retry.body);
    assert!(retry.body.get("emailError").is_none_or(Value::is_null));

    sqlx::query(
        "UPDATE penfii.workspace_invitations
         SET email_attempted_at = now() - interval '151 seconds'",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    let lost = invite_keyed(&env, "guest@penfii.test", "retry-pending-1").await;
    assert_eq!(lost.body["emailStatus"], "FAILED", "{}", lost.body);
    assert_eq!(
        lost.body["emailError"],
        "the delivery result was not recorded"
    );

    smtp.release_hung();
    assert_eq!(mailer.drain(Duration::from_secs(60)).await, 0);
    let sent = invite_keyed(&env, "guest@penfii.test", "retry-pending-1").await;
    assert_eq!(sent.body["emailStatus"], "SENT", "{}", sent.body);
}
