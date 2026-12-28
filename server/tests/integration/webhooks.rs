//! Incoming webhooks: management, both credentials, and posting through the shared message path.

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::PgPool;

use crate::common::{self, Env, send};

type HmacSha256 = Hmac<Sha256>;

fn sign(secret: &str, timestamp: i64, body: &str) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{timestamp}.").as_bytes());
    mac.update(body.as_bytes());
    format!("v1={}", hex::encode(mac.finalize().into_bytes()))
}

async fn post_hook(
    env: &Env,
    credential: &str,
    body: &str,
    extra: &[(&str, &str)],
    peer: Option<SocketAddr>,
) -> common::Reply {
    let mut builder = Request::builder()
        .method("POST")
        .uri(format!("/v1/hooks/{credential}"))
        .header("content-type", "application/json");
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }
    let mut request = builder.body(Body::from(body.to_string())).unwrap();
    if let Some(peer) = peer {
        request.extensions_mut().insert(ConnectInfo(peer));
    }
    send(&env.app, request).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn webhooks_are_issued_and_post_as_the_integration_actor(pool: PgPool) {
    let env = Env::new(pool).await;
    let member = env.person("member", "MEMBER").await;
    let channel = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(serde_json::json!({"name": "hooks", "visibility": "PUBLIC"})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap();

    let denied = env
        .call(
            &member,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({"name": "nope", "authMode": "URL_SECRET", "displayName": "Nope"})),
        )
        .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.body);

    let url = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({
                "name": "deploys",
                "authMode": "URL_SECRET",
                "displayName": "Deploy Bot"
            })),
        )
        .await;
    assert_eq!(url.status, StatusCode::CREATED, "{}", url.body);
    let url_secret = url.body["secret"].as_str().unwrap().to_string();
    let url_hook = url.body["webhook"]["id"].as_str().unwrap().to_string();
    let actor_id = url.body["webhook"]["actorId"].as_str().unwrap().to_string();
    assert_eq!(url.body["webhook"]["authMode"], "URL_SECRET");

    let signed = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({
                "name": "builds",
                "authMode": "SIGNATURE",
                "actorId": actor_id
            })),
        )
        .await;
    assert_eq!(signed.status, StatusCode::CREATED, "{}", signed.body);
    let sig_secret = signed.body["secret"].as_str().unwrap().to_string();
    let sig_hook = signed.body["webhook"]["id"].as_str().unwrap().to_string();
    assert_eq!(signed.body["webhook"]["actorId"], actor_id);

    let missing_kek = penfii_core::webhooks::create_webhook(
        &env.pool,
        env.owner.id,
        penfii_core::webhooks::NewWebhook {
            channel_id: channel_id.parse().unwrap(),
            name: "needs-key",
            auth_mode: "SIGNATURE",
            actor_id: None,
            display_name: Some("Other Bot"),
            kek: None,
        },
    )
    .await;
    assert!(
        matches!(missing_kek, Err(penfii_core::CoreError::Conflict { code, .. }) if code == "webhook_kek_unconfigured"),
        "{missing_kek:?}"
    );

    let list = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/channels/{channel_id}/webhooks"),
            None,
        )
        .await;
    assert_eq!(list.status, StatusCode::OK, "{}", list.body);
    let listed = list.body.to_string();
    assert!(!listed.contains(&url_secret));
    assert!(!listed.contains(&sig_secret));
    assert_eq!(list.body["items"].as_array().unwrap().len(), 2);

    let body = r#"{"text":"shipped"}"#;
    let posted = post_hook(
        &env,
        &url_secret,
        body,
        &[("cookie", env.owner.cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(posted.status, StatusCode::CREATED, "{}", posted.body);
    assert_eq!(posted.body["authorId"], actor_id);
    assert_eq!(posted.body["authorKind"], "INTEGRATION");
    assert_eq!(posted.body["authorDisplayName"], "Deploy Bot");
    assert_ne!(posted.body["authorId"], env.owner.id.to_string());
    let message_id = posted.body["id"].as_str().unwrap().to_string();

    let forged = post_hook(
        &env,
        &url_secret,
        r#"{"text":"nope","channelId":"00000000-0000-0000-0000-000000000000"}"#,
        &[],
        None,
    )
    .await;
    assert_eq!(forged.status, StatusCode::BAD_REQUEST, "{}", forged.body);

    let now = Utc::now().timestamp();
    let signed_body = r#"{"text":"built"}"#;
    let signature = sign(&sig_secret, now, signed_body);
    let signed_post = post_hook(
        &env,
        &sig_hook,
        signed_body,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &signature),
            ("x-penfii-delivery", "delivery-1"),
        ],
        None,
    )
    .await;
    assert_eq!(
        signed_post.status,
        StatusCode::CREATED,
        "{}",
        signed_post.body
    );
    assert_eq!(signed_post.body["authorId"], actor_id);
    let replay = post_hook(
        &env,
        &sig_hook,
        signed_body,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &signature),
            ("x-penfii-delivery", "delivery-1"),
        ],
        None,
    )
    .await;
    assert_eq!(replay.status, StatusCode::CREATED, "{}", replay.body);
    assert_eq!(replay.body["id"], signed_post.body["id"]);

    let other = r#"{"text":"built again"}"#;
    let other_sig = sign(&sig_secret, now, other);
    let conflict = post_hook(
        &env,
        &sig_hook,
        other,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &other_sig),
            ("x-penfii-delivery", "delivery-1"),
        ],
        None,
    )
    .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT, "{}", conflict.body);
    assert_eq!(conflict.body["code"], "idempotency_conflict");

    let stale = sign(&sig_secret, now - 301, signed_body);
    let stale_post = post_hook(
        &env,
        &sig_hook,
        signed_body,
        &[
            ("x-penfii-timestamp", &(now - 301).to_string()),
            ("x-penfii-signature", &stale),
        ],
        None,
    )
    .await;
    let tampered = post_hook(
        &env,
        &sig_hook,
        r#"{"text":"built "}"#,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &signature),
        ],
        None,
    )
    .await;
    let unknown = post_hook(&env, "not-a-real-token", body, &[], None).await;
    assert_eq!(stale_post.status, StatusCode::UNAUTHORIZED);
    assert_eq!(tampered.status, StatusCode::UNAUTHORIZED);
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
    assert_eq!(stale_post.body, unknown.body);
    assert_eq!(tampered.body, unknown.body);
    assert!(!stale_post.body.to_string().contains(&sig_secret));

    let rotated = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{url_hook}/rotate"),
            None,
        )
        .await;
    assert_eq!(rotated.status, StatusCode::OK, "{}", rotated.body);
    let new_secret = rotated.body["secret"].as_str().unwrap().to_string();
    assert_ne!(new_secret, url_secret);
    let old = post_hook(&env, &url_secret, body, &[], None).await;
    let fresh = post_hook(&env, &new_secret, body, &[], None).await;
    assert_eq!(old.status, StatusCode::UNAUTHORIZED, "{}", old.body);
    assert_eq!(fresh.status, StatusCode::CREATED, "{}", fresh.body);
    assert_eq!(old.body, unknown.body);

    let revoked = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{url_hook}/revoke"),
            None,
        )
        .await;
    assert_eq!(revoked.status, StatusCode::OK, "{}", revoked.body);
    assert_eq!(revoked.body["revoked"], true);
    let after_revoke = post_hook(&env, &new_secret, body, &[], None).await;
    assert_eq!(after_revoke.status, StatusCode::UNAUTHORIZED);
    assert_eq!(after_revoke.body, unknown.body);

    sqlx::query("UPDATE penfii.integration_actors SET disabled_at = now() WHERE user_id = $1")
        .bind(actor_id.parse::<uuid::Uuid>().unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    let disabled = post_hook(
        &env,
        &sig_hook,
        signed_body,
        &[
            ("x-penfii-timestamp", &Utc::now().timestamp().to_string()),
            (
                "x-penfii-signature",
                &sign(&sig_secret, Utc::now().timestamp(), signed_body),
            ),
        ],
        None,
    )
    .await;
    assert_eq!(disabled.status, StatusCode::UNAUTHORIZED);
    assert_eq!(disabled.body, unknown.body);

    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id = $1")
        .bind(actor_id.parse::<uuid::Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let (login_status, cookie) = common::login(&env.app, &email, "whatever-password").await;
    assert_eq!(login_status, StatusCode::UNAUTHORIZED);
    assert!(cookie.is_none());
    let member_insert = sqlx::query(
        "INSERT INTO penfii.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'MEMBER')",
    )
    .bind(env.ws)
    .bind(actor_id.parse::<uuid::Uuid>().unwrap())
    .execute(&env.pool)
    .await;
    assert!(member_insert.is_err(), "integration actors cannot join");

    let human = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/conversations/{channel_id}/messages"),
            Some(serde_json::json!({
                "bodyMd": "from a person",
                "threadRootId": null,
                "replyToId": null
            })),
        )
        .await;
    assert_eq!(human.status, StatusCode::CREATED, "{}", human.body);
    assert_eq!(human.body["authorKind"], "HUMAN");
    assert_eq!(human.body["authorId"], env.owner.id.to_string());

    let (actor_kind, webhook_id): (String, String) = sqlx::query_as(
        "SELECT actor_kind, security_context->>'webhookId'
         FROM penfii.domain_events
         WHERE event_kind = 'message.created' AND target_id = $1",
    )
    .bind(message_id.parse::<uuid::Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(actor_kind, "INTEGRATION");
    assert_eq!(webhook_id, url_hook);

    let changes = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/conversations/{channel_id}/changes?limit=50"),
            None,
        )
        .await;
    assert_eq!(changes.status, StatusCode::OK, "{}", changes.body);
    assert!(
        changes.body.as_array().unwrap().iter().any(|change| {
            change["messageId"] == message_id && change["changeKind"] == "message.created"
        }),
        "{}",
        changes.body
    );

    let audits: Vec<(String, serde_json::Value)> = sqlx::query_as(
        "SELECT action_code, data FROM penfii.audit_entries
         WHERE action_code LIKE 'webhook.%' ORDER BY occurred_at",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    let actions: Vec<&str> = audits.iter().map(|(action, _)| action.as_str()).collect();
    assert!(actions.contains(&"webhook.created"));
    assert!(actions.contains(&"webhook.rotated"));
    assert!(actions.contains(&"webhook.revoked"));
    for (_, data) in &audits {
        let text = data.to_string();
        assert!(!text.contains(&url_secret));
        assert!(!text.contains(&sig_secret));
        assert!(!text.contains(&new_secret));
    }

    let dm = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/dms", env.ws),
            Some(serde_json::json!({"userIds": [env.owner.id, member.id]})),
        )
        .await;
    assert_eq!(dm.status, StatusCode::CREATED, "{}", dm.body);
    let on_dm = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{}/webhooks", dm.body["id"].as_str().unwrap()),
            Some(serde_json::json!({"name": "dm", "authMode": "URL_SECRET", "displayName": "Dm Bot"})),
        )
        .await;
    assert_eq!(on_dm.status, StatusCode::NOT_FOUND, "{}", on_dm.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_team_rejects_the_post_and_the_body_is_limited(pool: PgPool) {
    let env = Env::new(pool).await;
    let team = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/teams", env.ws),
            Some(serde_json::json!({"name": "Ship", "members": [{"userId": env.owner.id, "role": "MANAGER"}]})),
        )
        .await;
    assert_eq!(team.status, StatusCode::CREATED, "{}", team.body);
    let team_id = team.body["id"].as_str().unwrap();
    let project = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/projects", env.ws),
            Some(serde_json::json!({"name": "Ship", "teamIds": [team_id]})),
        )
        .await;
    assert_eq!(project.status, StatusCode::CREATED, "{}", project.body);
    let project_id = project.body["id"].as_str().unwrap();
    let channel = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(serde_json::json!({
                "name": "releases",
                "visibility": "PUBLIC",
                "projectId": project_id,
                "teamId": team_id
            })),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap();
    let created = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(
                serde_json::json!({"name": "rel", "authMode": "URL_SECRET", "displayName": "Rel"}),
            ),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let secret = created.body["secret"].as_str().unwrap();

    let archived = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/teams/{team_id}/archive", env.ws),
            Some(serde_json::json!({})),
        )
        .await;
    assert_eq!(archived.status, StatusCode::OK, "{}", archived.body);
    let blocked = post_hook(&env, secret, r#"{"text":"later"}"#, &[], None).await;
    assert_eq!(blocked.status, StatusCode::CONFLICT, "{}", blocked.body);
    assert_eq!(blocked.body["code"], "channel_read_only");

    let huge = format!(r#"{{"text":"{}"}}"#, "x".repeat(70_000));
    let limited = post_hook(&env, secret, &huge, &[], None).await;
    assert_eq!(limited.status, StatusCode::BAD_REQUEST, "{}", limited.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn posts_are_limited_per_webhook_and_auth_failures_per_address(pool: PgPool) {
    let env = Env::new(pool).await;
    let channel = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(serde_json::json!({"name": "limits", "visibility": "PUBLIC"})),
        )
        .await;
    let channel_id = channel.body["id"].as_str().unwrap();
    let created = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({"name": "fast", "authMode": "URL_SECRET", "displayName": "Fast"})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let secret = created.body["secret"].as_str().unwrap();
    for n in 0..60 {
        let reply = post_hook(
            &env,
            secret,
            &format!(r#"{{"text":"n{n}"}}"#),
            &[("x-penfii-delivery", &format!("n{n}"))],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{n} {}", reply.body);
    }
    let limited = post_hook(
        &env,
        secret,
        r#"{"text":"over"}"#,
        &[("x-penfii-delivery", "over")],
        None,
    )
    .await;
    assert_eq!(
        limited.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        limited.body
    );
    assert_eq!(limited.body["code"], "rate_limited");
    assert!(retry_after(&limited) >= 1);

    let peer: SocketAddr = "203.0.113.9:4242".parse().unwrap();
    for _ in 0..30 {
        let reply = post_hook(&env, "nope", r#"{"text":"x"}"#, &[], Some(peer)).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{}", reply.body);
    }
    let locked = post_hook(&env, "nope", r#"{"text":"x"}"#, &[], Some(peer)).await;
    assert_eq!(
        locked.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        locked.body
    );
    assert_eq!(locked.body["code"], "rate_limited");
    assert_eq!(
        u64::from(retry_after(&locked)),
        locked.body["retryAfterSeconds"].as_u64().unwrap()
    );
}

fn retry_after(reply: &crate::common::Reply) -> u32 {
    reply.header("retry-after").unwrap().parse().unwrap()
}

/// A channel with one URL-secret webhook; returns the channel id and the credential for the URL.
async fn channel_with_hook(env: &Env, name: &str) -> (String, String) {
    let channel = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(serde_json::json!({"name": name, "visibility": "PUBLIC"})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap().to_string();
    let created = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({"name": name, "authMode": "URL_SECRET", "displayName": "Bot"})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    (
        channel_id,
        created.body["secret"].as_str().unwrap().to_string(),
    )
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_is_read_only_when_the_post_asks_for_it(pool: PgPool) {
    let env = Env::new(pool).await;
    let (_, secret) = channel_with_hook(&env, "md").await;
    let sample = "# Report\n\n**bold** and `code`\n\n- one\n- two\n\n[notice](https://example.com/a?x=1&y=2)";

    // Without `format`, and with `format: plain`, the text is what was written: nothing is read as Markdown.
    let plain = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": sample}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.body);
    assert_eq!(plain.body["authorKind"], "INTEGRATION");
    // Plain text is stored escaped, so it renders literally: the heading marker, the emphasis and the link stay text.
    let literal = penfii_core::legacy_markdown::escape_plain(sample);
    assert_eq!(plain.body["bodyMd"], serde_json::json!(literal));
    assert_ne!(plain.body["bodyMd"], serde_json::json!(sample));
    let explicit = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": sample, "format": "plain"}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(explicit.status, StatusCode::CREATED, "{}", explicit.body);
    assert_eq!(explicit.body["bodyMd"], plain.body["bodyMd"]);

    let markdown = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": sample, "format": "markdown"}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(markdown.status, StatusCode::CREATED, "{}", markdown.body);
    assert_eq!(markdown.body["authorKind"], "INTEGRATION");
    // Markdown is stored exactly as sent: the server never rewrites a post (CONTRACT 5.1).
    assert_eq!(markdown.body["bodyMd"], serde_json::json!(sample));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_keeps_what_a_message_cannot_express_as_text_and_never_makes_a_mention_or_unsafe_link(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (_, secret) = channel_with_hook(&env, "mdsafe").await;
    let hostile = "<script>alert(1)</script>\n\n![pic](https://example.com/x.png)\n\n[bad](javascript:alert(1))\n\n@everyone @alice <@u1>";
    let reply = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": hostile, "format": "markdown"}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
    let stored = reply.body["bodyMd"].as_str().unwrap().to_owned();
    // Nothing is dropped or rewritten: the HTML, the image, the unsafe link and the @ words are all still in the
    // text (the renderer decides what to show), and none of it makes a mention.
    assert_eq!(stored, hostile);
    assert_eq!(mention_rows(&env, &reply.body).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_post_with_a_wrong_format_or_extra_field_is_refused_and_nothing_is_stored(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "mdbad").await;
    for bad in [
        r#"{"text":"a","format":"Markdown"}"#,
        r#"{"text":"a","format":"html"}"#,
        r#"{"text":"a","format":""}"#,
        r#"{"text":"a","format":1}"#,
        r#"{"text":"a","format":null}"#,
        r#"{"text":"a","format":"markdown","channelId":"x"}"#,
        r#"{"format":"markdown"}"#,
        r#"{"text":1,"format":"markdown"}"#,
        r#"{"text":"   ","format":"markdown"}"#,
        r#"{"text":"","format":"markdown"}"#,
        r#"[]"#,
    ] {
        let reply = post_hook(&env, &secret, bad, &[], None).await;
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            reply.body
        );
    }
    assert_eq!(stored_messages(&env, &channel_id).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retry_with_the_same_delivery_must_repeat_the_text_and_the_format(pool: PgPool) {
    let env = Env::new(pool).await;
    let (_, secret) = channel_with_hook(&env, "mdretry").await;
    let markdown = r#"{"text":"**a**","format":"markdown"}"#;
    let first = post_hook(
        &env,
        &secret,
        markdown,
        &[("x-penfii-delivery", "d1")],
        None,
    )
    .await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    let again = post_hook(
        &env,
        &secret,
        markdown,
        &[("x-penfii-delivery", "d1")],
        None,
    )
    .await;
    assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
    assert_eq!(again.body["id"], first.body["id"]);
    // The same words as plain text are another request: the first result is not replayed for it.
    let other = post_hook(
        &env,
        &secret,
        r#"{"text":"**a**"}"#,
        &[("x-penfii-delivery", "d1")],
        None,
    )
    .await;
    assert_eq!(other.status, StatusCode::CONFLICT, "{}", other.body);
    assert_eq!(other.body["code"], "idempotency_conflict");
}

async fn stored_messages(env: &Env, channel_id: &str) -> usize {
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.messages WHERE conversation_id = $1")
            .bind(channel_id.parse::<uuid::Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    usize::try_from(count).unwrap()
}

async fn message_events(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM penfii.domain_events WHERE event_kind = 'message.created'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retry_after_a_lost_response_gives_the_first_message_and_makes_no_second_one_or_event(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "lost").await;
    let body = r#"{"text":"report 1"}"#;
    let delivery = [("x-penfii-delivery", "report-2026-12-09")];
    // The first response is lost on the way: the sender only knows it got nothing, and sends the same request again.
    let first = post_hook(&env, &secret, body, &delivery, None).await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    let events = message_events(&env.pool).await;
    for _ in 0..3 {
        let again = post_hook(&env, &secret, body, &delivery, None).await;
        assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
        assert_eq!(
            again.body, first.body,
            "a replay is the first result, byte for byte"
        );
        assert_eq!(again.body["authorKind"], "INTEGRATION");
    }
    assert_eq!(stored_messages(&env, &channel_id).await, 1);
    assert_eq!(
        message_events(&env.pool).await,
        events,
        "a replay emits no second message.created"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn simultaneous_posts_with_one_delivery_make_one_message(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "race").await;
    let body = r#"{"text":"once"}"#;
    let delivery = [("x-penfii-delivery", "same-key")];
    let replies = futures_util::future::join_all(
        (0..8).map(|_| post_hook(&env, &secret, body, &delivery, None)),
    )
    .await;
    let ids: std::collections::HashSet<String> = replies
        .iter()
        .map(|reply| {
            assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
            reply.body["id"].as_str().unwrap().to_string()
        })
        .collect();
    assert_eq!(ids.len(), 1, "{ids:?}");
    assert_eq!(stored_messages(&env, &channel_id).await, 1);
    assert_eq!(message_events(&env.pool).await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_post_that_fails_keeps_nothing_so_the_corrected_retry_with_the_same_delivery_succeeds(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "failed").await;
    let delivery = [("x-penfii-delivery", "will-be-fixed")];
    for bad in [
        r#"{"text":"x","format":"html"}"#,
        r#"{"text":"  "}"#,
        r#"{"nope":1}"#,
    ] {
        let refused = post_hook(&env, &secret, bad, &delivery, None).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    }
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.commands WHERE idempotency_key = 'will-be-fixed'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(receipts, 0, "a refused post leaves no receipt");
    let fixed = post_hook(&env, &secret, r#"{"text":"fixed"}"#, &delivery, None).await;
    assert_eq!(fixed.status, StatusCode::CREATED, "{}", fixed.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deliveries_are_separate_per_webhook_and_a_post_without_one_is_never_taken_for_a_repeat(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (channel_a, secret_a) = channel_with_hook(&env, "iso-a").await;
    let (channel_b, secret_b) = channel_with_hook(&env, "iso-b").await;
    let body = r#"{"text":"same words"}"#;
    let delivery = [("x-penfii-delivery", "shared-key")];
    let first = post_hook(&env, &secret_a, body, &delivery, None).await;
    let second = post_hook(&env, &secret_b, body, &delivery, None).await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    assert_eq!(second.status, StatusCode::CREATED, "{}", second.body);
    assert_ne!(first.body["id"], second.body["id"]);
    assert_eq!(stored_messages(&env, &channel_a).await, 1);
    assert_eq!(stored_messages(&env, &channel_b).await, 1);

    // No delivery, or a blank one: every post is its own message, even with identical text.
    for headers in [&[][..], &[("x-penfii-delivery", "   ")][..]] {
        let one = post_hook(&env, &secret_a, body, headers, None).await;
        let two = post_hook(&env, &secret_a, body, headers, None).await;
        assert_eq!(one.status, StatusCode::CREATED, "{}", one.body);
        assert_eq!(two.status, StatusCode::CREATED, "{}", two.body);
        assert_ne!(one.body["id"], two.body["id"]);
    }
    assert_eq!(stored_messages(&env, &channel_a).await, 5);

    // A delivery is trimmed, and longer than 200 bytes is refused.
    let padded = post_hook(
        &env,
        &secret_a,
        body,
        &[("x-penfii-delivery", "  shared-key  ")],
        None,
    )
    .await;
    assert_eq!(padded.status, StatusCode::CREATED, "{}", padded.body);
    assert_eq!(padded.body["id"], first.body["id"]);
    let long = "k".repeat(201);
    let refused = post_hook(
        &env,
        &secret_a,
        body,
        &[("x-penfii-delivery", long.as_str())],
        None,
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    let longest = "k".repeat(200);
    let accepted = post_hook(
        &env,
        &secret_a,
        body,
        &[("x-penfii-delivery", longest.as_str())],
        None,
    )
    .await;
    assert_eq!(accepted.status, StatusCode::CREATED, "{}", accepted.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_old_receipt_never_gets_past_authentication_or_a_revoked_webhook(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "revoke").await;
    let body = r#"{"text":"kept"}"#;
    let delivery = [("x-penfii-delivery", "d-1")];
    let first = post_hook(&env, &secret, body, &delivery, None).await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);

    // A wrong credential does not replay, and the answer does not say whether the key exists.
    let wrong = post_hook(&env, "not-the-secret", body, &delivery, None).await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED, "{}", wrong.body);

    // Rotating gives the same webhook a new credential: the old one stops, the new one replays the same message.
    let list = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/channels/{channel_id}/webhooks"),
            None,
        )
        .await;
    let hook_id = list.body["items"][0]["id"].as_str().unwrap().to_string();
    let rotated = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{hook_id}/rotate"),
            Some(serde_json::json!({})),
        )
        .await;
    assert_eq!(rotated.status, StatusCode::OK, "{}", rotated.body);
    let new_secret = rotated.body["secret"].as_str().unwrap().to_string();
    let stale = post_hook(&env, &secret, body, &delivery, None).await;
    assert_eq!(stale.status, StatusCode::UNAUTHORIZED, "{}", stale.body);
    let replay = post_hook(&env, &new_secret, body, &delivery, None).await;
    assert_eq!(replay.status, StatusCode::CREATED, "{}", replay.body);
    assert_eq!(replay.body["id"], first.body["id"]);

    // Revoked: the retry is refused, whatever was stored before.
    let revoked = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{hook_id}/revoke"),
            Some(serde_json::json!({})),
        )
        .await;
    assert_eq!(revoked.status, StatusCode::OK, "{}", revoked.body);
    let after = post_hook(&env, &new_secret, body, &delivery, None).await;
    assert_eq!(after.status, StatusCode::UNAUTHORIZED, "{}", after.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_rate_limited_post_keeps_no_receipt_and_a_replay_still_works_while_limited(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "limited").await;
    let first = post_hook(
        &env,
        &secret,
        r#"{"text":"n0"}"#,
        &[("x-penfii-delivery", "n0")],
        None,
    )
    .await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    for n in 1..60 {
        let reply = post_hook(
            &env,
            &secret,
            &format!(r#"{{"text":"n{n}"}}"#),
            &[("x-penfii-delivery", &format!("n{n}"))],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{n} {}", reply.body);
    }
    let limited = post_hook(
        &env,
        &secret,
        r#"{"text":"late"}"#,
        &[("x-penfii-delivery", "late")],
        None,
    )
    .await;
    assert_eq!(
        limited.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        limited.body
    );
    assert_eq!(limited.body["code"], "rate_limited");
    assert!(
        limited.body["retryAfterSeconds"]
            .as_i64()
            .is_some_and(|seconds| (1..=60).contains(&seconds)),
        "{}",
        limited.body
    );
    let receipts: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.commands WHERE idempotency_key = 'late'")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        receipts, 0,
        "a post that was not accepted has no receipt, so its retry is a first attempt"
    );
    // A repeat of a post that was already accepted is answered with its message, and does not use a slot.
    let replay = post_hook(
        &env,
        &secret,
        r#"{"text":"n0"}"#,
        &[("x-penfii-delivery", "n0")],
        None,
    )
    .await;
    assert_eq!(replay.status, StatusCode::CREATED, "{}", replay.body);
    assert_eq!(replay.body["id"], first.body["id"]);
    assert_eq!(stored_messages(&env, &channel_id).await, 60);
}

/// CONTRACT 6.5: a webhook post has no right to mention anybody or to name Tickets, Docs, records or files.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_post_that_names_tickets_docs_files_or_a_forged_reference_is_refused_and_nothing_is_stored(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "mdrefs").await;
    let t = "22222222-2222-4222-8222-222222222222";
    let d = "33333333-3333-4333-8333-333333333333";
    let f = "44444444-4444-4444-8444-444444444444";
    for (text, code) in [
        (format!("see [#](penfii:ticket/{t})"), "reference_forbidden"),
        (format!("see [doc](penfii:doc/{d})"), "reference_forbidden"),
        (format!("see [r](penfii:record/{d})"), "reference_forbidden"),
        (format!("![shot](penfii:file/{f})"), "file_unusable"),
        (format!("[a.pdf](penfii:file/{f})"), "file_unusable"),
        (
            "[x](penfii:restricted/AbCdEf123456)".to_string(),
            "restricted_token_invalid",
        ),
        (
            "[x](penfii:user/not-a-uuid)".to_string(),
            "reference_invalid",
        ),
        (format!("![x](penfii:user/{t})"), "reference_invalid"),
    ] {
        let reply = post_hook(
            &env,
            &secret,
            &serde_json::json!({"text": text, "format": "markdown"}).to_string(),
            &[],
            None,
        )
        .await;
        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{text}: {}",
            reply.body
        );
        assert_eq!(reply.body["code"], code, "{text}: {}", reply.body);
        // Nothing of the hidden or forged reference is echoed back.
        assert!(
            !reply.body.to_string().contains(t) && !reply.body.to_string().contains(f),
            "{}",
            reply.body
        );
    }
    assert_eq!(stored_messages(&env, &channel_id).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_link_in_a_post_is_stored_and_notifies_nobody_and_plain_text_never_becomes_a_link_or_mention(
    pool: PgPool,
) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "mdperson").await;
    let member = env.person("mentioned", "MEMBER").await;
    let member_id = env.call(&member, "GET", "/v1/me", None).await.body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let joined = env
        .call(
            &member,
            "POST",
            &format!("/v1/channels/{channel_id}/join"),
            None,
        )
        .await;
    assert!(joined.status.is_success(), "{}", joined.body);
    let person_link = format!("[@](penfii:user/{member_id})");
    let markdown_text = format!("fyi {person_link}");
    let markdown = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": markdown_text, "format": "markdown"}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(markdown.status, StatusCode::CREATED, "{}", markdown.body);
    // The link is kept as written (the person is shown by name), but it is no mention.
    assert_eq!(markdown.body["bodyMd"], serde_json::json!(markdown_text));
    assert_eq!(mention_rows(&env, &markdown.body).await, 0);
    // A plain post is literal even when it looks like every kind of reference.
    let plain_text = format!(
        "{person_link} [#](penfii:ticket/22222222-2222-4222-8222-222222222222) ![x](penfii:file/44444444-4444-4444-8444-444444444444)"
    );
    let plain = post_hook(
        &env,
        &secret,
        &serde_json::json!({"text": plain_text}).to_string(),
        &[],
        None,
    )
    .await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.body);
    let literal = penfii_core::legacy_markdown::escape_plain(&plain_text);
    assert_eq!(plain.body["bodyMd"], serde_json::json!(literal));
    assert!(
        !literal.contains(&person_link),
        "the escaped text holds no link: {literal}"
    );
    assert_eq!(mention_rows(&env, &plain.body).await, 0);
    assert_eq!(stored_messages(&env, &channel_id).await, 2);

    // A person's own mention in the same channel does reach the member, so the empty Inbox below is about the posts.
    let by_person = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/conversations/{channel_id}/messages"),
            Some(serde_json::json!({"bodyMd": format!("{person_link} from a person")})),
        )
        .await;
    assert_eq!(by_person.status, StatusCode::CREATED, "{}", by_person.body);
    assert_eq!(mention_rows(&env, &by_person.body).await, 1);
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(env.ws);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&env.pool, &registry)
        .await
        .unwrap();
    let inbox = env
        .call(
            &member,
            "GET",
            &format!("/v1/workspaces/{}/inbox?type=mentions", env.ws),
            None,
        )
        .await;
    assert_eq!(inbox.status, StatusCode::OK, "{}", inbox.body);
    let items = inbox.body["items"].as_array().expect("inbox items");
    assert_eq!(items.len(), 1, "only the person's mention: {}", inbox.body);
    assert_eq!(items[0]["kind"], "mention.user", "{}", inbox.body);
    assert_eq!(
        items[0]["subject"]["id"], by_person.body["id"],
        "{}",
        inbox.body
    );
}

/// The person mentions stored for the message in `reply` (the rows that notify).
async fn mention_rows(env: &Env, reply: &serde_json::Value) -> i64 {
    let id: uuid::Uuid = reply["id"].as_str().expect("a message id").parse().unwrap();
    sqlx::query_scalar("SELECT count(*) FROM penfii.message_mentions WHERE message_id = $1")
        .bind(id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

/// The webhook cases of the shared write fixtures (`contracts/markdown-fixtures/write.json`).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_shared_write_fixtures_hold_for_webhooks(pool: PgPool) {
    let env = Env::new(pool).await;
    let (_, secret) = channel_with_hook(&env, "fixtures").await;
    let mut ran = 0;
    for case in common::write_fixtures::cases("webhook") {
        let expect = &case["expect"];
        let reply = post_hook(&env, &secret, &case["request"].to_string(), &[], None).await;
        assert_eq!(
            u64::from(reply.status.as_u16()),
            expect["status"].as_u64().unwrap(),
            "{case}: {}",
            reply.body
        );
        if let Some(stored) = expect.get("storedBody") {
            assert_eq!(&reply.body["bodyMd"], stored, "{case}");
        } else {
            assert_eq!(reply.body["bodyMd"], case["request"]["text"], "{case}");
        }
        assert_eq!(
            mention_rows(&env, &reply.body).await,
            expect["mentions"].as_i64().unwrap_or(0),
            "{case}"
        );
        ran += 1;
    }
    assert_eq!(ran, 3);
}

/// The rows of every table of the `penfii` schema that hold `needle` anywhere in their text, as `table: count`.
async fn rows_holding(pool: &PgPool, needle: &str) -> Vec<String> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT tablename::text FROM pg_tables WHERE schemaname = 'penfii' ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let mut found = Vec::new();
    for table in tables {
        let count: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM penfii.\"{table}\" x WHERE strpos(row_to_json(x)::text, $1) > 0"
        ))
        .bind(needle)
        .fetch_one(pool)
        .await
        .unwrap();
        if count > 0 {
            found.push(format!("{table}: {count}"));
        }
    }
    found
}

/// PFI-052 #4: a webhook secret is shown once, in the answer that makes or rotates it, and is nowhere else: not in
/// the log of any request (made, rotated, posted with, refused), not in any row of the database (audit, receipts,
/// events, messages, the call log). The stored credential is a hash or a ciphertext.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_webhook_secret_is_never_written_to_the_log_the_audit_or_any_stored_row(pool: PgPool) {
    let env = Env::new(pool).await;
    let log = common::capture_logs();
    let channel = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(serde_json::json!({"name": "secrets", "visibility": "PUBLIC"})),
        )
        .await;
    assert_eq!(channel.status, StatusCode::CREATED, "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap().to_string();
    let mut secrets = Vec::new();
    let mut hooks = Vec::new();
    for mode in ["URL_SECRET", "SIGNATURE"] {
        let made = env
            .call(
                &env.owner,
                "POST",
                &format!("/v1/channels/{channel_id}/webhooks"),
                Some(serde_json::json!({"name": mode, "authMode": mode, "displayName": "Bot"})),
            )
            .await;
        assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
        secrets.push(made.body["secret"].as_str().unwrap().to_string());
        hooks.push(made.body["webhook"]["id"].as_str().unwrap().to_string());
    }
    let (url_secret, sig_secret) = (secrets[0].clone(), secrets[1].clone());
    let body = r#"{"text":"deploy finished"}"#;
    let ok = post_hook(
        &env,
        &url_secret,
        body,
        &[("x-penfii-delivery", "d-1")],
        None,
    )
    .await;
    assert_eq!(ok.status, StatusCode::CREATED, "{}", ok.body);
    let now = Utc::now().timestamp();
    let signed = post_hook(
        &env,
        &hooks[1],
        body,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &sign(&sig_secret, now, body)),
        ],
        None,
    )
    .await;
    assert_eq!(signed.status, StatusCode::CREATED, "{}", signed.body);
    // Refused posts: a secret that is almost right, a signature made with the secret over other bytes.
    let mut near = url_secret.clone();
    near.pop();
    let refused = post_hook(&env, &near, body, &[], None).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{}", refused.body);
    let tampered = post_hook(
        &env,
        &hooks[1],
        r#"{"text":"other"}"#,
        &[
            ("x-penfii-timestamp", &now.to_string()),
            ("x-penfii-signature", &sign(&sig_secret, now, body)),
        ],
        None,
    )
    .await;
    assert_eq!(
        tampered.status,
        StatusCode::UNAUTHORIZED,
        "{}",
        tampered.body
    );
    let rotated = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{}/rotate", hooks[0]),
            Some(serde_json::json!({})),
        )
        .await;
    assert_eq!(rotated.status, StatusCode::OK, "{}", rotated.body);
    let new_secret = rotated.body["secret"].as_str().unwrap().to_string();
    let after = post_hook(&env, &new_secret, body, &[], None).await;
    assert_eq!(after.status, StatusCode::CREATED, "{}", after.body);
    secrets.push(new_secret);
    let revoked = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/webhooks/{}/revoke", hooks[0]),
            Some(serde_json::json!({})),
        )
        .await;
    assert_eq!(revoked.status, StatusCode::OK, "{}", revoked.body);

    let text = log.text();
    assert!(
        !log.lines().is_empty(),
        "the log of these requests was captured"
    );
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code LIKE 'webhook.%'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(audits >= 4, "made twice, rotated and revoked are audited");
    for secret in &secrets {
        assert!(
            !text.contains(secret.as_str()),
            "a secret is in the log:\n{text}"
        );
        assert_eq!(rows_holding(&env.pool, secret).await, Vec::<String>::new());
    }
    // A receipt is kept for the post with a delivery value, and it holds the message, not the request.
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.commands WHERE actor_key LIKE 'webhook:%' AND idempotency_key = 'd-1'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(receipts, 1);
}

/// `n` bytes of UTF-8 made mostly of four-byte emoji: `a` pads what four does not divide.
fn emoji_bytes(n: usize) -> String {
    format!("{}{}", "a".repeat(n % 4), "😀".repeat(n / 4))
}

/// PFI-052 #5: the request limit counts bytes. Emoji at one byte under, at and over the limit; an emoji is never cut
/// in half to fit; a request that is not JSON (or not UTF-8) is `400` and keeps nothing, not even a receipt.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn emoji_at_the_limit_and_a_body_that_is_not_json_follow_the_byte_rules(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "emoji").await;
    let max = 65_536usize;
    let wrap = |text: &str| format!(r#"{{"text":"{text}"}}"#);
    let frame = wrap("").len();
    for (bytes, created) in [(max - 1, true), (max, true), (max + 1, false)] {
        let text = emoji_bytes(bytes - frame);
        let request = wrap(&text);
        assert_eq!(request.len(), bytes);
        let reply = post_hook(&env, &secret, &request, &[], None).await;
        if created {
            assert_eq!(reply.status, StatusCode::CREATED, "{bytes}: {}", reply.body);
            assert_eq!(
                reply.body["bodyMd"].as_str().unwrap(),
                text,
                "{bytes}: stored whole"
            );
        } else {
            assert_eq!(
                reply.status,
                StatusCode::BAD_REQUEST,
                "{bytes}: {}",
                reply.body
            );
            assert_eq!(reply.body["code"], "validation");
        }
    }
    // A request one byte over because the last emoji does not fit is refused whole, not cut before the emoji.
    let straddle = wrap(&format!("{}👩‍💻", "a".repeat(max - frame - 10)));
    assert_eq!(straddle.len(), max + 1);
    let reply = post_hook(&env, &secret, &straddle, &[], None).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{}", reply.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 2);

    let receipts = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM penfii.commands WHERE actor_key LIKE 'webhook:%'",
        )
        .fetch_one(&env.pool)
        .await
        .unwrap()
    };
    let kept = receipts().await;
    for bad in [
        r#"{"text":"cut off"#,
        r#"{"text":"a",}"#,
        r#"{'text':'a'}"#,
        "text=a",
        "",
        r#"{"text":"a"} {"text":"b"}"#,
        r#""a""#,
    ] {
        let reply = post_hook(&env, &secret, bad, &[("x-penfii-delivery", "bad")], None).await;
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{bad:?}: {}",
            reply.body
        );
        assert_eq!(reply.body["code"], "validation", "{bad:?}");
    }
    // Bytes that are not UTF-8 inside the JSON string.
    let mut request = Request::builder()
        .method("POST")
        .uri(format!("/v1/hooks/{secret}"))
        .header("content-type", "application/json")
        .header("x-penfii-delivery", "bad")
        .body(Body::from(b"{\"text\":\"\xff\xfe\"}".to_vec()))
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 9))));
    let reply = send(&env.app, request).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{}", reply.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 2);
    assert_eq!(receipts().await, kept, "a refused request keeps no receipt");
}

