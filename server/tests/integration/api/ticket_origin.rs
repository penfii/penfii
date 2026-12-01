//! A Ticket made from a chat message remembers that message, and shows it only to someone who can read
//! both the Ticket and the message.

use super::{
    World, call, channel, get_as, grant, invite_member, make_ticket, new_project, send, workspace,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

async fn origins(world: &World) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.ticket_origins")
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

async fn tickets_of(world: &World, project_id: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE project_id = $1")
        .bind(Uuid::parse_str(project_id).unwrap())
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

async fn ticket_as(world: &World, cookie: &str, id: &str) -> (StatusCode, Value) {
    get_as(world, cookie, &format!("/v1/tickets/{id}")).await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_made_from_a_reply_keeps_its_origin_once_per_retry(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (project_id, _) = new_project(world, ws, "Origins").await;
    let room = channel(world, ws, "room", "PUBLIC").await;
    let (_, root) = send(world, &world.owner_cookie, room, "root", None, None).await;
    let root_id: Uuid = root["id"].as_str().unwrap().parse().unwrap();
    let (_, reply) = send(
        world,
        &world.owner_cookie,
        room,
        "reply",
        Some(root_id),
        None,
    )
    .await;
    let reply_id = reply["id"].as_str().unwrap().to_owned();

    let key = Uuid::new_v4().to_string();
    let body = json!({"title": "From chat", "originMessageId": reply_id});
    let (status, first) = make_ticket(world, &project_id, &key, body.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    // The create answer itself does not carry the origin (only the single Ticket read does).
    assert!(first.get("origin").is_none(), "{first}");
    let (status, again) = make_ticket(world, &project_id, &key, body).await;
    assert_eq!(status, StatusCode::CREATED, "{again}");
    assert_eq!(first["id"], again["id"]);
    assert_eq!(origins(world).await, 1);

    let id = first["id"].as_str().unwrap();
    let (status, read) = ticket_as(world, &world.owner_cookie, id).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert_eq!(read["origin"]["messageId"], json!(reply_id));
    assert_eq!(read["origin"]["conversationId"], json!(room.to_string()));
    assert_eq!(read["origin"]["threadRootId"], json!(root_id.to_string()));

    // Another Ticket from the same message is allowed (Create another): each keeps its own origin.
    let (status, second) = make_ticket(
        world,
        &project_id,
        &Uuid::new_v4().to_string(),
        json!({"title": "Also from chat", "originMessageId": reply_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{second}");
    assert_eq!(origins(world).await, 2);

    // A Ticket not made from chat is as before; the board and lists never carry an origin.
    let (status, plain) = make_ticket(
        world,
        &project_id,
        &Uuid::new_v4().to_string(),
        json!({"title": "Plain"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{plain}");
    let (_, read) = ticket_as(world, &world.owner_cookie, plain["id"].as_str().unwrap()).await;
    assert!(read.get("origin").is_none(), "{read}");
    let (status, board) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/board"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!board.to_string().contains("\"origin\""), "{board}");
    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project_id}/tickets"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!list.to_string().contains("\"origin\""), "{list}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_origin_the_creator_cannot_read_refuses_the_whole_create(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (project_id, _) = new_project(world, ws, "Refusals").await;
    let (member_id, member_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &project_id, member_id, "EDITOR").await;
    let secret = channel(world, ws, "secret", "PRIVATE").await;
    let (_, hidden) = send(world, &world.owner_cookie, secret, "hidden", None, None).await;
    let room = channel(world, ws, "room", "PUBLIC").await;
    let (_, gone) = send(world, &world.owner_cookie, room, "gone", None, None).await;
    let gone_id = gone["id"].as_str().unwrap();
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/messages/{gone_id}"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // A message of another Workspace (the owner can read it there, but not from this Project).
    let elsewhere_ws = workspace(world, &format!("elsewhere-{}", Uuid::new_v4())).await;
    let elsewhere = channel(world, elsewhere_ws, "elsewhere", "PUBLIC").await;
    let (_, foreign) = send(world, &world.owner_cookie, elsewhere, "foreign", None, None).await;

    let before = tickets_of(world, &project_id).await;
    let cases = [
        (&member_cookie, hidden["id"].clone()),
        (&member_cookie, json!(Uuid::new_v4())),
        (&member_cookie, json!(gone_id)),
        (&world.owner_cookie, foreign["id"].clone()),
    ];
    let mut messages = Vec::new();
    for (cookie, origin) in cases {
        let (status, body, _) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{project_id}/tickets"),
            Some(cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"title": "Nope", "originMessageId": origin})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{origin}: {body}");
        assert_eq!(body["code"], "validation");
        messages.push(body["message"].clone());
    }
    // The same answer whatever the reason: nothing tells a hidden message from a missing one.
    assert!(
        messages.windows(2).all(|pair| pair[0] == pair[1]),
        "{messages:?}"
    );
    assert_eq!(tickets_of(world, &project_id).await, before);
    assert_eq!(origins(world).await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_origin_follows_the_readers_access_to_the_message(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (project_id, _) = new_project(world, ws, "Readers").await;
    let (member_id, member_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &project_id, member_id, "VIEWER").await;
    let secret = channel(world, ws, "secret", "PRIVATE").await;
    let (_, source) = send(
        world,
        &world.owner_cookie,
        secret,
        "decided here",
        None,
        None,
    )
    .await;
    let source_id = source["id"].as_str().unwrap().to_owned();
    let (status, created) = make_ticket(
        world,
        &project_id,
        &Uuid::new_v4().to_string(),
        json!({"title": "From a private room", "originMessageId": source_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap().to_owned();

    // The member reads the Ticket but not the channel: no origin, no trace of one.
    let (status, read) = ticket_as(world, &member_cookie, &id).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert!(read.get("origin").is_none(), "{read}");
    assert!(!read.to_string().contains(&source_id), "{read}");
    assert!(!read.to_string().contains(&secret.to_string()), "{read}");

    // Let in: the origin appears. Let out again: it is gone.
    let (status, added, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/channels/{secret}/members/{member_id}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{added}");
    let (_, read) = ticket_as(world, &member_cookie, &id).await;
    assert_eq!(read["origin"]["messageId"], json!(source_id));
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/channels/{secret}/members/{member_id}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert!(status.is_success(), "{status}");
    let (_, read) = ticket_as(world, &member_cookie, &id).await;
    assert!(read.get("origin").is_none(), "{read}");

    // Someone who reads the channel but takes no part in the Project still cannot open the Ticket.
    let (outsider_id, outsider_cookie) = invite_member(world, ws, "MEMBER").await;
    let (status, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/channels/{secret}/members/{outsider_id}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, hidden) = ticket_as(world, &outsider_cookie, &id).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{hidden}");

    // The message deleted: the Ticket opens as usual, without an origin.
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/messages/{source_id}"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, read) = ticket_as(world, &world.owner_cookie, &id).await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert!(read.get("origin").is_none(), "{read}");
}
