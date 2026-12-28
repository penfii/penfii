//! Who to ask about a Project the person cannot enter (PFI-171): the same people, order, fields and refusals on the web
//! route, in the Space list and in the MCP tool `project_join_guide`.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read project:read project:write";

async fn project(env: &Env, name: &str) -> String {
    let created = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    created.body["id"].as_str().unwrap().to_string()
}

async fn member(env: &Env, name: &str, role: &str) -> (String, Uuid) {
    let email = format!("{}@join.test", name.to_lowercase());
    let cookie = add_member(env, &email, role).await;
    let id = sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind(&email)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    // The account is made with the local part of the address as its name; the test wants the capital.
    sqlx::query("UPDATE penfii.users SET display_name = $1 WHERE id = $2")
        .bind(name)
        .bind(id)
        .execute(&env.pool)
        .await
        .unwrap();
    (cookie, id)
}

async fn grant(env: &Env, project: &str, who: Uuid, role: &str) {
    let reply = rest(
        env,
        "PUT",
        &format!("/v1/projects/{project}/grants/{who}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": role})),
    )
    .await;
    assert!(reply.status.is_success(), "{:?}", reply.body);
}

async fn ungrant(env: &Env, project: &str, who: Uuid) {
    let reply = rest(
        env,
        "DELETE",
        &format!("/v1/projects/{project}/grants/{who}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(reply.status.is_success(), "{:?}", reply.body);
}

/// A Team of these people that the Project lets in with `role`.
async fn team_with_role(env: &Env, project: &str, people: &[Uuid], role: &str) {
    let team = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/teams", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Crew", "members": [{"userId": env.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert_eq!(team.status, StatusCode::CREATED, "{:?}", team.body);
    let team = team.body["id"].as_str().unwrap().to_string();
    for person in people {
        let added = rest(
            env,
            "PUT",
            &format!(
                "/v1/workspaces/{}/teams/{team}/members/{person}",
                env.workspace_id
            ),
            &env.owner_cookie,
            None,
            Some(json!({"role": "MEMBER"})),
        )
        .await;
        assert!(added.status.is_success(), "{:?}", added.body);
    }
    for (path, body) in [
        (format!("/v1/projects/{project}/teams/{team}"), None),
        (
            format!("/v1/projects/{project}/teams/{team}/participation"),
            Some(json!({"role": role})),
        ),
    ] {
        let reply = rest(env, "PUT", &path, &env.owner_cookie, None, body).await;
        assert!(reply.status.is_success(), "{:?}", reply.body);
    }
}

async fn guide(env: &Env, cookie: &str, project: &str) -> (StatusCode, Value) {
    let reply = rest(
        env,
        "GET",
        &format!("/v1/projects/{project}/join-guide"),
        cookie,
        None,
        None,
    )
    .await;
    (reply.status, reply.body)
}

fn names(guide: &Value) -> Vec<String> {
    guide["contacts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["displayName"].as_str().unwrap().to_string())
        .collect()
}

async fn space_project(env: &Env, cookie: &str, project: &str) -> Value {
    let space = rest(
        env,
        "GET",
        &format!("/v1/workspaces/{}/space", env.workspace_id),
        cookie,
        None,
        None,
    )
    .await;
    assert_eq!(space.status, StatusCode::OK, "{:?}", space.body);
    space.body["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == project)
        .unwrap()
        .clone()
}

fn keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    keys
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn project_admins_are_the_contacts_three_at_most_directly_granted_first(pool: PgPool) {
    let env = setup(pool).await;
    let project = project(&env, "Alpha").await;
    let (outsider, _) = member(&env, "Otto", "MEMBER").await;
    let (_, zed) = member(&env, "Zed", "MEMBER").await;
    let (_, bob) = member(&env, "Bob", "MEMBER").await;
    let (_, amy) = member(&env, "Amy", "MEMBER").await;
    let (_, edith) = member(&env, "Edith", "MEMBER").await;
    let owner_name: String =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id = $1")
            .bind(env.owner_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();

    // The creator is the Project's admin; an editor is not a contact.
    grant(&env, &project, edith, "EDITOR").await;
    let (status, one) = guide(&env, &outsider, &project).await;
    assert_eq!(status, StatusCode::OK, "{one}");
    assert_eq!(one["contactScope"], "PROJECT_ADMINS");
    assert_eq!(names(&one), std::slice::from_ref(&owner_name));

    // Directly granted admins come first, by name; an admin through a Team follows even when the name sorts before.
    grant(&env, &project, zed, "ADMIN").await;
    grant(&env, &project, bob, "ADMIN").await;
    team_with_role(&env, &project, &[amy], "ADMIN").await;
    let (_, three) = guide(&env, &outsider, &project).await;
    let mut direct = vec![owner_name.clone(), "Bob".to_string(), "Zed".to_string()];
    direct.sort();
    assert_eq!(three["contactScope"], "PROJECT_ADMINS");
    assert_eq!(
        names(&three),
        direct,
        "three direct admins fill the list: {three}"
    );

    // With fewer direct admins the Team's admin is next; still three, and nothing says there are more.
    ungrant(&env, &project, zed).await;
    let (_, mixed) = guide(&env, &outsider, &project).await;
    let mut want = vec![owner_name.clone(), "Bob".to_string()];
    want.sort();
    want.push("Amy".to_string());
    assert_eq!(names(&mixed), want, "{mixed}");

    // Only the display name, the avatar flag and the id of a contact are sent, and nothing else of the Project.
    assert_eq!(
        keys(&mixed),
        ["archived", "contactScope", "contacts", "name", "projectId"]
    );
    for contact in mixed["contacts"].as_array().unwrap() {
        assert_eq!(
            keys(contact),
            ["avatarRevision", "displayName", "hasAvatar", "userId"]
        );
    }
    let text = mixed.to_string();
    for private in [edith.to_string(), zed.to_string()] {
        assert!(!text.contains(&private), "{text}");
    }
    assert!(!text.contains("join.test"));

    // The person is no contact of themself, and a person with a role gets the ordinary not found.
    let (own_status, own_body) = guide(&env, &env.owner_cookie, &project).await;
    assert_eq!(own_status, StatusCode::NOT_FOUND, "{own_body}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_web_route_the_space_list_and_the_mcp_tool_name_the_same_people(pool: PgPool) {
    let env = setup(pool).await;
    let project = project(&env, "Alpha").await;
    let (outsider, outsider_id) = member(&env, "Otto", "MEMBER").await;
    let (_, bob) = member(&env, "Bob", "MEMBER").await;
    grant(&env, &project, bob, "ADMIN").await;
    let token = token_for(&env, &outsider, SCOPES).await;

    let (_, web) = guide(&env, &outsider, &project).await;
    let tool = mcp_ok(
        &env,
        &token,
        "project_join_guide",
        json!({"projectId": project}),
    )
    .await;
    assert_eq!(tool, web);
    let listed = space_project(&env, &outsider, &project).await;
    assert_eq!(listed["participating"], false);
    assert_eq!(
        listed["joinContacts"],
        json!({"contactScope": "PROJECT_ADMINS", "contacts": web["contacts"]})
    );

    // A Project the person takes part in carries no contacts in the list and has no guide.
    grant(&env, &project, outsider_id, "VIEWER").await;
    let own = space_project(&env, &outsider, &project).await;
    assert_eq!(own["participating"], true);
    assert!(own.get("joinContacts").is_none(), "{own}");
    let (status, _) = guide(&env, &outsider, &project).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "project_join_guide",
            json!({"projectId": project})
        )
        .await,
        "not_found"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_deactivated_admin_is_no_contact_and_the_workspace_admins_stand_in_when_none_is_left(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = project(&env, "Alpha").await;
    let (outsider, _) = member(&env, "Otto", "MEMBER").await;
    let (_, bob) = member(&env, "Bob", "MEMBER").await;
    let (_, wanda) = member(&env, "Wanda", "ADMIN").await;
    grant(&env, &project, bob, "ADMIN").await;
    let token = token_for(&env, &outsider, SCOPES).await;

    // The Workspace owner (the creator of the Project) becomes an editor: not a contact as a Project admin.
    let (_, cy) = member(&env, "Cy", "MEMBER").await;
    grant(&env, &project, cy, "ADMIN").await;
    grant(&env, &project, env.owner_id, "EDITOR").await;

    // Bob leaves the Workspace; Cy's account is disabled. Neither can be asked, although both still hold the admin role.
    let (_, with_cy) = guide(&env, &outsider, &project).await;
    assert_eq!(names(&with_cy), ["Bob", "Cy"], "{with_cy}");
    sqlx::query("UPDATE penfii.users SET disabled_at = now() WHERE id = $1")
        .bind(cy)
        .execute(&env.pool)
        .await
        .unwrap();
    let (_, without_cy) = guide(&env, &outsider, &project).await;
    assert_eq!(names(&without_cy), ["Bob"], "{without_cy}");
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/workspaces/{}/members/{bob}", env.workspace_id),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{:?}", removed.body);
    let (_, fallback) = guide(&env, &outsider, &project).await;
    assert_eq!(fallback["contactScope"], "WORKSPACE_ADMINS", "{fallback}");
    let contacts = fallback["contacts"].as_array().unwrap();
    assert_eq!(contacts.len(), 2, "the owner, then the admin: {fallback}");
    assert_eq!(contacts[0]["role"], "OWNER");
    assert_eq!(contacts[1]["userId"], wanda.to_string());
    assert_eq!(contacts[1]["role"], "ADMIN");
    let text = fallback.to_string();
    assert!(!text.contains(&bob.to_string()) && !text.contains(&cy.to_string()));

    // The list shows no admin of the Project for the row (the guide holds the fallback), and the tool answers as the web does.
    let listed = space_project(&env, &outsider, &project).await;
    assert!(listed.get("joinContacts").is_none(), "{listed}");
    assert_eq!(
        mcp_ok(
            &env,
            &token,
            "project_join_guide",
            json!({"projectId": project})
        )
        .await,
        fallback
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_unknown_or_foreign_project_is_not_found_alike(pool: PgPool) {
    let env = setup(pool).await;
    let project = project(&env, "Alpha").await;
    let (outsider, _) = member(&env, "Otto", "MEMBER").await;
    let token = token_for(&env, &outsider, SCOPES).await;

    // A Project that is in the trash, one that never existed and a person of another Workspace all get the same answer.
    let stranger = {
        let (cookie, _) = member(&env, "Sam", "MEMBER").await;
        sqlx::query(
            "DELETE FROM penfii.workspace_members WHERE user_id = (SELECT id FROM penfii.users WHERE email_key = 'sam@join.test')
               AND workspace_id = $1",
        )
        .bind(env.workspace_id)
        .execute(&env.pool)
        .await
        .unwrap();
        cookie
    };
    let trash = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/commands/trash"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(trash.status.is_success(), "{:?}", trash.body);
    let unknown = Uuid::new_v4().to_string();
    let (trashed_status, trashed_body) = guide(&env, &outsider, &project).await;
    let (unknown_status, unknown_body) = guide(&env, &outsider, &unknown).await;
    assert_eq!(trashed_status, StatusCode::NOT_FOUND);
    assert_eq!(
        (trashed_status, &trashed_body),
        (unknown_status, &unknown_body)
    );
    let (away_status, away_body) = guide(&env, &stranger, &project).await;
    assert_eq!((away_status, &away_body), (unknown_status, &unknown_body));
    for id in [&project, &unknown] {
        assert_eq!(
            mcp_err(&env, &token, "project_join_guide", json!({"projectId": id})).await,
            "not_found"
        );
    }
    // The trashed Project is not in the list either, so no contact of it is.
    let space = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{}/space", env.workspace_id),
        &outsider,
        None,
        None,
    )
    .await;
    assert!(
        !space.body.to_string().contains("Alpha"),
        "{:?}",
        space.body
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_of_admins_shows_on_the_next_read(pool: PgPool) {
    let env = setup(pool).await;
    let project = project(&env, "Alpha").await;
    let (outsider, _) = member(&env, "Otto", "MEMBER").await;
    let (_, bob) = member(&env, "Bob", "MEMBER").await;
    let owner_name: String =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id = $1")
            .bind(env.owner_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    let (_, before) = guide(&env, &outsider, &project).await;
    assert_eq!(names(&before), [owner_name]);
    grant(&env, &project, bob, "ADMIN").await;
    let (_, after) = guide(&env, &outsider, &project).await;
    assert!(names(&after).contains(&"Bob".to_string()), "{after}");
    let listed = space_project(&env, &outsider, &project).await;
    assert_eq!(listed["joinContacts"]["contacts"], after["contacts"]);
    // Demoted again, the person is no contact.
    grant(&env, &project, bob, "VIEWER").await;
    let (_, demoted) = guide(&env, &outsider, &project).await;
    assert!(!names(&demoted).contains(&"Bob".to_string()), "{demoted}");
}