/// M30 (PFI-053 #7): a receipt is kept 7 days. The hourly sweep removes older webhook receipts and nothing else, and a
/// retry with the same delivery value after that is a new message.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn webhook_receipts_are_kept_seven_days_and_then_a_retry_is_a_new_delivery(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, secret) = channel_with_hook(&env, "retention").await;
    let body = r#"{"text":"nightly report"}"#;
    let old = [("x-penfii-delivery", "report-old")];
    let fresh = [("x-penfii-delivery", "report-fresh")];
    let first_old = post_hook(&env, &secret, body, &old, None).await;
    assert_eq!(first_old.status, StatusCode::CREATED, "{}", first_old.body);
    let first_fresh = post_hook(&env, &secret, body, &fresh, None).await;
    assert_eq!(
        first_fresh.status,
        StatusCode::CREATED,
        "{}",
        first_fresh.body
    );
    // A person's command receipt of the same age is not a webhook receipt and stays.
    let ticket_receipt: uuid::Uuid = sqlx::query_scalar(
        "INSERT INTO penfii.commands(id, workspace_id, actor_key, idempotency_key, command_kind, request_fingerprint)
         VALUES (gen_random_uuid(), $1, $2, 'person-key', 'ticket.create', '\\x00') RETURNING id",
    )
    .bind(env.ws)
    .bind(format!("user:{}", env.owner.id))
    .fetch_one(&env.pool)
    .await
    .unwrap();
    // Age: the old receipt and the person's are 8 days old; the fresh one is 6 days old.
    for (key, days) in [("report-old", 8), ("person-key", 8), ("report-fresh", 6)] {
        sqlx::query("UPDATE penfii.commands SET created_at = now() - make_interval(days => $2) WHERE idempotency_key = $1")
            .bind(key)
            .bind(days)
            .execute(&env.pool)
            .await
            .unwrap();
    }
    assert_eq!(penfii_core::webhooks::RECEIPT_RETENTION_DAYS, 7);
    let removed = penfii_core::webhooks::sweep_receipts(
        &env.pool,
        penfii_core::webhooks::RECEIPT_RETENTION_DAYS,
    )
    .await
    .unwrap();
    assert_eq!(removed, 1);
    let left: Vec<String> =
        sqlx::query_scalar("SELECT idempotency_key FROM penfii.commands WHERE idempotency_key IN ('report-old','report-fresh','person-key') ORDER BY 1")
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        left,
        vec!["person-key".to_string(), "report-fresh".to_string()]
    );
    let still: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.commands WHERE id = $1)")
            .bind(ticket_receipt)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(still);

    // Within the week: a replay. After it: a new message.
    let replay = post_hook(&env, &secret, body, &fresh, None).await;
    assert_eq!(replay.status, StatusCode::CREATED, "{}", replay.body);
    assert_eq!(replay.body["id"], first_fresh.body["id"]);
    let again = post_hook(&env, &secret, body, &old, None).await;
    assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
    assert_ne!(again.body["id"], first_old.body["id"]);
    assert_eq!(stored_messages(&env, &channel_id).await, 3);
    // A second pass finds nothing more to remove.
    assert_eq!(
        penfii_core::webhooks::sweep_receipts(
            &env.pool,
            penfii_core::webhooks::RECEIPT_RETENTION_DAYS
        )
        .await
        .unwrap(),
        0
    );
}

