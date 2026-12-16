//! A session that ends ends its sockets at once (not at the next 15 s check): every way a session can end, over every kind
//! of socket. The router here keeps the default 15 s check, so a socket that closes within a few seconds was told.

use std::time::Duration;

use axum::http::StatusCode;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use sqlx::PgPool;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

use crate::common::smtp::{FakeSmtp, Mode};
use crate::common::{self, Env, MEMBER_PASSWORD as PASSWORD, Person, call, login};

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Open {
    addr: std::net::SocketAddr,
    project: String,
    doc: String,
    conversation: String,
}

async fn serve(env: &Env, people: &[&Person]) -> Open {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = env.app.clone();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let made = |reply: common::Reply| {
        assert!(reply.status.is_success(), "{}", reply.body);
        reply.body
    };
    let project = made(
        env.call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/projects", env.ws),
            Some(json!({"name": "Sockets", "teamIds": []})),
        )
        .await,
    );
    let doc = made(
        env.call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(json!({"title": "Page", "visibility": "WORKSPACE", "contentMd": "x"})),
        )
        .await,
    );
    let channel = made(
        env.call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            Some(json!({"name": "sockets", "visibility": "PUBLIC"})),
        )
        .await,
    );
    for who in people {
        let granted = env
            .call(
                &env.owner,
                "PUT",
                &format!(
                    "/v1/projects/{}/grants/{}",
                    project["id"].as_str().unwrap(),
                    who.id
                ),
                Some(json!({"role": "VIEWER"})),
            )
            .await;
        assert!(granted.status.is_success(), "{}", granted.body);
    }
    Open {
        addr,
        project: project["id"].as_str().unwrap().into(),
        doc: doc["id"].as_str().unwrap().into(),
        conversation: channel["conversationId"]
            .as_str()
            .or(channel["id"].as_str())
            .unwrap()
            .into(),
    }
}

