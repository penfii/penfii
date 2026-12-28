//! What a Ticket comment says the person may do with it, where the Project takes no writes.

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{Env, add_member, modern_call, rest, setup, structured, token_for};

async fn send(env: &Env, cookie: &str, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = uuid::Uuid::new_v4().to_string();
    let reply = rest(env, method, path, cookie, Some(&key), body).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

/// `(canEdit, canDelete)` of the one comment in `list`.
fn rights(list: &Value) -> (bool, bool) {
    // The web answers the list itself, the MCP tool under `comments`.
    let items = list.get("comments").unwrap_or(list).as_array().unwrap();
    assert_eq!(items.len(), 1, "{list}");
    (
        items[0]["canEdit"].as_bool().unwrap(),
        items[0]["canDelete"].as_bool().unwrap(),
    )
}

/// What the author (a member) and the moderator (the Project's admin) are told, on the web and by an AI app.
async fn told(env: &Env, ticket: &str, people: [(&str, &str); 2]) -> Vec<(bool, bool)> {
    let mut told = Vec::new();
    for (cookie, token) in people {
        let path = format!("/v1/tickets/{ticket}/comments");
        told.push(rights(&send(env, cookie, "GET", &path, None).await));
        let reply = modern_call(
            &env.app,
            token,
            "ticket_comments_list",
            json!({"ticketId": ticket}),
        )
        .await;
        assert_ne!(reply.body["result"]["isError"], true, "{}", reply.body);
        told.push(rights(structured(&reply)));
    }
    told
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_project_offers_neither_edit_nor_delete(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let member = add_member(&env, "author@penfii.test", "MEMBER").await;
    let author = send(&env, &member, "GET", "/v1/me", None).await;
    let path = format!("/v1/workspaces/{}/projects", env.workspace_id);
    let project = send(
        &env,
        &owner,
        "POST",
        &path,
        Some(json!({"name": "Closing", "teamIds": []})),
    )
    .await;
    let project = project["id"].as_str().unwrap().to_string();
    let path = format!(
        "/v1/projects/{project}/grants/{}",
        author["id"].as_str().unwrap()
    );
    send(&env, &owner, "PUT", &path, Some(json!({"role": "EDITOR"}))).await;
    let path = format!("/v1/projects/{project}/tickets");
    let ticket = send(&env, &owner, "POST", &path, Some(json!({"title": "One"}))).await;
    let ticket = ticket["id"].as_str().unwrap().to_string();

    let comments = format!("/v1/tickets/{ticket}/comments");
    let key = uuid::Uuid::new_v4().to_string();
    let body = json!({"bodyMd": "written while open"});
    let made = rest(
        &env,
        "POST",
        &comments,
        &member,
        Some(&key),
        Some(body.clone()),
    )
    .await;
    assert!(made.status.is_success(), "{}", made.body);

    let author_app = token_for(&env, &member, "ticket:read").await;
    let admin_app = token_for(&env, &owner, "ticket:read").await;
    let people = [
        (member.as_str(), author_app.as_str()),
        (owner.as_str(), admin_app.as_str()),
    ];
    // The author may do both; the admin may remove it and no more.
    let open = vec![(true, true), (true, true), (false, true), (false, true)];
    assert_eq!(told(&env, &ticket, people).await, open);

    let command = format!("/v1/projects/{project}/commands");
    send(&env, &owner, "POST", &format!("{command}/archive"), None).await;
    assert_eq!(told(&env, &ticket, people).await, vec![(false, false); 4]);
    // The same create sent again answers with the rights as they are now.
    let again = rest(&env, "POST", &comments, &member, Some(&key), Some(body)).await;
    assert!(again.status.is_success(), "{}", again.body);
    assert_eq!(again.body["canEdit"], false, "{}", again.body);
    assert_eq!(again.body["canDelete"], false, "{}", again.body);

    send(&env, &owner, "POST", &format!("{command}/unarchive"), None).await;
    assert_eq!(told(&env, &ticket, people).await, open);
}
