//! PFI-359: before a member is removed or disabled, the open Tickets assigned to them that the reader can read are
//! counted, over REST and MCP alike, and they stay assigned.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::Reply;
use crate::mcp_oauth::{Env, add_member, rest, setup, token_for, token_for_client};
use crate::mcp_support::{mcp_ok, user_id};

async fn send(env: &Env, cookie: &str, method: &str, path: &str, body: Value) -> Reply {
    let key = Uuid::new_v4().to_string();
    rest(env, method, path, cookie, Some(&key), Some(body)).await
}

async fn ok(env: &Env, cookie: &str, method: &str, path: &str, body: Value) -> Value {
    let reply = send(env, cookie, method, path, body).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

async fn project(env: &Env, name: &str, member: Uuid) -> String {
    let owner = &env.owner_cookie;
    let path = format!("/v1/workspaces/{}/projects", env.workspace_id);
    let body = json!({"name": name, "teamIds": []});
    let id = ok(env, owner, "POST", &path, body).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let path = format!("/v1/projects/{id}/grants/{member}");
    ok(env, owner, "PUT", &path, json!({"role": "EDITOR"})).await;
    id
}

/// A Ticket the owner makes and assigns to `assignee`; its id.
async fn ticket(env: &Env, project: &str, assignee: Uuid, more: Value) -> String {
    let mut body = json!({"title": "work", "hierarchyKind": "TASK", "assigneeId": assignee});
    body.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let path = format!("/v1/projects/{project}/tickets");
    ok(env, &env.owner_cookie, "POST", &path, body).await["id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn sql(env: &Env, statement: &str, id: &str) {
    sqlx::query(statement)
        .bind(id)
        .execute(&env.pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_open_tickets_the_reader_can_read_are_counted_and_they_stay_assigned(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let token = token_for(&env, &owner, "workspace:read member:read ticket:read").await;
    // An app that may not read Tickets gets the rest of the answer, not a number about Tickets.
    let without = token_for_client(
        &env,
        &owner,
        "https://narrow.example/oauth/client.json",
        "Narrow",
        "workspace:read member:read",
    )
    .await;
    let add = |name: &'static str| {
        let env = &env;
        async move {
            let email = format!("qa-offboard-{name}@penfii.test");
            let cookie = add_member(env, &email, "MEMBER").await;
            (cookie, user_id(env, &email).await)
        }
    };
    let (_, gone) = add("gone").await;
    let (keeper_cookie, keeper) = add("keeper").await;

    let impact = format!(
        "/v1/workspaces/{}/members/{gone}/offboarding-impact",
        env.workspace_id
    );
    let both = async || {
        let web = rest(&env, "GET", &impact, &owner, None, None).await;
        assert_eq!(web.status, 200, "{}", web.body);
        let app = mcp_ok(
            &env,
            &token,
            "member_offboarding_impact",
            json!({"workspaceId": env.workspace_id, "userId": gone}),
        )
        .await;
        for key in ["openAssignedTicketsVisible", "projects", "channels"] {
            assert_eq!(app[key], web.body[key], "{key}");
        }
        let narrow = mcp_ok(
            &env,
            &without,
            "member_offboarding_impact",
            json!({"workspaceId": env.workspace_id, "userId": gone}),
        )
        .await;
        assert_eq!(narrow.get("openAssignedTicketsVisible"), None, "{narrow}");
        assert!(
            narrow["note"].as_str().unwrap().contains("ticket:read"),
            "{narrow}"
        );
        assert!(
            !app["note"].as_str().unwrap().contains("ticket:read"),
            "{app}"
        );
        for key in ["projects", "channels"] {
            assert_eq!(narrow[key], web.body[key], "{key}");
        }
        web.body
    };
    assert_eq!(both().await["openAssignedTicketsVisible"], 0);

    let open = project(&env, "Open", gone).await;
    let task = ticket(&env, &open, gone, json!({})).await;
    ticket(
        &env,
        &open,
        gone,
        json!({"hierarchyKind": "SUBTASK", "parentId": task}),
    )
    .await;
    // Not counted: done, canceled, archived, in the trash, and somebody else's.
    for category in ["DONE", "CANCELED"] {
        let id = ticket(&env, &open, gone, json!({})).await;
        sql(
            &env,
            &format!(
                "UPDATE penfii.tickets t SET status_id = (SELECT s.id FROM penfii.workflow_statuses s
                     WHERE s.project_id = t.project_id AND s.category = '{category}' LIMIT 1)
                 WHERE t.id = $1::uuid"
            ),
            &id,
        )
        .await;
    }
    for column in ["archived_at", "trashed_at"] {
        let id = ticket(&env, &open, gone, json!({})).await;
        sql(
            &env,
            &format!("UPDATE penfii.tickets SET {column} = now() WHERE id = $1::uuid"),
            &id,
        )
        .await;
    }
    ticket(&env, &open, env.owner_id, json!({})).await;
    for (name, state) in [
        ("Archived", "archived_at = now()"),
        // Who put it there is recorded with the time.
        (
            "Trashed",
            "trashed_at = now(), trashed_by = (SELECT id FROM penfii.users LIMIT 1)",
        ),
    ] {
        let closed = project(&env, name, gone).await;
        ticket(&env, &closed, gone, json!({})).await;
        sql(
            &env,
            &format!("UPDATE penfii.projects SET {state} WHERE id = $1::uuid"),
            &closed,
        )
        .await;
    }
    let before = both().await;
    assert_eq!(before["openAssignedTicketsVisible"], 2, "{before}");

    // A Project the owner is not in, and a private channel the owner has left.
    let hidden = project(&env, "Hidden", gone).await;
    ticket(&env, &hidden, gone, json!({})).await;
    let path = format!("/v1/projects/{hidden}/grants/{keeper}");
    ok(&env, &owner, "PUT", &path, json!({"role": "ADMIN"})).await;
    let path = format!("/v1/projects/{hidden}/grants/{}", env.owner_id);
    ok(&env, &keeper_cookie, "DELETE", &path, Value::Null).await;
    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": "quiet", "visibility": "PRIVATE", "projectId": open});
    let channel = ok(&env, &owner, "POST", &path, body).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let path = format!("/v1/channels/{channel}/members/{gone}");
    ok(&env, &owner, "PUT", &path, json!({"role": "MEMBER"})).await;
    let in_channel = ticket(&env, &open, gone, json!({"channelId": channel})).await;
    assert_eq!(
        both().await["openAssignedTicketsVisible"],
        3,
        "the owner is in the channel"
    );
    // The owner is out of the channel; no API lets its only manager leave.
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id = $1::uuid AND user_id = $2")
        .bind(&channel)
        .bind(env.owner_id)
        .execute(&env.pool)
        .await
        .unwrap();
    // What the owner cannot read changes nothing in the answer, whether it is there or not.
    assert_eq!(both().await, before);
    sql(
        &env,
        "UPDATE penfii.tickets SET assignee_id = NULL WHERE id = $1::uuid",
        &in_channel,
    )
    .await;
    sql(
        &env,
        "UPDATE penfii.tickets SET assignee_id = NULL WHERE project_id = $1::uuid",
        &hidden,
    )
    .await;
    assert_eq!(both().await, before);

    // Removing the person leaves every assignment.
    let assigned = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.tickets WHERE assignee_id = $1")
            .bind(gone)
            .fetch_one(&env.pool)
            .await
            .unwrap()
    };
    let held = assigned().await;
    let path = format!("/v1/workspaces/{}/members/{gone}", env.workspace_id);
    ok(&env, &owner, "DELETE", &path, Value::Null).await;
    assert_eq!(assigned().await, held);
}
