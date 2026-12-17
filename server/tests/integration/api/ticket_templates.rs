//! Ticket templates (PFI-150) and label groups (PFI-169) through the API.

use super::estimates::{patch_as, set_unit};
use super::{
    World, call, get_as, grant, make_ticket, new_project, post_as, user_id_of, viewer_cookie,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn delete_as(world: &World, cookie: &str, path: &str) -> (StatusCode, Value) {
    let (status, value, _) = call(&world.app, "DELETE", path, Some(cookie), None, None).await;
    (status, value)
}

async fn make_template(
    world: &World,
    project: &str,
    key: &str,
    body: Value,
) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
        key,
        body,
    )
    .await
}

async fn make_label(world: &World, project: &str, name: &str) -> String {
    let (status, label) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/labels"),
        &format!("label-{name}"),
        json!({"name": name}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{label}");
    label["id"].as_str().unwrap().to_owned()
}

async fn make_group(world: &World, project: &str, name: &str, selection: &str) -> Value {
    let (status, group) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
        &format!("group-{name}"),
        json!({"name": name, "selection": selection}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{group}");
    group
}

async fn move_label(world: &World, label: &str, group: Option<&str>) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/labels/{label}/commands/move"),
        "",
        json!({"groupId": group}),
    )
    .await
}