/// M30 follow-up (review finding 4): a pass with more old receipts than one batch removes them all, batch by batch,
/// and only the old webhook receipts: fresh ones and the receipts of people and MCP clients of any age stay.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_receipt_sweep_removes_old_webhook_receipts_over_many_batches(pool: PgPool) {
    let env = Env::new(pool).await;
    let batch = penfii_core::webhooks::RECEIPT_SWEEP_BATCH;
    let old = 2 * batch + 345;
    // Old and fresh webhook receipts, and old receipts of a person and of an MCP client.
    for (actor, count, days) in [
        ("webhook:00000000-0000-0000-0000-00000000000a", old, 9),
        ("webhook:00000000-0000-0000-0000-00000000000b", 40, 6),
        ("user:00000000-0000-0000-0000-00000000000c", 30, 30),
        ("mcp:00000000-0000-0000-0000-00000000000d", 30, 30),
    ] {
        sqlx::query(
            "INSERT INTO penfii.commands(id, workspace_id, actor_key, idempotency_key, command_kind, request_fingerprint, created_at)
             SELECT gen_random_uuid(), $1, $2, 'bulk-' || n, 'webhook.post', '\\x00', now() - make_interval(days => $4) - make_interval(secs => n)
             FROM generate_series(1, $3) AS n",
        )
        .bind(env.ws)
        .bind(actor)
        .bind(count)
        .bind(days)
        .execute(&env.pool)
        .await
        .unwrap();
    }
    let counts = || async {
        sqlx::query_as::<_, (String, i64)>(
            "SELECT actor_key, count(*) FROM penfii.commands WHERE idempotency_key LIKE 'bulk-%' GROUP BY 1 ORDER BY 1",
        )
        .fetch_all(&env.pool)
        .await
        .unwrap()
    };

    let removed = penfii_core::webhooks::sweep_receipts(
        &env.pool,
        penfii_core::webhooks::RECEIPT_RETENTION_DAYS,
    )
    .await
    .unwrap();
    assert_eq!(
        removed, old as u64,
        "every old webhook receipt, over three batches"
    );
    assert_eq!(
        counts().await,
        vec![
            ("mcp:00000000-0000-0000-0000-00000000000d".to_string(), 30),
            ("user:00000000-0000-0000-0000-00000000000c".to_string(), 30),
            (
                "webhook:00000000-0000-0000-0000-00000000000b".to_string(),
                40
            ),
        ]
    );
}

