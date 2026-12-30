//! PFI-299: a Doc says where its Project stands, so that a page and a tree can give the reason and a name instead of an
//! id; the name is for the Project's participants alone.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_ok, user_id};

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_and_the_tree_say_where_the_project_stands_and_name_it_to_its_people(pool: PgPool) {
    let env = setup(pool).await;
    let owner = env.owner_cookie.clone();
    let token = token_for(&env, &owner, "workspace:read doc:read").await;
    let outsider = add_member(&env, "qa-docstate@penfii.test", "MEMBER").await;
    let outsider_id = user_id(&env, "qa-docstate@penfii.test").await;
    let post = async |path: String, body: Value| {
        let key = Uuid::new_v4().to_string();
        let reply = rest(&env, "POST", &path, &owner, Some(&key), Some(body)).await;
        assert!(reply.status.is_success(), "{path}: {}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    };
    let workspace = env.workspace_id;
    let project = post(
        format!("/v1/workspaces/{workspace}/projects"),
        json!({"name": "Harbor", "teamIds": []}),
    )
    .await;
    let doc = post(
        format!("/v1/workspaces/{workspace}/docs"),
        json!({"title": "notes", "projectId": project, "visibility": "WORKSPACE"}),
    )
    .await;

    // What the web and an AI app are told; the two agree.
    let read = async |cookie: &str| {
        let page = rest(&env, "GET", &format!("/v1/docs/{doc}"), cookie, None, None).await;
        assert_eq!(page.status, 200, "{}", page.body);
        let tree = rest(
            &env,
            "GET",
            &format!("/v1/workspaces/{workspace}/docs/tree"),
            cookie,
            None,
            None,
        )
        .await;
        assert_eq!(tree.status, 200, "{}", tree.body);
        (page.body, tree.body["nodes"][0].clone())
    };
    let states = |state: &str, name: Value| json!([{"id": project, "state": state, "name": name}]);
    let (page, node) = read(&owner).await;
    assert_eq!(page["projects"], states("ACTIVE", json!("Harbor")));
    assert!(node.get("trashedProject").is_none(), "{node}");
    assert_eq!(
        read(&outsider).await.0["projects"],
        states("ACTIVE", Value::Null)
    );

    let move_to = async |state: &str| {
        sqlx::query(&format!(
            "UPDATE penfii.projects SET {state} WHERE id = $1::uuid"
        ))
        .bind(&project)
        .execute(&env.pool)
        .await
        .unwrap();
    };
    move_to("archived_at = now()").await;
    let (page, node) = read(&owner).await;
    assert_eq!(page["projects"], states("ARCHIVED", json!("Harbor")));
    assert!(node.get("trashedProject").is_none(), "{node}");

    move_to("trashed_at = now(), trashed_by = (SELECT id FROM penfii.users LIMIT 1)").await;
    let (page, node) = read(&owner).await;
    assert_eq!(page["projects"], states("TRASHED", json!("Harbor")));
    assert_eq!(node["trashedProject"], json!({"name": "Harbor"}));
    let (page, node) = read(&outsider).await;
    assert_eq!(
        page["projects"],
        states("TRASHED", Value::Null),
        "{outsider_id}"
    );
    assert_eq!(node["trashedProject"], json!({"name": null}));
    assert!(!page.to_string().contains("Harbor") && !node.to_string().contains("Harbor"));

    let app = mcp_ok(&env, &token, "doc_get", json!({"docId": doc})).await;
    assert_eq!(app["projects"], states("TRASHED", json!("Harbor")));
}