/// A member with a role in the Project, signed in.
async fn member(world: &World, project: &str, email: &str, role: &str) -> String {
    let cookie = viewer_cookie(world, world.workspace_id, email).await;
    let user = user_id_of(world, email).await;
    grant(world, project, user, role).await;
    cookie
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_admin_keeps_templates_that_start_a_ticket(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Templates").await;
    let label = make_label(world, &project, "bug").await;

    let (status, bug) = make_template(
        world,
        &project,
        "t-1",
        json!({"name": "  Bug report ", "summary": "Steps, expected, actual", "title": "[Bug] ",
               "descriptionMd": "## Steps\n\n- [ ] one\n- [ ] two\n", "priority": "HIGH", "labelIds": [label]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{bug}");
    assert_eq!(bug["name"], "Bug report");
    assert_eq!(bug["version"], 1);
    assert_eq!(bug["isDefault"], false);
    assert_eq!(bug["unavailable"], json!([]));
    assert_eq!(bug["descriptionMd"], "## Steps\n\n- [ ] one\n- [ ] two\n");

    // The same key and request replays the first answer; the same key with another request is a conflict.
    let (status, again) = make_template(
        world,
        &project,
        "t-1",
        json!({"name": "  Bug report ", "summary": "Steps, expected, actual", "title": "[Bug] ",
               "descriptionMd": "## Steps\n\n- [ ] one\n- [ ] two\n", "priority": "HIGH", "labelIds": [label]}),
    )
    .await;
    assert_eq!((status, &again["id"]), (StatusCode::CREATED, &bug["id"]));
    let (status, _) = make_template(world, &project, "t-1", json!({"name": "Other"})).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Names are unique in the Project ignoring case; another Project may reuse one.
    let (status, taken) =
        make_template(world, &project, "t-2", json!({"name": "BUG REPORT"})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{taken}");
    assert_eq!(taken["code"], "ticket_template_name_taken");
    let (other, _) = new_project(world, world.workspace_id, "Other").await;
    let (status, _) = make_template(world, &other, "t-3", json!({"name": "bug report"})).await;
    assert_eq!(status, StatusCode::CREATED);

    // Name and summary limits count characters.
    let (status, _) = make_template(world, &project, "t-4", json!({"name": "   "})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = make_template(world, &project, "t-5", json!({"name": "가".repeat(81)})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = make_template(
        world,
        &project,
        "t-6",
        json!({"name": "가".repeat(80), "summary": "나".repeat(200)}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = make_template(
        world,
        &project,
        "t-7",
        json!({"name": "long summary", "summary": "나".repeat(201)}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = make_template(
        world,
        &project,
        "t-8",
        json!({"name": "two lines", "summary": "a\nb"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let names: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    assert_eq!(names[0], "Bug report");

    // Edit with the version it was read at; a stale version changes nothing and names the current one.
    let id = bug["id"].as_str().unwrap();
    let (status, edited) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "title": "[Defect] ", "priority": null, "labelIds": []}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(
        (edited["version"].as_i64(), edited["title"].as_str()),
        (Some(2), Some("[Defect] "))
    );
    assert_eq!(edited["priority"], Value::Null);
    assert_eq!(edited["labelIds"], json!([]));
    // The text that was not sent is kept as it was.
    assert_eq!(edited["descriptionMd"], bug["descriptionMd"]);
    let (status, stale) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "title": "lost"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");
    assert_eq!(
        (stale["code"].as_str(), stale["currentVersion"].as_i64()),
        (Some("version_conflict"), Some(2))
    );
    let (status, same) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
    )
    .await;
    assert_eq!(
        (status, same["title"].as_str()),
        (StatusCode::OK, Some("[Defect] "))
    );

    // Delete needs the current version too, and frees the name.
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}?expectedVersion=1"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}?expectedVersion=2"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 2, "title": "after delete"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = make_template(world, &project, "t-9", json!({"name": "Bug report"})).await;
    assert_eq!(status, StatusCode::CREATED);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn at_most_one_template_is_the_default_and_deleting_it_clears_the_mark(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Defaults").await;
    let (_, first) = make_template(
        world,
        &project,
        "d-1",
        json!({"name": "A", "isDefault": true}),
    )
    .await;
    let (_, second) = make_template(world, &project, "d-2", json!({"name": "B"})).await;
    assert_eq!(
        (first["isDefault"].clone(), second["isDefault"].clone()),
        (json!(true), json!(false))
    );

    let b = second["id"].as_str().unwrap();
    let (status, now) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{b}"),
        "",
        json!({"expectedVersion": 1, "isDefault": true}),
    )
    .await;
    assert_eq!(
        (status, now["isDefault"].clone()),
        (StatusCode::OK, json!(true)),
        "{now}"
    );
    let (_, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    let marks: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["name"].as_str().unwrap().to_owned(),
                t["isDefault"].as_bool().unwrap(),
                t["version"].as_i64().unwrap(),
            )
        })
        .collect();
    // The earlier default lost the mark (its version moved with it).
    assert_eq!(marks, vec![("A".into(), false, 2), ("B".into(), true, 2)]);

    // Created as the default: the earlier one is cleared in the same step.
    let (status, third) = make_template(
        world,
        &project,
        "d-3",
        json!({"name": "C", "isDefault": true}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{third}");
    let (_, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    let defaults: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["isDefault"] == true)
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(defaults, vec!["C".to_owned()]);

    // Clearing it, and deleting it, leaves no default.
    let c = third["id"].as_str().unwrap();
    let (status, cleared) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{c}"),
        "",
        json!({"expectedVersion": 1, "isDefault": false}),
    )
    .await;
    assert_eq!(
        (status, cleared["isDefault"].clone()),
        (StatusCode::OK, json!(false))
    );
    let (_, again) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{c}"),
        "",
        json!({"expectedVersion": 2, "isDefault": true}),
    )
    .await;
    assert_eq!(again["isDefault"], true);
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{c}?expectedVersion=3"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    assert!(
        list.as_array()
            .unwrap()
            .iter()
            .all(|t| t["isDefault"] == false),
        "{list}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn templates_follow_the_project_roles_and_stay_in_their_project(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Roles").await;
    let (other, _) = new_project(world, world.workspace_id, "Elsewhere").await;
    let (_, template) = make_template(world, &project, "r-1", json!({"name": "Mine"})).await;
    let id = template["id"].as_str().unwrap();

    let editor = member(world, &project, "tpl-editor@penfii.test", "EDITOR").await;
    let viewer = member(world, &project, "tpl-viewer@penfii.test", "VIEWER").await;
    let stranger = viewer_cookie(world, world.workspace_id, "tpl-stranger@penfii.test").await;

    // An editor reads and uses; only an admin writes.
    let (status, list) = get_as(
        world,
        &editor,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list.as_array().unwrap().len(), 1);
    let (status, _) = get_as(world, &editor, &format!("/v1/ticket-templates/{id}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = post_as(
        world,
        &editor,
        &format!("/v1/projects/{project}/ticket-templates"),
        "r-2",
        json!({"name": "Nope"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = patch_as(
        world,
        &editor,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "title": "x"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = delete_as(
        world,
        &editor,
        &format!("/v1/ticket-templates/{id}?expectedVersion=1"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // A viewer cannot create Tickets, so the templates are not for them: not even their existence is shown.
    let (status, _) = get_as(
        world,
        &viewer,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = get_as(world, &viewer, &format!("/v1/ticket-templates/{id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = post_as(
        world,
        &viewer,
        &format!("/v1/projects/{project}/ticket-templates"),
        "r-3",
        json!({"name": "Nope"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Someone with no role in the Project finds neither the list nor the template.
    let (status, _) = get_as(
        world,
        &stranger,
        &format!("/v1/projects/{other}/ticket-templates"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get_as(world, &stranger, &format!("/v1/ticket-templates/{id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = delete_as(
        world,
        &stranger,
        &format!("/v1/ticket-templates/{id}?expectedVersion=1"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // A template of another Project is never in this Project's list, and a value of another Project is refused.
    let other_label = make_label(world, &other, "elsewhere").await;
    let (status, refused) = make_template(
        world,
        &project,
        "r-4",
        json!({"name": "Foreign", "labelIds": [other_label]}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    let (_, other_list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{other}/ticket-templates"),
    )
    .await;
    assert_eq!(other_list, json!([]));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_template_is_checked_like_a_new_ticket_when_it_is_saved(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Checks").await;
    let (other, _) = new_project(world, world.workspace_id, "Other").await;
    let go = |n: u32, body: Value| {
        let project = project.clone();
        async move { make_template(world, &project, &format!("c-{n}"), body).await }
    };

    let (status, v) = go(1, json!({"name": "p", "priority": "NOW"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let (status, _) = go(2, json!({"name": "t", "title": "가".repeat(301)})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = go(3, json!({"name": "t", "title": "가".repeat(300)})).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = go(4, json!({"name": "type", "typeId": Uuid::new_v4()})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = go(5, json!({"name": "label", "labelIds": [Uuid::new_v4()]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let label = make_label(world, &project, "same").await;
    let (status, _) = go(6, json!({"name": "twice", "labelIds": [label, label]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = go(7, json!({"name": "ghost", "assigneeId": Uuid::new_v4()})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // A person who is in the Workspace but does not take part in the Project cannot be named.
    viewer_cookie(world, world.workspace_id, "tpl-outsider@penfii.test").await;
    let outsider = user_id_of(world, "tpl-outsider@penfii.test").await;
    let (status, refused) = go(8, json!({"name": "outsider", "assigneeId": outsider})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    grant(world, &project, outsider, "EDITOR").await;
    let (status, _) = go(9, json!({"name": "insider", "assigneeId": outsider})).await;
    assert_eq!(status, StatusCode::CREATED);

    // An estimate needs a unit in the Project and takes the Project's number rules.
    let (status, refused) = go(10, json!({"name": "estimate", "estimate": "3"})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "estimate_not_allowed");
    let (status, _) = set_unit(world, &project, "POINTS").await;
    assert_eq!(status, StatusCode::OK);
    let (status, estimated) = go(11, json!({"name": "estimate", "estimate": "3"})).await;
    assert_eq!(status, StatusCode::CREATED, "{estimated}");
    assert_eq!(estimated["estimate"], "3");
    let (status, _) = go(12, json!({"name": "estimate nan", "estimate": "many"})).await;
    assert!(status.is_client_error(), "{status}");

    // A template carries no files (the writer's readable file links become their labels, as for a Doc template); a link to a
    // file nobody can use here is refused as it is in a Ticket's description.
    let file = Uuid::new_v4();
    let (status, refused) = go(
        13,
        json!({"name": "files", "descriptionMd": format!("see [the doc](penfii:file/{file}) and ![shot](penfii:file/{file})")}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "file_unusable");
    // A reference to a Ticket the writer cannot read is refused too.
    let (status, ticket) =
        make_ticket(world, &other, "c-ticket", json!({"title": "elsewhere"})).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let (status, text) = go(16, json!({"name": "ref", "descriptionMd": format!("see [it](penfii:ticket/{})", ticket["id"].as_str().unwrap())})).await;
    assert_eq!(status, StatusCode::CREATED, "{text}");
    let (status, refused) = go(17, json!({"name": "ghost ref", "descriptionMd": format!("see [it](penfii:ticket/{})", Uuid::new_v4())})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "reference_forbidden");
    let (status, nul) = go(14, json!({"name": "nul", "descriptionMd": "a\u{0}b"})).await;
    assert_eq!(
        (status, nul["code"].as_str()),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Some("body_invalid_character")
        ),
        "{nul}"
    );
    // The old field name is refused with the new one.
    let (status, renamed) = go(15, json!({"name": "old", "description": "text"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(renamed["code"], "content_field_renamed");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_keeps_at_most_fifty_templates(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Many").await;
    for n in 0..50 {
        let (status, v) = make_template(
            world,
            &project,
            &format!("m-{n}"),
            json!({"name": format!("T{n}")}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{n}: {v}");
    }
    let (status, v) = make_template(world, &project, "m-over", json!({"name": "T50"})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["code"], "ticket_template_limit");
    // A deleted template frees its place.
    let (_, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/ticket-templates"),
    )
    .await;
    let first = list[0]["id"].as_str().unwrap();
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{first}?expectedVersion=1"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = make_template(world, &project, "m-again", json!({"name": "T50"})).await;
    assert_eq!(status, StatusCode::CREATED);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reader_is_told_which_values_cannot_be_used_today(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Drift").await;
    let alpha = make_label(world, &project, "alpha").await;
    let beta = make_label(world, &project, "beta").await;
    let gamma = make_label(world, &project, "gamma").await;
    viewer_cookie(world, world.workspace_id, "tpl-leaver@penfii.test").await;
    let leaver = user_id_of(world, "tpl-leaver@penfii.test").await;
    grant(world, &project, leaver, "EDITOR").await;
    let (status, template) = make_template(
        world,
        &project,
        "u-1",
        json!({"name": "Drifting", "labelIds": [alpha, beta, gamma], "assigneeId": leaver}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{template}");
    let id = template["id"].as_str().unwrap().to_owned();
    assert_eq!(template["unavailable"], json!([]));

    // A label that is retired later, and a person who leaves the Project.
    sqlx::query("UPDATE penfii.labels SET retired_at=now() WHERE id=$1::uuid")
        .bind(&alpha)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.project_user_grants WHERE project_id=$1::uuid AND user_id=$2")
        .bind(&project)
        .bind(leaver)
        .execute(&world.pool)
        .await
        .unwrap();
    // beta and gamma join one group that then becomes single-choice (the conversion is refused while a live ticket has both; none does).
    let group = make_group(world, &project, "Area", "SINGLE").await;
    let group_id = group["id"].as_str().unwrap();
    assert_eq!(
        move_label(world, &beta, Some(group_id)).await.0,
        StatusCode::OK
    );
    assert_eq!(
        move_label(world, &gamma, Some(group_id)).await.0,
        StatusCode::OK
    );

    let (status, read) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{read}");
    let problems = read["unavailable"].as_array().unwrap();
    let find = |code: &str| {
        problems
            .iter()
            .find(|p| p["code"] == code)
            .unwrap_or_else(|| panic!("{code} in {problems:?}"))
    };
    assert_eq!(find("labels_unavailable")["labelIds"], json!([alpha]));
    assert_eq!(find("assignee_unavailable")["field"], "assigneeId");
    let single = find("label_group_single");
    assert_eq!(single["groupName"], "Area");
    assert_eq!(single["labelIds"], json!([beta, gamma]));
    // The values themselves stay as saved, and nothing says anything private about the person who left.
    assert_eq!(read["labelIds"].as_array().unwrap().len(), 3);
    assert!(
        !find("assignee_unavailable")
            .to_string()
            .contains("tpl-leaver")
    );

    // Saving it again is refused while it would break the single-choice rule; fixing the labels is accepted.
    let (status, refused) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "title": "again"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    let (status, fixed) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "labelIds": [beta], "assigneeId": null}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{fixed}");
    assert_eq!(fixed["unavailable"], json!([]));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_template_is_not_applied_by_the_server_and_is_not_linked_to_its_tickets(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Independent").await;
    let (_, template) = make_template(
        world,
        &project,
        "i-1",
        json!({"name": "Default one", "title": "From template", "priority": "URGENT", "isDefault": true}),
    )
    .await;
    // A plain create does not use the default.
    let (status, plain) = make_ticket(world, &project, "i-t1", json!({"title": "Plain"})).await;
    assert_eq!(status, StatusCode::CREATED, "{plain}");
    assert_eq!(plain["priority"], Value::Null);
    // A client that reads it sends an ordinary create.
    let (status, made) = make_ticket(
        world,
        &project,
        "i-t2",
        json!({"title": template["title"], "priority": template["priority"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(
        (made["title"].as_str(), made["priority"].as_str()),
        (Some("From template"), Some("URGENT"))
    );
    // Changing and deleting the template leaves the ticket as it is.
    let id = template["id"].as_str().unwrap();
    patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}"),
        "",
        json!({"expectedVersion": 1, "title": "Changed", "priority": "LOW"}),
    )
    .await;
    delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/ticket-templates/{id}?expectedVersion=2"),
    )
    .await;
    let ticket = made["id"].as_str().unwrap();
    let (status, kept) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{ticket}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            kept["title"].as_str(),
            kept["priority"].as_str(),
            kept["revisionNo"].as_i64()
        ),
        (
            Some("From template"),
            Some("URGENT"),
            made["revisionNo"].as_i64()
        )
    );
}

// Label groups ---------------------------------------------------------------------------------------------------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn label_groups_are_named_ordered_and_leave_their_labels_when_deleted(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Groups").await;
    let acme = make_label(world, &project, "Acme").await;
    let north = make_label(world, &project, "North").await;
    let (status, ticket) = make_ticket(
        world,
        &project,
        "g-t1",
        json!({"title": "Tagged", "labelIds": [acme, north]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");

    let customer = make_group(world, &project, "Customer", "MULTIPLE").await;
    let area = make_group(world, &project, "Area", "SINGLE").await;
    assert_eq!(
        (customer["position"].clone(), area["position"].clone()),
        (json!(0), json!(1))
    );
    let (status, taken) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
        "g-dup",
        json!({"name": " customer "}),
    )
    .await;
    assert_eq!(
        (status, taken["code"].clone()),
        (StatusCode::CONFLICT, json!("label_group_name_taken")),
        "{taken}"
    );
    let (status, _) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
        "g-bad",
        json!({"name": "x", "selection": "MANY"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
        "g-long",
        json!({"name": "가".repeat(51)}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let customer_id = customer["id"].as_str().unwrap();
    let area_id = area["id"].as_str().unwrap();
    assert_eq!(
        move_label(world, &acme, Some(customer_id)).await.0,
        StatusCode::OK
    );
    assert_eq!(
        move_label(world, &north, Some(area_id)).await.0,
        StatusCode::OK
    );
    let (_, labels) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/labels"),
    )
    .await;
    let in_group: Vec<_> = labels
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            (
                l["name"].as_str().unwrap(),
                l["groupId"].as_str().map(str::to_owned),
            )
        })
        .collect();
    assert_eq!(
        in_group,
        vec![
            ("Acme", Some(customer_id.to_owned())),
            ("North", Some(area_id.to_owned()))
        ]
    );
    // A ticket shows the group of each label.
    let tid = ticket["id"].as_str().unwrap();
    let (_, read) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{tid}")).await;
    assert_eq!(read["labels"][0]["groupId"], customer_id);

    // Order: move Area first; the others keep their order around it.
    let (status, moved) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{area_id}"),
        "",
        json!({"expectedVersion": 1, "position": 0}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let (_, groups) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
    )
    .await;
    let order: Vec<_> = groups
        .as_array()
        .unwrap()
        .iter()
        .map(|g| (g["name"].as_str().unwrap(), g["position"].as_i64().unwrap()))
        .collect();
    assert_eq!(order, vec![("Area", 0), ("Customer", 1)]);
    // Rename; a stale version is refused; a name of another group is taken.
    let (status, renamed) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{customer_id}"),
        "",
        json!({"expectedVersion": 1, "name": "Client"}),
    )
    .await;
    assert_eq!(
        (status, renamed["name"].clone(), renamed["version"].clone()),
        (StatusCode::OK, json!("Client"), json!(2)),
        "{renamed}"
    );
    let (status, stale) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{customer_id}"),
        "",
        json!({"expectedVersion": 1, "name": "Stale"}),
    )
    .await;
    assert_eq!(
        (status, stale["currentVersion"].clone()),
        (StatusCode::CONFLICT, json!(2))
    );
    let (status, clash) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{customer_id}"),
        "",
        json!({"expectedVersion": 2, "name": "AREA"}),
    )
    .await;
    assert_eq!(
        (status, clash["code"].clone()),
        (StatusCode::CONFLICT, json!("label_group_name_taken"))
    );

    // Deleting a group only takes its labels out of it: ids and ticket relations stay.
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{area_id}?expectedVersion=1"),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "the version moved with the order change"
    );
    let (status, _) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{area_id}?expectedVersion=2"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, labels) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/labels"),
    )
    .await;
    assert!(
        labels
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["id"] == north)
            .unwrap()
            .get("groupId")
            .is_none(),
        "{labels}"
    );
    let (_, read) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{tid}")).await;
    assert_eq!(read["labels"].as_array().unwrap().len(), 2);
    let (_, groups) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
    )
    .await;
    assert_eq!(
        groups[0]["position"], 0,
        "the remaining group closes the gap"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn label_groups_are_written_by_whoever_may_write_labels_and_read_by_every_participant(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Who").await;
    let group = make_group(world, &project, "Seen", "MULTIPLE").await;
    let id = group["id"].as_str().unwrap();
    let editor = member(world, &project, "grp-editor@penfii.test", "EDITOR").await;
    let viewer = member(world, &project, "grp-viewer@penfii.test", "VIEWER").await;
    let stranger = viewer_cookie(world, world.workspace_id, "grp-stranger@penfii.test").await;

    let (status, created) = post_as(
        world,
        &editor,
        &format!("/v1/projects/{project}/label-groups"),
        "w-1",
        json!({"name": "By editor"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let (status, list) = get_as(
        world,
        &viewer,
        &format!("/v1/projects/{project}/label-groups"),
    )
    .await;
    assert_eq!(
        (status, list.as_array().map(Vec::len)),
        (StatusCode::OK, Some(2))
    );
    let (status, _) = post_as(
        world,
        &viewer,
        &format!("/v1/projects/{project}/label-groups"),
        "w-2",
        json!({"name": "By viewer"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = patch_as(
        world,
        &viewer,
        &format!("/v1/label-groups/{id}"),
        "",
        json!({"expectedVersion": 1, "name": "Renamed"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = delete_as(
        world,
        &viewer,
        &format!("/v1/label-groups/{id}?expectedVersion=1"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let label = make_label(world, &project, "someone").await;
    assert_eq!(move_label(world, &label, Some(id)).await.0, StatusCode::OK);
    let (status, _) = post_as(
        world,
        &viewer,
        &format!("/v1/labels/{label}/commands/move"),
        "",
        json!({"groupId": null}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = get_as(
        world,
        &stranger,
        &format!("/v1/projects/{project}/label-groups"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = post_as(
        world,
        &stranger,
        &format!("/v1/labels/{label}/commands/move"),
        "",
        json!({"groupId": null}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A group of another Project cannot take this Project's label.
    let (other, _) = new_project(world, world.workspace_id, "Another").await;
    let foreign = make_group(world, &other, "Foreign", "MULTIPLE").await;
    let (status, _) = move_label(world, &label, foreign["id"].as_str()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_single_choice_group_holds_one_label_of_a_ticket_in_every_write_path(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Single").await;
    let group = make_group(world, &project, "Customer", "SINGLE").await;
    let gid = group["id"].as_str().unwrap();
    let acme = make_label(world, &project, "Acme").await;
    let beta = make_label(world, &project, "Beta").await;
    let urgent = make_label(world, &project, "urgent").await;
    move_label(world, &acme, Some(gid)).await;
    move_label(world, &beta, Some(gid)).await;

    // Create: two of the group are refused and name the group; one is fine, with any label of no group.
    let (status, refused) = make_ticket(
        world,
        &project,
        "s-1",
        json!({"title": "two", "labelIds": [acme, beta]}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(
        (refused["code"].as_str(), refused["groupName"].as_str()),
        (Some("label_group_single"), Some("Customer"))
    );
    let (status, ticket) = make_ticket(
        world,
        &project,
        "s-2",
        json!({"title": "one", "labelIds": [acme, urgent]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let id = ticket["id"].as_str().unwrap();
    let revision = ticket["revisionNo"].as_i64().unwrap();
    // Update (the whole set): the same rule; nothing changes when refused.
    let (status, refused) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}"),
        "s-3",
        json!({"expectedRevision": revision, "labelIds": [acme, beta]}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    let (_, read) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    assert_eq!(
        (
            read["revisionNo"].as_i64(),
            read["labels"].as_array().map(Vec::len)
        ),
        (Some(revision), Some(2))
    );
    // Replacing the one by choosing another is a normal edit, and so is choosing none.
    let (status, swapped) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{id}"),
        "s-4",
        json!({"expectedRevision": revision, "labelIds": [beta, urgent]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{swapped}");
    let names: Vec<_> = swapped["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Beta", "urgent"]);

    // Bulk add: one label of the group replaces the ticket's own; two of the group in one request refuse the request whole.
    let bulk = format!("/v1/workspaces/{}/tickets/bulk", world.workspace_id);
    let (status, ambiguous) = post_as(
        world,
        &world.owner_cookie,
        &bulk,
        "s-5",
        json!({"ticketIds": [id], "change": {"type": "ADD_LABELS", "labelIds": [acme, beta]}}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{ambiguous}");
    assert_eq!(ambiguous["code"], "label_group_single");
    let (status, done) = post_as(
        world,
        &world.owner_cookie,
        &bulk,
        "s-6",
        json!({"ticketIds": [id], "change": {"type": "ADD_LABELS", "labelIds": [acme]}}),
    )
    .await;
    assert_eq!(
        (status, done["succeeded"].as_i64()),
        (StatusCode::OK, Some(1)),
        "{done}"
    );
    let (_, read) = get_as(world, &world.owner_cookie, &format!("/v1/tickets/{id}")).await;
    let names: Vec<_> = read["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Acme", "urgent"], "Beta was replaced by Acme");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_conversion_that_would_break_a_ticket_lists_the_tickets_and_changes_nothing(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Conflicts").await;
    let group = make_group(world, &project, "Customer", "MULTIPLE").await;
    let gid = group["id"].as_str().unwrap();
    let acme = make_label(world, &project, "Acme").await;
    let beta = make_label(world, &project, "Beta").await;
    move_label(world, &acme, Some(gid)).await;
    move_label(world, &beta, Some(gid)).await;
    let (_, both) = make_ticket(
        world,
        &project,
        "k-1",
        json!({"title": "Has both", "labelIds": [acme, beta]}),
    )
    .await;
    let (_, one) = make_ticket(
        world,
        &project,
        "k-2",
        json!({"title": "Has one", "labelIds": [acme]}),
    )
    .await;
    let (_, archived) = make_ticket(
        world,
        &project,
        "k-3",
        json!({"title": "Archived", "labelIds": [acme, beta]}),
    )
    .await;
    let archived_id = archived["id"].as_str().unwrap();
    let (status, _) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{archived_id}/commands/archive"),
        "k-arch",
        json!({}),
    )
    .await;
    assert!(status.is_success(), "{status}");
    let _ = one;

    let (status, refused) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{gid}"),
        "",
        json!({"expectedVersion": 1, "selection": "SINGLE"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "label_group_conflict");
    assert_eq!(refused["blocked"], false);
    let conflicts = refused["conflicts"].as_array().unwrap();
    assert_eq!(
        conflicts.len(),
        1,
        "an archived ticket is not checked: {refused}"
    );
    assert_eq!(conflicts[0]["key"], both["key"]);
    assert_eq!(conflicts[0]["title"], "Has both");
    assert_eq!(conflicts[0]["labelIds"].as_array().unwrap().len(), 2);
    let (_, groups) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/label-groups"),
    )
    .await;
    assert_eq!(groups[0]["selection"], "MULTIPLE", "nothing was changed");

    // Settling the ticket one by one (an ordinary edit) lets the conversion through; the archived ticket keeps both.
    let bid = both["id"].as_str().unwrap();
    let (status, _) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{bid}"),
        "k-fix",
        json!({"expectedRevision": both["revisionNo"], "labelIds": [acme]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, single) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{gid}"),
        "",
        json!({"expectedVersion": 1, "selection": "SINGLE"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{single}");
    let (_, kept) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/tickets/{archived_id}"),
    )
    .await;
    assert_eq!(kept["labels"].as_array().unwrap().len(), 2);

    // Moving another label that a ticket carries together with a label of the single group is refused the same way.
    let gamma = make_label(world, &project, "Gamma").await;
    let (_, mixed) = make_ticket(
        world,
        &project,
        "k-4",
        json!({"title": "Acme and Gamma", "labelIds": [acme, gamma]}),
    )
    .await;
    let (status, refused) = move_label(world, &gamma, Some(gid)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["conflicts"][0]["key"], mixed["key"]);
    // Single to multiple and into multiple groups need no check.
    let (status, _) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{gid}"),
        "",
        json!({"expectedVersion": 2, "selection": "MULTIPLE"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(move_label(world, &gamma, Some(gid)).await.0, StatusCode::OK);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_conflict_in_a_ticket_the_person_cannot_open_is_not_named_or_counted(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Hidden").await;
    let editor = member(world, &project, "hid-editor@penfii.test", "EDITOR").await;
    let group = make_group(world, &project, "Customer", "MULTIPLE").await;
    let gid = group["id"].as_str().unwrap();
    let acme = make_label(world, &project, "Acme").await;
    let beta = make_label(world, &project, "Beta").await;
    move_label(world, &acme, Some(gid)).await;
    move_label(world, &beta, Some(gid)).await;
    let (_, open) = make_ticket(
        world,
        &project,
        "h-1",
        json!({"title": "Open conflict", "labelIds": [acme, beta]}),
    )
    .await;
    // The second ticket is in a private channel the editor is not in.
    let (status, channel, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{}/channels", world.workspace_id),
        Some(&world.owner_cookie),
        None,
        Some(json!({"name": "hidden conflicts", "visibility": "PRIVATE", "projectId": project})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{channel}");
    let (status, secret) = make_ticket(
        world,
        &project,
        "h-2",
        json!({"title": "Secret conflict", "channelId": channel["id"], "labelIds": [acme, beta]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{secret}");

    // The editor is told of the ticket they may open, and only that there is more; nothing names or counts the other.
    let (status, refused) = patch_as(
        world,
        &editor,
        &format!("/v1/label-groups/{gid}"),
        "",
        json!({"expectedVersion": 1, "selection": "SINGLE"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["blocked"], true);
    let conflicts = refused["conflicts"].as_array().unwrap();
    assert_eq!(conflicts.len(), 1, "{refused}");
    assert_eq!(conflicts[0]["key"], open["key"]);
    assert!(!refused.to_string().contains("Secret conflict"));
    assert!(
        !refused
            .to_string()
            .contains(secret["key"].as_str().unwrap())
    );

    // The owner can open both.
    let (status, refused) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{gid}"),
        "",
        json!({"expectedVersion": 1, "selection": "SINGLE"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(
        (
            refused["blocked"].clone(),
            refused["conflicts"].as_array().map(Vec::len)
        ),
        (json!(false), Some(2))
    );
}

// Saved Views by label group (PFI-169) ------------------------------------------------------------------------------

async fn view_body(world: &World, project: &str, key: &str, body: Value) -> (StatusCode, Value) {
    post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
        key,
        body,
    )
    .await
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_view_keeps_the_flat_label_filter_as_it_was_and_stores_label_sets_as_chosen(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "View sets").await;
    let acme = make_label(world, &project, "Acme").await;
    let beta = make_label(world, &project, "Beta").await;
    let north = make_label(world, &project, "North").await;
    let customer = make_group(world, &project, "Customer", "SINGLE").await;
    let customer_id = customer["id"].as_str().unwrap().to_owned();
    let (status, moved) = move_label(world, &acme, Some(&customer_id)).await;
    assert_eq!(status, StatusCode::OK, "{moved}");

    // An older View, with only the flat list, comes back exactly as it was: no new key appears in it.
    let (status, old) = view_body(
        world,
        &project,
        "vs-old",
        json!({"name": "Old", "layout": "TABLE", "definition": {"filter": {"labelIds": [acme, north]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{old}");
    let filter = old["definition"]["filter"].as_object().unwrap();
    assert!(!filter.contains_key("labelSets"), "{old}");
    assert!(
        !old["definition"]
            .as_object()
            .unwrap()
            .contains_key("labelGroupId"),
        "{old}"
    );
    assert_eq!(
        old["definition"]["filter"]["labelIds"],
        json!([acme, north])
    );
    assert_eq!(old["definition"]["group"], "STATUS");

    // Sets are kept as chosen (a repeated id once), next to the flat list, with the "no value" group named.
    let (status, grouped) = view_body(
        world,
        &project,
        "vs-sets",
        json!({"name": "Grouped", "layout": "TABLE", "definition": {"filter": {
        "labelIds": [north],
        "labelSets": [
            {"labelIds": [acme, acme, beta], "includeNone": customer_id},
            {"labelIds": [north]}
        ]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{grouped}");
    assert_eq!(
        grouped["definition"]["filter"]["labelSets"],
        json!([{"labelIds": [acme, beta], "includeNone": customer_id}, {"labelIds": [north]}])
    );
    assert_eq!(grouped["definition"]["filter"]["labelIds"], json!([north]));

    // Moving a label to another group, or out of its group, changes nothing in what the View stored.
    let (status, back) = move_label(world, &acme, None).await;
    assert_eq!(status, StatusCode::OK, "{back}");
    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let stored = list
        .as_array()
        .unwrap()
        .iter()
        .find(|view| view["id"] == grouped["id"])
        .unwrap();
    assert_eq!(
        stored["definition"]["filter"]["labelSets"],
        grouped["definition"]["filter"]["labelSets"]
    );

    // A set may stand on the "no value" choice alone.
    let (status, none_only) = view_body(
        world,
        &project,
        "vs-none",
        json!({"name": "None only", "definition": {"filter": {"labelSets": [{"includeNone": customer_id}]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{none_only}");
    assert_eq!(
        none_only["definition"]["filter"]["labelSets"],
        json!([{"labelIds": [], "includeNone": customer_id}])
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_view_refuses_label_sets_that_are_empty_foreign_unknown_or_in_a_wider_scope(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "View refusals").await;
    let (other, _) = new_project(world, world.workspace_id, "Other project").await;
    let acme = make_label(world, &project, "Acme").await;
    let foreign = make_label(world, &other, "Foreign").await;
    let foreign_group = make_group(world, &other, "Elsewhere", "MULTIPLE").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let cases = [
        ("empty set", json!({"labelSets": [{}]})),
        (
            "empty set with an empty list",
            json!({"labelSets": [{"labelIds": []}]}),
        ),
        (
            "a label of another project",
            json!({"labelSets": [{"labelIds": [foreign]}]}),
        ),
        (
            "a group of another project",
            json!({"labelSets": [{"includeNone": foreign_group}]}),
        ),
        (
            "an unknown group",
            json!({"labelSets": [{"includeNone": Uuid::new_v4()}]}),
        ),
        (
            "an unknown field in a set",
            json!({"labelSets": [{"labelIds": [acme], "mode": "ALL"}]}),
        ),
        ("a bad id", json!({"labelSets": [{"labelIds": ["x"]}]})),
        (
            "too many sets",
            json!({"labelSets": (0..51).map(|_| json!({"labelIds": [acme]})).collect::<Vec<_>>()}),
        ),
    ];
    for (n, (name, filter)) in cases.into_iter().enumerate() {
        let (status, value) = view_body(
            world,
            &project,
            &format!("vr-{n}"),
            json!({"name": format!("Bad {n}"), "definition": {"filter": filter}}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {value}");
    }
    // Labels and groups belong to one Project: a Team or Workspace View cannot carry them.
    let wide = format!("/v1/workspaces/{}/views", world.workspace_id);
    let (status, value) = post_as(
        world,
        &world.owner_cookie,
        &wide,
        "vr-wide",
        json!({"targetKind": "WORKSPACE", "name": "Wide", "layout": "TABLE", "definition": {"group": "CATEGORY", "filter": {"labelSets": [{"labelIds": [acme]}]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_view_can_group_by_a_label_group_and_a_deleted_group_leaves_the_view_readable(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "View groups").await;
    let (other, _) = new_project(world, world.workspace_id, "Other groups").await;
    let single = make_group(world, &project, "Customer", "SINGLE").await;
    let multiple = make_group(world, &project, "Area", "MULTIPLE").await;
    let single_id = single["id"].as_str().unwrap().to_owned();
    let multiple_id = multiple["id"].as_str().unwrap().to_owned();
    let foreign = make_group(world, &other, "Elsewhere", "SINGLE").await["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // A Table groups by any label group; a Board only by one that takes a single label.
    for (key, group_id, layout, expected) in [
        ("vg-1", &single_id, "TABLE", StatusCode::CREATED),
        ("vg-2", &multiple_id, "TABLE", StatusCode::CREATED),
        ("vg-3", &single_id, "BOARD", StatusCode::CREATED),
        ("vg-4", &multiple_id, "BOARD", StatusCode::BAD_REQUEST),
        ("vg-5", &foreign, "TABLE", StatusCode::BAD_REQUEST),
    ] {
        let (status, value) = view_body(
            world,
            &project,
            key,
            json!({"name": key, "layout": layout, "definition": {"group": "LABEL_GROUP", "labelGroupId": group_id}}),
        )
        .await;
        assert_eq!(status, expected, "{key}: {value}");
        if expected == StatusCode::CREATED {
            assert_eq!(value["definition"]["group"], "LABEL_GROUP");
            assert_eq!(value["definition"]["labelGroupId"], json!(group_id));
        }
    }
    // The group and its id go together; the id means nothing for another grouping.
    for (key, definition) in [
        ("vg-6", json!({"group": "LABEL_GROUP"})),
        (
            "vg-7",
            json!({"group": "STATUS", "labelGroupId": single_id}),
        ),
    ] {
        let (status, value) = view_body(
            world,
            &project,
            key,
            json!({"name": key, "definition": definition}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{key}: {value}");
    }
    // Not in a Team or Workspace View, which has no labels.
    let (status, value) = post_as(
        world,
        &world.owner_cookie,
        &format!("/v1/workspaces/{}/views", world.workspace_id),
        "vg-wide",
        json!({"targetKind": "WORKSPACE", "name": "Wide", "layout": "TABLE", "definition": {"group": "LABEL_GROUP", "labelGroupId": single_id}}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");

    // Deleting the group does not edit the Views, but every client reads them the way the web app shows them:
    // the default grouping, and the group that is gone named next to the definition.
    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let view = list
        .as_array()
        .unwrap()
        .iter()
        .find(|view| view["name"] == "vg-1")
        .unwrap()
        .clone();
    assert!(view.get("missingLabelGroupId").is_none(), "{view}");
    let (status, gone) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{single_id}?expectedVersion=1"),
    )
    .await;
    assert!(status.is_success(), "{gone}");
    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let after = list
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == view["id"])
        .unwrap()
        .clone();
    assert_eq!(after["definition"]["group"], "STATUS", "{after}");
    assert!(after["definition"].get("labelGroupId").is_none(), "{after}");
    assert_eq!(after["missingLabelGroupId"], json!(single_id));
    // The Board View grouped by the same group falls back the same way.
    let board = list
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "vg-3")
        .unwrap();
    assert_eq!(board["definition"]["group"], "STATUS", "{board}");
    // A View of another group is read as it is.
    let kept = list
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "vg-2")
        .unwrap();
    assert_eq!(kept["definition"]["labelGroupId"], json!(multiple_id));
    assert!(kept.get("missingLabelGroupId").is_none(), "{kept}");

    // Sending the View back as it was read is accepted, so a client is never stuck with a View it cannot save.
    let (status, resent) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/views/{}", after["id"].as_str().unwrap()),
        "",
        json!({"expectedVersion": after["version"], "definition": after["definition"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resent}");
    assert_eq!(resent["definition"]["group"], "STATUS");
    assert!(resent.get("missingLabelGroupId").is_none(), "{resent}");
    // A definition that still names the deleted group, written by hand, is still refused.
    let (status, stale) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/views/{}", after["id"].as_str().unwrap()),
        "",
        json!({"expectedVersion": resent["version"], "definition": view["definition"]}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{stale}");
    // Renaming the Board View (no definition sent) writes it back in the form it is read in.
    let (status, renamed) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/views/{}", board["id"].as_str().unwrap()),
        "",
        json!({"expectedVersion": board["version"], "name": "Renamed"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{renamed}");
    assert_eq!(renamed["definition"]["group"], "STATUS");
    assert!(renamed.get("missingLabelGroupId").is_none(), "{renamed}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_no_value_choice_of_a_deleted_group_is_dropped_when_a_view_is_read(pool: PgPool) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "View no value").await;
    let acme = make_label(world, &project, "Acme").await;
    let north = make_label(world, &project, "North").await;
    let customer = make_group(world, &project, "Customer", "SINGLE").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let area = make_group(world, &project, "Area", "MULTIPLE").await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, created) = view_body(
        world,
        &project,
        "vn-1",
        json!({"name": "Sets", "layout": "TABLE", "definition": {"filter": {
        "labelIds": [north],
        "labelSets": [
            {"labelIds": [acme], "includeNone": customer},
            {"labelIds": [], "includeNone": customer},
            {"labelIds": [north], "includeNone": area}
        ]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let (status, gone) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{customer}?expectedVersion=1"),
    )
    .await;
    assert!(status.is_success(), "{gone}");

    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let read = list
        .as_array()
        .unwrap()
        .iter()
        .find(|view| view["id"] == created["id"])
        .unwrap()
        .clone();
    // The labels of the first set stay as a plain condition, the set that was only "no value" goes, the other group is untouched.
    assert_eq!(
        read["definition"]["filter"]["labelSets"],
        json!([{"labelIds": [acme]}, {"labelIds": [north], "includeNone": area}])
    );
    assert_eq!(read["definition"]["filter"]["labelIds"], json!([north]));
    assert!(
        read.get("missingLabelGroupId").is_none(),
        "only a grouping that fell back is named: {read}"
    );
    let (status, resent) = patch_as(
        world,
        &world.owner_cookie,
        &format!("/v1/views/{}", read["id"].as_str().unwrap()),
        "",
        json!({"expectedVersion": read["version"], "definition": read["definition"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resent}");
    assert_eq!(resent["definition"], read["definition"]);

    // When nothing is left of the sets, the field goes: such a View reads like one saved before sets existed.
    let (status, only) = view_body(
        world,
        &project,
        "vn-2",
        json!({"name": "Only none", "definition": {"filter": {"labelSets": [{"includeNone": area}]}}}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{only}");
    let (status, gone) = delete_as(
        world,
        &world.owner_cookie,
        &format!("/v1/label-groups/{area}?expectedVersion=1"),
    )
    .await;
    assert!(status.is_success(), "{gone}");
    let (status, list) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{project}/views"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let read = list
        .as_array()
        .unwrap()
        .iter()
        .find(|view| view["id"] == only["id"])
        .unwrap();
    assert!(
        read["definition"]["filter"].get("labelSets").is_none(),
        "{read}"
    );
}
