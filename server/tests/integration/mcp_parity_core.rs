//! Parity batch 5: where the tool and the web route differed in a rule or in what they said — an archived Team on
//! project creation, name limits counted in characters, the newest Sprints and the Tasks of a Sprint reachable,
//! and answers that say what happened.

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::Reply;
use crate::mcp_oauth::{Env, add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, set_policy, user_id};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    team:write plan:read plan:write admin:read";

fn route_code(reply: &Reply) -> String {
    assert!(!reply.status.is_success(), "{:?}", reply.body);
    match reply.body["code"].as_str().unwrap_or_default() {
        "validation" => "invalid_arguments".to_string(),
        other => other.to_string(),
    }
}

async fn new_project(env: &Env, name: &str) -> String {
    rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn team(env: &Env, name: &str, members: Value) -> String {
    let made = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/teams", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"name": name, "members": members})),
    )
    .await;
    assert!(made.status.is_success(), "{:?}", made.body);
    made.body["id"].as_str().unwrap().to_string()
}

fn count_of(rows: &Value, key: &str) -> usize {
    rows[key].as_array().map_or(0, Vec::len)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_is_not_created_with_an_archived_team_by_route_or_tool(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let me = json!([{"userId": env.owner_id, "role": "MANAGER"}]);
    let (live, old) = (
        team(&env, "Live", me.clone()).await,
        team(&env, "Old", me).await,
    );
    let archived = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams/{old}/archive"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(archived.status.is_success(), "{:?}", archived.body);
    let projects = |name: &'static str| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.projects WHERE name = $1")
                .bind(name)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    // An archived Team is refused as the Team link refuses it; nothing is created.
    let route = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "With old team route", "teamIds": [old]})),
    )
    .await;
    assert_eq!(route.status.as_u16(), 404, "{:?}", route.body);
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "project_create",
            json!({"workspaceId": ws, "name": "With old team tool", "teamIds": [old]})
        )
        .await,
        route_code(&route)
    );
    assert_eq!(
        (
            projects("With old team route").await,
            projects("With old team tool").await
        ),
        (0, 0)
    );
    let existing = new_project(&env, "Existing").await;
    let link = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{existing}/teams/{old}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "project_create",
            json!({"workspaceId": ws, "name": "Again", "teamIds": [live, old]})
        )
        .await,
        route_code(&link),
        "a live Team beside it does not help"
    );
    assert_eq!(projects("Again").await, 0);
    // A live Team still links, by both; a restored Team too.
    let made = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "With live team route", "teamIds": [live]})),
    )
    .await;
    assert_eq!(made.status.as_u16(), 201, "{:?}", made.body);
    let made = mcp_ok(
        &env,
        &owner,
        "project_create",
        json!({"workspaceId": ws, "name": "With live team tool", "teamIds": [live]}),
    )
    .await;
    let linked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.project_teams WHERE project_id = $1 AND team_id = $2",
    )
    .bind(made["id"].as_str().unwrap().parse::<uuid::Uuid>().unwrap())
    .bind(live.parse::<uuid::Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(linked, 1);
    rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams/{old}/restore"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    mcp_ok(
        &env,
        &owner,
        "project_create",
        json!({"workspaceId": ws, "name": "With restored team", "teamIds": [old]}),
    )
    .await;
}