async fn connect(addr: std::net::SocketAddr, path: &str, cookie: &str) -> Socket {
    let mut request = format!("ws://{addr}{path}").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    request
        .headers_mut()
        .insert("origin", format!("http://{addr}").parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

/// One socket of each kind for the session `cookie`, each past its first frame.
async fn sockets(open: &Open, cookie: &str) -> Vec<(&'static str, Socket)> {
    let mut all = Vec::new();
    let mut user = connect(open.addr, "/v1/ws/user", cookie).await;
    assert!(
        user.next()
            .await
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap()
            .contains("user.ready")
    );
    all.push(("user", user));
    let mut board = connect(
        open.addr,
        &format!("/v1/ws/projects/{}", open.project),
        cookie,
    )
    .await;
    board
        .send(Message::Text(
            json!({"v": 1, "type": "hello", "afterChangeSeq": 0})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert!(
        board
            .next()
            .await
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap()
            .contains("project.ready")
    );
    all.push(("board", board));
    let doc = connect(open.addr, &format!("/v1/ws/docs/{}", open.doc), cookie).await;
    all.push(("doc", doc));
    let mut conversation = connect(
        open.addr,
        &format!("/v1/ws?conversationId={}", open.conversation),
        cookie,
    )
    .await;
    conversation
        .send(Message::Text(
            json!({"v": 1, "type": "hello", "afterChangeSeq": 0})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    all.push(("conversation", conversation));
    // The handlers are in their loops before the session ends.
    tokio::time::sleep(Duration::from_millis(300)).await;
    all
}

/// The close code of a socket, or `None` when it is still open after `wait`.
async fn closed_within(socket: &mut Socket, wait: Duration) -> Option<u16> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(left, socket.next()).await {
            Err(_) => return None,
            Ok(None) | Ok(Some(Err(_))) => return Some(1006),
            Ok(Some(Ok(Message::Close(frame)))) => {
                return Some(frame.map(|f| u16::from(f.code)).unwrap_or(1005));
            }
            Ok(Some(Ok(_))) => continue,
        }
    }
}

async fn all_end_at_once(sockets: &mut [(&'static str, Socket)], way: &str) {
    for (kind, socket) in sockets.iter_mut() {
        assert_eq!(
            closed_within(socket, Duration::from_secs(4)).await,
            Some(4401),
            "{way}: the {kind} socket ends with 'session ended' at once"
        );
    }
}

async fn still_open(sockets: &mut [(&'static str, Socket)], way: &str) {
    for (kind, socket) in sockets.iter_mut() {
        assert_eq!(
            closed_within(socket, Duration::from_millis(500)).await,
            None,
            "{way}: the {kind} socket of a session that did not end stays"
        );
    }
}

async fn second_session(env: &Env, who: &Person) -> String {
    let (status, cookie) = login(&env.app, &who.email, PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
    cookie.unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn signing_out_ends_the_sockets_of_that_session_only(pool: PgPool) {
    let env = Env::new(pool).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let other = second_session(&env, &mina).await;
    let mut here = sockets(&open, &mina.cookie).await;
    let mut there = sockets(&open, &other).await;
    let out = call(&env.app, "POST", "/v1/session/logout", Some(&other), None).await;
    assert_eq!(out.status, StatusCode::NO_CONTENT);
    all_end_at_once(&mut there, "sign-out").await;
    still_open(&mut here, "sign-out of another device").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn signing_one_device_out_from_another_ends_its_sockets_at_once(pool: PgPool) {
    let env = Env::new(pool).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let other = second_session(&env, &mina).await;
    let mut there = sockets(&open, &other).await;
    let mut here = sockets(&open, &mina.cookie).await;
    let (_, listed, _) =
        common::call_parts(&env.app, "GET", "/v1/me/sessions", Some(&mina.cookie), None).await;
    let id = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["current"] == false)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let done = call(
        &env.app,
        "DELETE",
        &format!("/v1/me/sessions/{id}"),
        Some(&mina.cookie),
        None,
    )
    .await;
    assert_eq!(done.status, StatusCode::NO_CONTENT);
    all_end_at_once(&mut there, "sign-out of one device").await;
    still_open(&mut here, "sign-out of one device").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn signing_out_of_all_other_devices_ends_their_sockets_at_once(pool: PgPool) {
    let env = Env::new(pool).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let other = second_session(&env, &mina).await;
    let mut there = sockets(&open, &other).await;
    let mut here = sockets(&open, &mina.cookie).await;
    let done = call(
        &env.app,
        "DELETE",
        "/v1/me/sessions",
        Some(&mina.cookie),
        None,
    )
    .await;
    assert!(done.status.is_success(), "{}", done.body);
    all_end_at_once(&mut there, "sign-out of all other devices").await;
    still_open(&mut here, "sign-out of all other devices").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_administrator_disabling_an_account_ends_its_sockets_at_once(pool: PgPool) {
    let env = Env::new(pool).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let mut mine = sockets(&open, &mina.cookie).await;
    let done = env
        .call(
            &env.owner,
            "PUT",
            &format!("/v1/workspaces/{}/members/{}/account", env.ws, mina.id),
            Some(json!({"disabled": true})),
        )
        .await;
    assert_eq!(done.status, StatusCode::NO_CONTENT, "{}", done.body);
    all_end_at_once(&mut mine, "disabling the account").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn turning_two_step_sign_in_on_ends_the_sockets_of_the_other_devices_at_once(pool: PgPool) {
    let env = Env::new(pool).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let other = second_session(&env, &mina).await;
    let mut there = sockets(&open, &other).await;
    let mut here = sockets(&open, &mina.cookie).await;
    let started = call(
        &env.app,
        "POST",
        "/v1/me/mfa/setup",
        Some(&mina.cookie),
        None,
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let secret = started.body["secret"].as_str().unwrap().to_string();
    let enabled = call(
        &env.app,
        "POST",
        "/v1/me/mfa/enable",
        Some(&mina.cookie),
        Some(json!({"code": common::totp_code(&secret, 0)})),
    )
    .await;
    assert_eq!(enabled.status, StatusCode::OK, "{}", enabled.body);
    all_end_at_once(&mut there, "turning two-step on").await;
    still_open(&mut here, "turning two-step on").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_password_reset_ends_every_socket_of_the_account_at_once(pool: PgPool) {
    let smtp = FakeSmtp::start(Mode::Accept).await;
    let env = Env::with_mailer(pool, smtp.mailer(Duration::from_secs(5))).await;
    let mina = env.person("mina", "MEMBER").await;
    let open = serve(&env, &[&mina]).await;
    let mut mine = sockets(&open, &mina.cookie).await;
    let asked = call(
        &env.app,
        "POST",
        "/v1/auth/password-reset/request",
        None,
        Some(json!({"email": mina.email})),
    )
    .await;
    assert_eq!(asked.status, StatusCode::ACCEPTED);
    let token = {
        let mut found = None;
        for _ in 0..100 {
            found = smtp
                .received()
                .into_iter()
                .find(|mail| mail.text().contains("/reset-password"));
            if found.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let text = found.expect("the reset mail").text();
        let link = text
            .split_whitespace()
            .find(|word| word.contains("/reset-password"))
            .unwrap()
            .to_string();
        link.split_once('#').unwrap().1.to_string()
    };
    let done = call(
        &env.app,
        "POST",
        "/v1/auth/password-reset/confirm",
        None,
        Some(json!({"token": token, "password": "a brand new passphrase"})),
    )
    .await;
    assert_eq!(done.status, StatusCode::NO_CONTENT, "{}", done.body);
    all_end_at_once(&mut mine, "a password reset").await;
}