/// The delivery header is not signed, so a captured request could be posted again by changing or dropping it: a
/// signature is taken once, whatever the header says.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_signature_is_taken_once_whatever_the_delivery_header_says(pool: PgPool) {
    let env = Env::new(pool).await;
    let (channel_id, _) = channel_with_hook(&env, "signed").await;
    let created = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel_id}/webhooks"),
            Some(serde_json::json!({"name": "ci", "authMode": "SIGNATURE", "displayName": "CI"})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let secret = created.body["secret"].as_str().unwrap().to_string();
    let hook = created.body["webhook"]["id"].as_str().unwrap().to_string();
    let body = r#"{"text":"build passed"}"#;
    let now = Utc::now().timestamp();
    let post = async |timestamp: i64, signature: &str, delivery: Option<&str>| {
        let timestamp = timestamp.to_string();
        let mut headers = vec![
            ("x-penfii-timestamp", timestamp.as_str()),
            ("x-penfii-signature", signature),
        ];
        headers.extend(delivery.map(|delivery| ("x-penfii-delivery", delivery)));
        post_hook(&env, &hook, body, &headers, None).await
    };

    // (request sent first, the replays of the same signature)
    for (age, first_delivery, replays) in [
        (0, None, [None, Some("other"), None]),
        (1, Some("build-1"), [None, Some("build-2"), Some("build-1")]),
    ] {
        let signature = sign(&secret, now - age, body);
        let first = post(now - age, &signature, first_delivery).await;
        assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
        let before = stored_messages(&env, &channel_id).await;
        // The hex of a signature can be written in either case; it is the same signature.
        let shouted = format!("v1={}", signature[3..].to_uppercase());
        for (delivery, signature) in replays
            .into_iter()
            .map(|delivery| (delivery, &signature))
            .chain([(None, &shouted)])
        {
            let again = post(now - age, signature, delivery).await;
            assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
            assert_eq!(again.body, first.body, "delivery {delivery:?}");
        }
        assert_eq!(stored_messages(&env, &channel_id).await, before);
    }
    assert_eq!(stored_messages(&env, &channel_id).await, 2);

    // A retry signed anew under a known delivery is that delivery, and its signature is taken as well.
    let signature = sign(&secret, now - 2, body);
    let retried = post(now - 2, &signature, Some("build-1")).await;
    assert_eq!(retried.status, StatusCode::CREATED, "{}", retried.body);
    let dropped = post(now - 2, &signature, None).await;
    assert_eq!(dropped.body, retried.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 2);

    // A new timestamp is a new request.
    let signature = sign(&secret, now - 3, body);
    let new = post(now - 3, &signature, None).await;
    assert_eq!(new.status, StatusCode::CREATED, "{}", new.body);
    assert_eq!(stored_messages(&env, &channel_id).await, 3);
}