/// `n` characters that are three bytes each, so a count in bytes would refuse far earlier.
fn korean(n: usize) -> String {
    "가".repeat(n)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn label_and_state_names_are_counted_in_characters_by_route_and_tool(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Names").await;
    // Labels: 50 characters (150 bytes) are fine, 51 are not, as the schema says; an ASCII name of 50 is fine too.
    for (index, (name, fine)) in [
        (korean(50), true),
        (korean(51), false),
        ("b".repeat(50), true),
        ("b".repeat(51), false),
    ]
    .into_iter()
    .enumerate()
    {
        // The same name on both sides would collide as a duplicate; tell them apart by the last character instead.
        let by_route = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project}/labels"),
            &env.owner_cookie,
            None,
            Some(json!({"name": name})),
        )
        .await;
        let other = name
            .chars()
            .take(name.chars().count() - 1)
            .collect::<String>()
            + if index % 2 == 0 { "나" } else { "c" };
        let by_tool = mcp_err_or_ok(
            &env,
            &owner,
            "label_create",
            json!({"projectId": project, "name": other}),
        )
        .await;
        assert_eq!(
            by_route.status.is_success(),
            fine,
            "label of {} characters by route",
            name.chars().count()
        );
        assert_eq!(
            by_tool.is_ok(),
            fine,
            "label of {} characters by tool: {:?}",
            other.chars().count(),
            by_tool
        );
        if !fine {
            assert_eq!(by_tool.unwrap_err(), route_code(&by_route));
        }
    }
    // Workflow states: 80 characters are fine and 81 are not, whatever their bytes (Hangul 3, an emoji 4) and with
    // spaces or a line break around them (trimmed first, and stored trimmed); the same for a rename.
    async fn workflow(env: &Env, token: &str, project: &str) -> Value {
        mcp_ok(
            env,
            token,
            "project_workflow",
            json!({"projectId": project}),
        )
        .await
    }
    let kinds = [
        ("Hangul", "가", ""),
        ("emoji", "👍", ""),
        ("spaced Hangul", "다", " \n"),
    ];
    for (k, (kind, unit, pad)) in kinds.into_iter().enumerate() {
        for (index, (chars, fine)) in [(80usize, true), (81, false)].into_iter().enumerate() {
            let position = 10 + 10 * k + index;
            let version = workflow(&env, &owner, &project).await["version"].clone();
            let by_route = rest(&env, "POST", &format!("/v1/projects/{project}/workflow/states"), &env.owner_cookie, None,
                Some(json!({"expectedWorkflowVersion": version, "name": format!("{pad}{}{pad}", unit.repeat(chars)), "category": "IN_PROGRESS", "position": position}))).await;
            let version = workflow(&env, &owner, &project).await["version"].clone();
            let by_tool = mcp_err_or_ok(&env, &owner, "workflow_state_create",
                json!({"projectId": project, "expectedWorkflowVersion": version, "name": format!("{pad}{}나{pad}", unit.repeat(chars - 1)), "category": "IN_PROGRESS", "position": position + 5})).await;
            assert_eq!(
                by_route.status.is_success(),
                fine,
                "{kind} state of {chars} characters by route: {:?}",
                by_route.body
            );
            assert_eq!(
                by_tool.is_ok(),
                fine,
                "{kind} state of {chars} characters by tool: {by_tool:?}"
            );
            if fine {
                assert_eq!(
                    by_route.body["state"]["name"],
                    json!(unit.repeat(chars)),
                    "{kind}: stored trimmed by route"
                );
                assert_eq!(
                    by_tool.unwrap()["state"]["name"],
                    json!(format!("{}나", unit.repeat(chars - 1))),
                    "{kind}: stored trimmed by tool"
                );
            } else {
                assert_eq!(by_tool.unwrap_err(), route_code(&by_route));
            }
        }
    }
    let states = workflow(&env, &owner, &project).await;
    let state_id = states["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "In Progress")
        .unwrap()["id"]
        .clone();
    // Other characters than above: a state cannot take the name of another.
    for (kind, unit, pad) in [
        ("Hangul", "라", ""),
        ("emoji", "🎉", ""),
        ("spaced Hangul", "마", " \n"),
    ] {
        for (chars, fine) in [(80usize, true), (81, false)] {
            let name = format!("{pad}{}{pad}", unit.repeat(chars));
            let version = workflow(&env, &owner, &project).await["version"].clone();
            let by_route = rest(
                &env,
                "PATCH",
                &format!(
                    "/v1/projects/{project}/workflow/states/{}",
                    state_id.as_str().unwrap()
                ),
                &env.owner_cookie,
                None,
                Some(json!({"expectedWorkflowVersion": version, "name": name})),
            )
            .await;
            let version = workflow(&env, &owner, &project).await["version"].clone();
            let by_tool = mcp_err_or_ok(&env, &owner, "workflow_state_update",
                json!({"projectId": project, "stateId": state_id, "expectedWorkflowVersion": version, "name": name})).await;
            assert_eq!(
                by_route.status.is_success(),
                fine,
                "{kind} rename to {chars} characters by route: {:?}",
                by_route.body
            );
            assert_eq!(
                by_tool.is_ok(),
                fine,
                "{kind} rename to {chars} characters by tool: {by_tool:?}"
            );
            if fine {
                assert_eq!(
                    by_route.body["state"]["name"],
                    json!(unit.repeat(chars)),
                    "{kind}: renamed trimmed by route"
                );
            } else {
                assert_eq!(by_tool.unwrap_err(), route_code(&by_route));
            }
        }
    }
}

/// The tool's answer, or its error code.
async fn mcp_err_or_ok(env: &Env, token: &str, tool: &str, args: Value) -> Result<Value, String> {
    let reply = crate::mcp_oauth::modern_call(&env.app, token, tool, args).await;
    if reply.status.is_success() && reply.body["result"]["isError"] != json!(true) {
        Ok(crate::mcp_oauth::structured(&reply).clone())
    } else {
        Err(crate::mcp_oauth::error_code(&reply).to_string())
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn plan_get_leaves_out_the_oldest_sprints_never_the_newest(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Many sprints").await;
    let start = chrono::NaiveDate::from_ymd_opt(2024, 1, 1).unwrap();
    for n in 0..105 {
        let day = start + chrono::Duration::days(n);
        let made = rest(&env, "POST", &format!("/v1/projects/{project}/sprints"), &env.owner_cookie, Some(&format!("many-{n}")),
            Some(json!({"name": format!("S{n:03}"), "startsOn": day.to_string(), "endsOn": day.to_string()}))).await;
        assert_eq!(made.status.as_u16(), 201, "{n}: {:?}", made.body);
    }
    let web = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project}/planning"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let web_names: Vec<&str> = web.body["sprints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    assert_eq!(web_names.len(), 105);
    assert_eq!(
        web_names[0], "S000",
        "the route lists oldest first and is unchanged"
    );
    let via = mcp_ok(&env, &owner, "plan_get", json!({"projectId": project})).await;
    let names: Vec<&str> = via["sprints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    assert_eq!(names.len(), 100);
    assert_eq!(names[0], "S104", "newest first");
    assert_eq!(names[99], "S005");
    assert_eq!(via["totals"]["sprints"], 105);
    assert_eq!(
        via["nextCursor"], "100",
        "the oldest five are one page away, not cut"
    );
    assert!(via.get("truncated").is_none());
    let rest_page = mcp_ok(
        &env,
        &owner,
        "plan_get",
        json!({"projectId": project, "cursor": "100"}),
    )
    .await;
    let tail: Vec<&str> = rest_page["sprints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    assert_eq!(tail, ["S004", "S003", "S002", "S001", "S000"]);
    assert_eq!(rest_page["nextCursor"], Value::Null);
    // Few Sprints: the same set as the route, newest first.
    let small = new_project(&env, "Few sprints").await;
    for n in 0..3 {
        let day = start + chrono::Duration::days(n);
        rest(&env, "POST", &format!("/v1/projects/{small}/sprints"), &env.owner_cookie, Some(&format!("few-{n}")), Some(json!({"name": format!("F{n}"), "startsOn": day.to_string(), "endsOn": day.to_string()}))).await;
    }
    let web = rest(
        &env,
        "GET",
        &format!("/v1/projects/{small}/planning"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let via = mcp_ok(&env, &owner, "plan_get", json!({"projectId": small})).await;
    let mut forward: Vec<Value> = via["sprints"].as_array().unwrap().clone();
    forward.reverse();
    assert_eq!(Value::Array(forward), web.body["sprints"]);
    assert!(via.get("truncated").is_none());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn sprint_results_are_paged_so_that_every_task_can_be_reached(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Results").await;
    let sprint = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/sprints"),
        &env.owner_cookie,
        Some("results-sprint"),
        Some(json!({"name": "R1", "startsOn": "2026-11-23", "endsOn": "2026-12-04"})),
    )
    .await;
    let sprint_id = sprint.body["id"].as_str().unwrap().to_string();
    for n in 0..5 {
        let ticket = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            &env.owner_cookie,
            Some(&format!("results-task-{n}")),
            Some(json!({"title": format!("task {n}"), "hierarchyKind": "TASK", "fileIds": []})),
        )
        .await;
        assert_eq!(ticket.status.as_u16(), 201, "{:?}", ticket.body);
        let assigned = mcp_ok(
            &env,
            &owner,
            "ticket_assign_sprint",
            json!({"ticketId": ticket.body["id"], "sprintId": sprint_id}),
        )
        .await;
        let _ = assigned;
    }
    let web = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{sprint_id}/results"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(count_of(&web.body, "results"), 5);
    let whole = mcp_ok(
        &env,
        &owner,
        "sprint_results",
        json!({"sprintId": sprint_id}),
    )
    .await;
    assert_eq!(whole["results"], web.body["results"]);
    assert_eq!(
        (whole["total"].as_u64(), whole["nextCursor"].clone()),
        (Some(5), Value::Null)
    );
    let mut seen: Vec<Value> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let mut args = json!({"sprintId": sprint_id, "limit": 2});
        if let Some(c) = &cursor {
            args["cursor"] = json!(c);
        }
        let page = mcp_ok(&env, &owner, "sprint_results", args).await;
        assert_eq!(page["total"], 5);
        assert!(page["results"].as_array().unwrap().len() <= 2);
        assert_eq!(page["sprint"], web.body["sprint"]);
        seen.extend(page["results"].as_array().unwrap().iter().cloned());
        pages += 1;
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_string()),
            None => break,
        }
    }
    assert_eq!(pages, 3);
    assert_eq!(
        Value::Array(seen),
        web.body["results"],
        "the pages are the route's rows in the route's order"
    );
    for bad in [
        json!({"sprintId": sprint_id, "limit": 0}),
        json!({"sprintId": sprint_id, "limit": 101}),
        json!({"sprintId": sprint_id, "cursor": "x"}),
    ] {
        assert_eq!(
            mcp_err(&env, &owner, "sprint_results", bad).await,
            "invalid_arguments"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn removing_someone_who_is_not_in_the_team_says_so(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let _ = add_member(&env, "tm@penfii.test", "MEMBER").await;
    let _ = add_member(&env, "outside@penfii.test", "MEMBER").await;
    let (member, outside) = (
        user_id(&env, "tm@penfii.test").await,
        user_id(&env, "outside@penfii.test").await,
    );
    let team = team(
        &env,
        "Seats",
        json!([{"userId": env.owner_id, "role": "MANAGER"}, {"userId": member, "role": "MEMBER"}]),
    )
    .await;
    let seats = || {
        let pool = env.pool.clone();
        let team = team.parse::<uuid::Uuid>().unwrap();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.team_members WHERE team_id = $1",
            )
            .bind(team)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(seats().await, 2);
    let none = mcp_ok(
        &env,
        &owner,
        "team_member_remove",
        json!({"workspaceId": ws, "teamId": team, "userId": outside}),
    )
    .await;
    assert_eq!(none["removed"], false, "nobody was removed");
    assert_eq!(seats().await, 2);
    let route = rest(
        &env,
        "DELETE",
        &format!("/v1/workspaces/{ws}/teams/{team}/members/{outside}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(
        route.status.is_success(),
        "the route has no complaint either: {:?}",
        route.body
    );
    let done = mcp_ok(
        &env,
        &owner,
        "team_member_remove",
        json!({"workspaceId": ws, "teamId": team, "userId": member}),
    )
    .await;
    assert_eq!(done["removed"], true);
    assert_eq!(seats().await, 1);
    let again = mcp_ok(
        &env,
        &owner,
        "team_member_remove",
        json!({"workspaceId": ws, "teamId": team, "userId": member}),
    )
    .await;
    assert_eq!(again["removed"], false);
    // The last manager still cannot be removed.
    let last = rest(
        &env,
        "DELETE",
        &format!("/v1/workspaces/{ws}/teams/{team}/members/{}", env.owner_id),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        mcp_err(
            &env,
            &owner,
            "team_member_remove",
            json!({"workspaceId": ws, "teamId": team, "userId": env.owner_id})
        )
        .await,
        route_code(&last)
    );
    assert_eq!(seats().await, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_member_directory_says_who_is_inactive(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let _ = add_member(&env, "gone@penfii.test", "MEMBER").await;
    let gone = user_id(&env, "gone@penfii.test").await;
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE user_id = $1")
        .bind(gone)
        .execute(&env.pool)
        .await
        .unwrap();
    let directory = mcp_ok(
        &env,
        &owner,
        "member_directory",
        json!({"workspaceId": env.workspace_id}),
    )
    .await;
    let people = directory["items"].as_array().unwrap();
    let row = people
        .iter()
        .find(|p| p["email"] == "gone@penfii.test")
        .expect("an inactive person is listed, as in the web app");
    assert_eq!(row["state"], "INACTIVE");
    assert_eq!(people[0]["state"], "ACTIVE", "active people first");
    let web = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{}/people", env.workspace_id),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    if web.status.is_success() {
        assert_eq!(
            web.body
                .as_array()
                .map(Vec::len)
                .unwrap_or_else(|| count_of(&web.body, "items")),
            people.len()
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn manual_rules_of_a_hidden_project_are_as_missing_as_an_unknown_one(pool: PgPool) {
    let env = setup(pool).await;
    let hidden = new_project(&env, "Hidden").await;
    let member_cookie = add_member(&env, "nobody@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let unknown = uuid::Uuid::new_v4();
    // Both interfaces: the Project the person cannot see answers like an id that does not exist.
    for project in [hidden.clone(), unknown.to_string()] {
        let route = rest(
            &env,
            "GET",
            &format!("/v1/projects/{project}/automation/manual-rules"),
            &member_cookie,
            None,
            None,
        )
        .await;
        assert_eq!(route.status.as_u16(), 404, "{project}: {:?}", route.body);
        assert_eq!(
            mcp_err(
                &env,
                &member,
                "automation_manual_rules",
                json!({"projectId": project})
            )
            .await,
            "not_found"
        );
    }
    // Someone who can read it sees the (empty) list, as before.
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let route = rest(
        &env,
        "GET",
        &format!("/v1/projects/{hidden}/automation/manual-rules"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(route.status.as_u16(), 200);
    assert_eq!(
        mcp_ok(
            &env,
            &owner,
            "automation_manual_rules",
            json!({"projectId": hidden})
        )
        .await,
        route.body
    );
    let viewer_id = user_id(&env, "nobody@penfii.test").await;
    let put = rest(
        &env,
        "PUT",
        &format!("/v1/projects/{hidden}/grants/{viewer_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"role": "VIEWER"})),
    )
    .await;
    assert!(put.status.is_success(), "{:?}", put.body);
    assert_eq!(
        mcp_ok(
            &env,
            &member,
            "automation_manual_rules",
            json!({"projectId": hidden})
        )
        .await["rules"],
        json!([])
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn owner_candidates_name_people_so_they_need_the_member_scope(pool: PgPool) {
    let env = setup(pool).await;
    let project = new_project(&env, "Owners").await;
    let without = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read project:read project:manage",
    )
    .await;
    let denied = crate::mcp_oauth::modern_call(
        &env.app,
        &without,
        "automation_owner_candidates",
        json!({"workspaceId": env.workspace_id, "projectId": project}),
    )
    .await;
    assert_eq!(crate::mcp_oauth::error_code(&denied), "insufficient_scope");
    let with = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read project:read member:read project:manage",
    )
    .await;
    let people = mcp_ok(
        &env,
        &with,
        "automation_owner_candidates",
        json!({"workspaceId": env.workspace_id, "projectId": project}),
    )
    .await;
    assert!(!people["people"].as_array().unwrap().is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn team_projects_private_channels_and_the_policy_read_as_the_routes_do(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let me = json!([{"userId": env.owner_id, "role": "MANAGER"}]);
    let team = team(&env, "Linked", me).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Linked project", "teamIds": [team]})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let plain_cookie = add_member(&env, "reads-plain@penfii.test", "MEMBER").await;
    let plain = token_for(&env, &plain_cookie, SCOPES).await;
    let compare = |route: &Reply, tool: Result<Value, String>| {
        if route.status.is_success() {
            assert_eq!(tool.expect("the tool answers like the route"), route.body);
        } else {
            assert_eq!(tool.unwrap_err(), route_code(route));
        }
    };
    let mut cases: Vec<(String, &str, Value)> = vec![
        (
            format!("/v1/workspaces/{ws}/teams/{team}/projects"),
            "team_projects",
            json!({"workspaceId": ws, "teamId": team}),
        ),
        (
            format!("/v1/projects/{project}/private-channels"),
            "project_private_channels_list",
            json!({"projectId": project}),
        ),
        (
            format!("/v1/workspaces/{ws}/mcp-policy"),
            "workspace_mcp_policy",
            json!({"workspaceId": ws}),
        ),
    ];
    for (path, tool, args) in cases.drain(..) {
        for (cookie, token) in [(&env.owner_cookie, &owner), (&plain_cookie, &plain)] {
            let route = rest(&env, "GET", &path, cookie, None, None).await;
            compare(&route, mcp_err_or_ok(&env, token, tool, args.clone()).await);
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sprint_archive_schedule_is_read_set_and_cancelled_like_the_routes(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Archive schedule").await;
    async fn make(env: &Env, project: &str, name: &str, key: &str) -> Value {
        rest(
            env,
            "POST",
            &format!("/v1/projects/{project}/sprints"),
            &env.owner_cookie,
            Some(key),
            Some(json!({"name": name, "startsOn": "2026-11-23", "endsOn": "2026-12-04"})),
        )
        .await
        .body
    }
    async fn read(env: &Env, token: &str, id: Value) -> Result<Value, String> {
        mcp_err_or_ok(
            env,
            token,
            "sprint_archive_schedule",
            json!({"sprintId": id}),
        )
        .await
    }
    let (a, b) = (
        make(&env, &project, "Sched route", "sched-a").await,
        make(&env, &project, "Sched tool", "sched-b").await,
    );
    let route = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{}/archive-schedule", a["id"].as_str().unwrap()),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    match (
        route.status.is_success(),
        read(&env, &owner, b["id"].clone()).await,
    ) {
        (true, Ok(tool)) => assert_eq!(tool, route.body),
        (false, Err(code)) => assert_eq!(code, route_code(&route)),
        (_, other) => panic!(
            "the route and the tool differ: {:?} / {other:?}",
            route.body
        ),
    }
    // Setting a time and cancelling it again: the same refusal or the same answer on twin Sprints.
    let at = (chrono::Utc::now() + chrono::Duration::days(3)).to_rfc3339();
    let route = rest(
        &env,
        "PUT",
        &format!("/v1/sprints/{}/archive-schedule", a["id"].as_str().unwrap()),
        &env.owner_cookie,
        None,
        Some(json!({"expectedVersion": a["version"], "archiveAt": at})),
    )
    .await;
    let tool = mcp_err_or_ok(
        &env,
        &owner,
        "sprint_archive_reschedule",
        json!({"sprintId": b["id"], "expectedVersion": b["version"], "archiveAt": at}),
    )
    .await;
    compare_outcome(&route, &tool);
    let route = rest(
        &env,
        "DELETE",
        &format!("/v1/sprints/{}/archive-schedule", a["id"].as_str().unwrap()),
        &env.owner_cookie,
        Some("cancel-a"),
        Some(json!({"expectedVersion": a["version"]})),
    )
    .await;
    let tool = mcp_err_or_ok(
        &env,
        &owner,
        "sprint_archive_cancel",
        json!({"sprintId": b["id"], "expectedVersion": b["version"]}),
    )
    .await;
    compare_outcome(&route, &tool);
}

/// Equal outcome: both succeed, or both refuse with the same code.
fn compare_outcome(route: &Reply, tool: &Result<Value, String>) {
    assert_eq!(
        route.status.is_success(),
        tool.is_ok(),
        "route {:?} / tool {tool:?}",
        route.body
    );
    if let Err(code) = tool {
        assert_eq!(code, &route_code(route));
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let projects = |name: &'static str| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM penfii.projects WHERE name = $1")
                .bind(name)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let events = |id: &Value| {
        let (pool, id) = (
            env.pool.clone(),
            id.as_str().unwrap().parse::<uuid::Uuid>().unwrap(),
        );
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM penfii.channels WHERE project_id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let args = json!({"workspaceId": ws, "name": "Keyed project", "ticketPrefix": "KEY", "idempotencyKey": "project-key-1"});
    let first = mcp_ok(&env, &owner, "project_create", args.clone()).await;
    let again = mcp_ok(&env, &owner, "project_create", args.clone()).await;
    assert_eq!(first, again, "the same answer");
    assert_eq!(projects("Keyed project").await, 1, "one Project");
    assert_eq!(
        events(&first["id"]).await,
        1,
        "and one Project channel, not two"
    );
    // The same key with another request is refused and makes nothing; the order of teamIds does not matter.
    let mut other = args.clone();
    other["name"] = json!("Another name");
    assert_eq!(
        mcp_err(&env, &owner, "project_create", other).await,
        "idempotency_conflict"
    );
    assert_eq!(projects("Another name").await, 0);
    // A new key makes another Project (its prefix must differ); no key twice: the second is refused on the prefix.
    let mut fresh = args.clone();
    fresh["idempotencyKey"] = json!("project-key-2");
    assert_eq!(
        mcp_err(&env, &owner, "project_create", fresh.clone()).await,
        "ticket_prefix_taken"
    );
    fresh["ticketPrefix"] = json!("KEYB");
    let second = mcp_ok(&env, &owner, "project_create", fresh).await;
    assert_ne!(second["id"], first["id"]);
    assert_eq!(projects("Keyed project").await, 2);
    // Without a key the route's behavior is unchanged: the same prefix twice is refused.
    let plain = json!({"workspaceId": ws, "name": "Plain", "ticketPrefix": "PLN"});
    mcp_ok(&env, &owner, "project_create", plain.clone()).await;
    assert_eq!(
        mcp_err(&env, &owner, "project_create", plain).await,
        "ticket_prefix_taken"
    );
    let route = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        None,
        Some(json!({"name": "Plain", "ticketPrefix": "PLN", "teamIds": []})),
    )
    .await;
    assert_eq!(route.status.as_u16(), 409);
    // Someone who may not create Projects is refused with a key as without one, and leaves no receipt.
    let member_cookie = add_member(&env, "creator@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let route = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &member_cookie,
        None,
        Some(json!({"name": "Not allowed", "teamIds": []})),
    )
    .await;
    assert!(!route.status.is_success());
    let refused = json!({"workspaceId": ws, "name": "Not allowed", "idempotencyKey": "member-key"});
    assert_eq!(
        mcp_err(&env, &member, "project_create", refused).await,
        route_code(&route)
    );
    assert_eq!(projects("Not allowed").await, 0);
}

async fn page_through(
    env: &Env,
    token: &str,
    tool: &str,
    base: Value,
    keys: &[&str],
) -> (Vec<Vec<Value>>, usize) {
    let mut lists: Vec<Vec<Value>> = keys.iter().map(|_| Vec::new()).collect();
    let (mut cursor, mut pages) = (None::<String>, 0);
    loop {
        let mut args = base.clone();
        args["limit"] = json!(2);
        if let Some(c) = &cursor {
            args["cursor"] = json!(c);
        }
        let page = mcp_ok(env, token, tool, args).await;
        for (index, key) in keys.iter().enumerate() {
            assert!(page[*key].as_array().unwrap().len() <= 2, "{tool} {key}");
            lists[index].extend(page[*key].as_array().unwrap().iter().cloned());
        }
        pages += 1;
        assert!(pages < 20, "the cursor never ends");
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_string()),
            None => return (lists, pages),
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn milestones_the_report_and_the_close_preview_are_paged_so_nothing_is_cut(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = new_project(&env, "Paged lists").await;
    for n in 0..5 {
        let made = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project}/milestones"),
            &env.owner_cookie,
            Some(&format!("ms-{n}")),
            Some(json!({"name": format!("M{n}"), "targetOn": format!("2027-01-{:02}", n + 1)})),
        )
        .await;
        assert_eq!(made.status.as_u16(), 201, "{:?}", made.body);
    }
    // plan_get: the milestones in the route's order, in pages.
    let web = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project}/planning"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let (lists, pages) = page_through(
        &env,
        &owner,
        "plan_get",
        json!({"projectId": project}),
        &["milestones"],
    )
    .await;
    assert_eq!(pages, 3);
    assert_eq!(Value::Array(lists[0].clone()), web.body["milestones"]);

    // A started Sprint with five Tasks: the report and the close preview.
    let sprint = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project}/sprints"),
        &env.owner_cookie,
        Some("paged-sprint"),
        Some(json!({"name": "P1", "startsOn": "2026-11-23", "endsOn": "2026-12-04"})),
    )
    .await;
    let sprint_id = sprint.body["id"].as_str().unwrap().to_string();
    let started = mcp_ok(
        &env,
        &owner,
        "sprint_start",
        json!({"sprintId": sprint_id, "expectedVersion": sprint.body["version"]}),
    )
    .await;
    assert_eq!(started["state"], "ACTIVE");
    for n in 0..5 {
        let ticket = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            &env.owner_cookie,
            Some(&format!("paged-task-{n}")),
            Some(json!({"title": format!("task {n}"), "hierarchyKind": "TASK", "fileIds": []})),
        )
        .await;
        mcp_ok(
            &env,
            &owner,
            "ticket_assign_sprint",
            json!({"ticketId": ticket.body["id"], "sprintId": sprint_id}),
        )
        .await;
    }
    let web = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{sprint_id}/report"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(web.status.is_success(), "{:?}", web.body);
    let (lists, _) = page_through(
        &env,
        &owner,
        "sprint_report",
        json!({"sprintId": sprint_id}),
        &["burndown", "changes", "tickets"],
    )
    .await;
    let route_list = |key: &str| web.body[key].as_array().unwrap().clone();
    let newest_first = |mut list: Vec<Value>| {
        list.reverse();
        list
    };
    // The last burndown point of an ACTIVE Sprint is "as of now" (its time moves between two calls); the rest is fixed.
    let theirs = newest_first(route_list("burndown"));
    assert_eq!(lists[0].len(), theirs.len(), "every burndown point once");
    assert_eq!(lists[0][1..], theirs[1..], "burndown comes newest first");
    assert_eq!(lists[0][0]["remaining"], theirs[0]["remaining"]);
    assert_eq!(
        lists[1],
        newest_first(route_list("changes")),
        "changes come newest first, every change once"
    );
    assert_eq!(
        lists[2],
        route_list("tickets"),
        "tickets in the route's order"
    );
    assert!(
        route_list("changes").len() >= 5,
        "the five Tasks were added after the start: {:?}",
        web.body["changes"]
    );
    let first = mcp_ok(
        &env,
        &owner,
        "sprint_report",
        json!({"sprintId": sprint_id, "limit": 2}),
    )
    .await;
    assert_eq!(first["totals"]["changes"], route_list("changes").len());
    assert_eq!(
        first["changes"][0],
        route_list("changes").last().cloned().unwrap(),
        "the newest change is on the first page"
    );
    // The figures that are not lists are the route's.
    for key in [
        "sprint",
        "completed",
        "remaining",
        "startPlan",
        "provisional",
    ] {
        if key != "provisional" {
            assert_eq!(first[key], web.body[key], "{key}");
        }
    }

    let preview = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{sprint_id}/close-preview"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(preview.status.is_success(), "{:?}", preview.body);
    let (lists, pages) = page_through(
        &env,
        &owner,
        "sprint_close_preview",
        json!({"sprintId": sprint_id}),
        &["done", "canceled", "unfinished", "targets"],
    )
    .await;
    assert_eq!(
        Value::Array(lists[2].clone()),
        preview.body["unfinished"],
        "every unfinished Task, in the route's order"
    );
    assert_eq!(preview.body["unfinished"].as_array().unwrap().len(), 5);
    assert!(pages >= 3);
    for (index, key) in ["done", "canceled", "unfinished", "targets"]
        .iter()
        .enumerate()
    {
        assert_eq!(
            Value::Array(lists[index].clone()),
            preview.body[*key],
            "{key}"
        );
    }
    for bad in [
        json!({"sprintId": sprint_id, "limit": 0}),
        json!({"sprintId": sprint_id, "limit": 101}),
        json!({"sprintId": sprint_id, "cursor": "x"}),
    ] {
        assert_eq!(
            mcp_err(&env, &owner, "sprint_close_preview", bad.clone()).await,
            "invalid_arguments"
        );
        assert_eq!(
            mcp_err(&env, &owner, "sprint_report", bad).await,
            "invalid_arguments"
        );
    }
}

const KEY_SCOPES: &str = "workspace:read member:read ticket:read project:read project:write team:write doc:read doc:write";

async fn rows(env: &Env, sql: &str, bind: &str) -> i64 {
    sqlx::query_scalar::<_, i64>(sql)
        .bind(bind)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_team_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, KEY_SCOPES).await;
    let members = json!([{"userId": env.owner_id, "role": "MANAGER"}]);
    let args = json!({"workspaceId": env.workspace_id, "name": "Keyed team", "members": members, "idempotencyKey": "team-key-1"});
    let first = mcp_ok(&env, &owner, "team_create", args.clone()).await;
    assert_eq!(
        first,
        mcp_ok(&env, &owner, "team_create", args.clone()).await
    );
    let count = "SELECT count(*) FROM penfii.teams WHERE name = $1";
    assert_eq!(rows(&env, count, "Keyed team").await, 1);
    assert_eq!(
        rows(&env, "SELECT count(*) FROM penfii.team_members tm JOIN penfii.teams t ON t.id = tm.team_id WHERE t.name = $1", "Keyed team").await,
        1
    );
    let mut other = args.clone();
    other["name"] = json!("Other team");
    assert_eq!(
        mcp_err(&env, &owner, "team_create", other).await,
        "idempotency_conflict"
    );
    assert_eq!(rows(&env, count, "Other team").await, 0);
    // Without a key the route's behavior is unchanged: a second Team of the same name is made or refused as before.
    let plain = json!({"workspaceId": env.workspace_id, "name": "Plain team", "members": members});
    mcp_ok(&env, &owner, "team_create", plain).await;
    assert_eq!(rows(&env, count, "Plain team").await, 1);
    // A person who may not create Teams is refused with a key as without, and leaves no receipt.
    let cookie = add_member(&env, "keyed-member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &cookie, KEY_SCOPES).await;
    let mut denied = args.clone();
    denied["idempotencyKey"] = json!("team-key-2");
    denied["name"] = json!("Denied team");
    let code = mcp_err(&env, &member, "team_create", denied).await;
    assert_eq!(code, "forbidden");
    assert_eq!(rows(&env, count, "Denied team").await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_department_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, KEY_SCOPES).await;
    let args = json!({"workspaceId": env.workspace_id, "name": "Keyed dept", "idempotencyKey": "dept-key-1"});
    let first = mcp_ok(&env, &owner, "department_create", args.clone()).await;
    assert_eq!(
        first,
        mcp_ok(&env, &owner, "department_create", args.clone()).await
    );
    let count = "SELECT count(*) FROM penfii.departments WHERE name = $1";
    assert_eq!(rows(&env, count, "Keyed dept").await, 1);
    assert_eq!(
        rows(&env, "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'department.created' AND target_id = $1::uuid", first["id"].as_str().unwrap()).await,
        1,
        "one audit row, not two"
    );
    let mut other = args.clone();
    other["parentId"] = first["id"].clone();
    assert_eq!(
        mcp_err(&env, &owner, "department_create", other).await,
        "idempotency_conflict"
    );
    assert_eq!(rows(&env, count, "Keyed dept").await, 1);
    // A new key makes another department; no key keeps working.
    let mut fresh = args.clone();
    fresh["idempotencyKey"] = json!("dept-key-2");
    let second = mcp_ok(&env, &owner, "department_create", fresh).await;
    assert_ne!(second["id"], first["id"]);
    assert_eq!(rows(&env, count, "Keyed dept").await, 2);
    mcp_ok(
        &env,
        &owner,
        "department_create",
        json!({"workspaceId": env.workspace_id, "name": "Plain dept"}),
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_label_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, KEY_SCOPES).await;
    let project = new_project(&env, "Label project").await;
    let args = json!({"projectId": project, "name": "keyed-label", "color": "#3366ff", "idempotencyKey": "label-key-1"});
    let first = mcp_ok(&env, &owner, "label_create", args.clone()).await;
    // With the key the repeat is the first answer.
    assert_eq!(
        first,
        mcp_ok(&env, &owner, "label_create", args.clone()).await
    );
    let count = "SELECT count(*) FROM penfii.labels WHERE name = $1";
    assert_eq!(rows(&env, count, "keyed-label").await, 1);
    let mut other = args.clone();
    other["color"] = json!("#000000");
    assert_eq!(
        mcp_err(&env, &owner, "label_create", other).await,
        "idempotency_conflict"
    );
    let mut plain = args.clone();
    plain.as_object_mut().unwrap().remove("idempotencyKey");
    // Without a key a repeat makes a second label of the same name: that is what the key prevents.
    mcp_ok(&env, &owner, "label_create", plain).await;
    assert_eq!(rows(&env, count, "keyed-label").await, 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_state_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, KEY_SCOPES).await;
    let project = new_project(&env, "State project").await;
    let flow = mcp_ok(
        &env,
        &owner,
        "project_workflow",
        json!({"projectId": project}),
    )
    .await;
    let version = flow["version"].as_i64().unwrap();
    let args = json!({"projectId": project, "expectedWorkflowVersion": version, "name": "Keyed state",
                      "category": "IN_PROGRESS", "position": 50, "idempotencyKey": "state-key-1"});
    let first = mcp_ok(&env, &owner, "workflow_state_create", args.clone()).await;
    // The workflow moved on (this call made version + 1); the retry still gets the first answer, and makes nothing.
    assert_eq!(first["version"].as_i64().unwrap(), version + 1);
    assert_eq!(
        first,
        mcp_ok(&env, &owner, "workflow_state_create", args.clone()).await
    );
    let count = "SELECT count(*) FROM penfii.workflow_statuses WHERE name = $1";
    assert_eq!(rows(&env, count, "Keyed state").await, 1);
    let now = mcp_ok(
        &env,
        &owner,
        "project_workflow",
        json!({"projectId": project}),
    )
    .await;
    assert_eq!(
        now["version"].as_i64().unwrap(),
        version + 1,
        "the retry did not bump the version"
    );
    let mut other = args.clone();
    other["position"] = json!(60);
    assert_eq!(
        mcp_err(&env, &owner, "workflow_state_create", other).await,
        "idempotency_conflict"
    );
    // Without a key the stale version is still refused.
    let mut stale = args.clone();
    stale.as_object_mut().unwrap().remove("idempotencyKey");
    assert_eq!(
        mcp_err(&env, &owner, "workflow_state_create", stale).await,
        "workflow_version_conflict"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_version_made_twice_with_the_same_key_is_made_once(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let owner = token_for(&env, &env.owner_cookie, KEY_SCOPES).await;
    let project = new_project(&env, "Version project").await;
    let page = mcp_ok(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "projectId": project, "title": "Versioned",
               "content": {"format": "markdown", "value": "one"}, "idempotencyKey": "doc-for-version"}),
    )
    .await;
    let doc = page["id"].as_str().unwrap().to_string();
    let revision = page["revisionNo"].as_i64().unwrap();
    let args =
        json!({"docId": doc, "expectedRevision": revision, "idempotencyKey": "version-key-1"});
    let first = mcp_ok(&env, &owner, "doc_version_create", args.clone()).await;
    assert_eq!(
        first,
        mcp_ok(&env, &owner, "doc_version_create", args.clone()).await
    );
    let count = "SELECT count(*) FROM penfii.doc_versions WHERE page_id = $1::uuid";
    assert_eq!(rows(&env, count, &doc).await, 1, "one Version");
    // Without the key the same repeat is the unchanged refusal.
    let mut plain = args.clone();
    plain.as_object_mut().unwrap().remove("idempotencyKey");
    assert_eq!(
        mcp_err(&env, &owner, "doc_version_create", plain).await,
        "doc_version_unchanged"
    );
    let mut other = args.clone();
    other["expectedRevision"] = json!(revision + 1);
    assert_eq!(
        mcp_err(&env, &owner, "doc_version_create", other).await,
        "idempotency_conflict"
    );
    assert_eq!(rows(&env, count, &doc).await, 1);
}
