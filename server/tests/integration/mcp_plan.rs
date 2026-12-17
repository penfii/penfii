//! MCP planning operations (FEA-167/168) against the router: effects equal the web routes, Core's
//! rules and permissions hold, history stays put, and reads are bounded.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, modern_list, rest, setup, structured, token_for,
    tool_names,
};
use crate::mcp_support::{mcp_err, mcp_ok};

const PLAN_SCOPES: &str = "workspace:read ticket:read ticket:write plan:read plan:write";

async fn project(env: &Env, name: &str) -> String {
    let created = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some(&format!("k-proj-{name}")),
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    created.body["id"].as_str().unwrap().to_string()
}

async fn ticket(env: &Env, project_id: &str, title: &str) -> String {
    let created = rest(
        env,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        Some(&format!("k-ticket-{title}")),
        Some(json!({"title": title, "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    assert_eq!(created.status, 201, "{}", created.body);
    created.body["id"].as_str().unwrap().to_string()
}

fn planning_sprints(planning: &Value) -> Vec<Value> {
    planning["sprints"].as_array().cloned().unwrap_or_default()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn sprint_lifecycle_matches_the_web_and_keeps_history(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, PLAN_SCOPES).await;
    let project_id = project(&env, "Plan").await;
    let done = ticket(&env, &project_id, "finished work").await;
    let open = ticket(&env, &project_id, "open work").await;

    let args = json!({"projectId": project_id, "name": "S1", "goal": "ship", "startsOn": "2026-11-23",
                      "endsOn": "2026-12-04", "idempotencyKey": "sprint-1"});
    let sprint = mcp_ok(&env, &token, "sprint_create", args.clone()).await;
    let again = mcp_ok(&env, &token, "sprint_create", args).await;
    assert_eq!(sprint["id"], again["id"], "same key, same Sprint");
    let sprint_id = sprint["id"].as_str().unwrap().to_string();
    let version = sprint["version"].as_i64().unwrap();

    // plan_get is the planning route's answer.
    let web = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/planning"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let via_mcp = mcp_ok(&env, &token, "plan_get", json!({"projectId": project_id})).await;
    assert_eq!(via_mcp["sprints"], web.body["sprints"]);
    assert_eq!(planning_sprints(&via_mcp).len(), 1);

    // A stale version is refused and changes nothing.
    let stale = mcp_err(
        &env,
        &token,
        "sprint_update",
        json!({"sprintId": sprint_id, "expectedVersion": version + 5, "name": "nope"}),
    )
    .await;
    assert!(!stale.is_empty());
    let renamed = mcp_ok(&env, &token, "sprint_update",
        json!({"sprintId": sprint_id, "expectedVersion": version, "name": "S1 renamed", "goal": null})).await;
    assert_eq!(renamed["name"], "S1 renamed");
    assert!(renamed["goal"].is_null());

    let started = mcp_ok(&env, &token, "sprint_start",
        json!({"sprintId": sprint_id, "expectedVersion": renamed["version"], "idempotencyKey": "start-1"})).await;
    assert_eq!(started["state"], "ACTIVE", "{started}");
    for t in [&done, &open] {
        mcp_ok(
            &env,
            &token,
            "ticket_assign_sprint",
            json!({"ticketId": t, "sprintId": sprint_id, "idempotencyKey": format!("as-{t}")}),
        )
        .await;
    }
    // Finish one Task through the ordinary status tool.
    let workflow = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let done_state = workflow.body["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .clone();
    let t = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{done}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": done, "expectedRevision": t.body["revisionNo"], "statusId": done_state}),
    )
    .await;

    let preview = mcp_ok(
        &env,
        &token,
        "sprint_close_preview",
        json!({"sprintId": sprint_id}),
    )
    .await;
    let web_preview = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{sprint_id}/close-preview"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    // The route's answer, plus the paging the tool adds (`totals`, `nextCursor`).
    let mut without_paging = preview.clone();
    let paging = without_paging.as_object_mut().unwrap();
    assert!(paging.remove("totals").is_some());
    assert_eq!(paging.remove("nextCursor"), Some(Value::Null));
    assert_eq!(without_paging, web_preview.body);

    let closed = mcp_ok(&env, &token, "sprint_complete",
        json!({"sprintId": sprint_id, "expectedVersion": started["version"], "archive": "NONE", "idempotencyKey": "close-1"})).await;
    assert_eq!(closed["state"], "COMPLETED", "{closed}");
    let results = mcp_ok(
        &env,
        &token,
        "sprint_results",
        json!({"sprintId": sprint_id}),
    )
    .await;
    let web_results = rest(
        &env,
        "GET",
        &format!("/v1/sprints/{sprint_id}/results"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    // The tool's answer is the route's, plus the paging it adds (`total`, `nextCursor`).
    let mut without_paging = results.clone();
    let paging = without_paging.as_object_mut().unwrap();
    assert_eq!(
        paging.remove("total"),
        Some(json!(web_results.body["results"].as_array().unwrap().len()))
    );
    assert_eq!(paging.remove("nextCursor"), Some(Value::Null));
    assert_eq!(without_paging, web_results.body);
    let report = mcp_ok(
        &env,
        &token,
        "sprint_report",
        json!({"sprintId": sprint_id}),
    )
    .await;
    assert!(report.is_object());

    // Historical figures do not move when the work changes later.
    let t = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{open}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": open, "expectedRevision": t.body["revisionNo"], "statusId": done_state}),
    )
    .await;
    let after = mcp_ok(
        &env,
        &token,
        "sprint_results",
        json!({"sprintId": sprint_id}),
    )
    .await;
    assert_eq!(after, results, "closed Sprint results are frozen");

    // A closed Sprint cannot be started again.
    assert!(
        !mcp_err(
            &env,
            &token,
            "sprint_start",
            json!({"sprintId": sprint_id, "expectedVersion": closed["version"]})
        )
        .await
        .is_empty()
    );

    // The call log names the Workspace of calls that name only a Sprint.
    let logged: Option<Uuid> = sqlx::query_scalar(
        "SELECT workspace_id FROM penfii.mcp_call_log WHERE operation = 'sprint.start' ORDER BY at LIMIT 1",
    ).fetch_one(&env.pool).await.unwrap();
    assert_eq!(logged, Some(env.workspace_id));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn milestones_dependencies_and_views_follow_core_rules(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, PLAN_SCOPES).await;
    let project_id = project(&env, "Deps").await;
    let a = ticket(&env, &project_id, "A").await;
    let b = ticket(&env, &project_id, "B").await;

    let milestone = mcp_ok(&env, &token, "milestone_create",
        json!({"projectId": project_id, "name": "M1", "targetOn": "2026-12-31", "idempotencyKey": "m1"})).await;
    let milestone_id = milestone["id"].as_str().unwrap().to_string();
    let set = mcp_ok(
        &env,
        &token,
        "ticket_set_milestones",
        json!({"ticketId": a, "milestoneIds": [milestone_id], "idempotencyKey": "sm1"}),
    )
    .await;
    assert_eq!(set["milestones"].as_array().map(Vec::len), Some(1), "{set}");
    // A Ticket can only be linked to an open Milestone: Core says so through the tool as well.
    let updated = mcp_ok(&env, &token, "milestone_update",
        json!({"milestoneId": milestone_id, "expectedVersion": milestone["version"], "state": "REACHED"})).await;
    assert_eq!(updated["state"], "REACHED");
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_set_milestones",
            json!({"ticketId": b, "milestoneIds": [milestone_id], "idempotencyKey": "sm2"})
        )
        .await,
        "invalid_arguments"
    );

    // B depends on A; the reverse would be a cycle.
    let added = mcp_ok(
        &env,
        &token,
        "dependency_add",
        json!({"ticketId": b, "predecessorId": a, "idempotencyKey": "d1"}),
    )
    .await;
    assert!(added.is_object());
    assert!(
        !mcp_err(
            &env,
            &token,
            "dependency_add",
            json!({"ticketId": a, "predecessorId": b, "idempotencyKey": "d2"})
        )
        .await
        .is_empty()
    );
    let listed = mcp_ok(&env, &token, "dependency_list", json!({"ticketId": b})).await;
    let web = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{b}/dependencies"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(listed, web.body);
    let dependency_id = listed["blockedBy"][0]["id"]
        .as_str()
        .or_else(|| listed["blockedBy"][0]["dependencyId"].as_str())
        .unwrap_or_else(|| panic!("dependency id in {listed}"))
        .to_string();
    mcp_ok(
        &env,
        &token,
        "dependency_waive",
        json!({"dependencyId": dependency_id, "reason": "ok", "idempotencyKey": "w1"}),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "dependency_restore",
        json!({"dependencyId": dependency_id, "reason": "again", "idempotencyKey": "r1"}),
    )
    .await;
    mcp_ok(
        &env,
        &token,
        "dependency_remove",
        json!({"dependencyId": dependency_id}),
    )
    .await;
    let listed = mcp_ok(&env, &token, "dependency_list", json!({"ticketId": b})).await;
    assert_eq!(listed["blockedBy"].as_array().map(Vec::len), Some(0));

    // Saved views: create, list, stale update refused, delete.
    let view = mcp_ok(&env, &token, "view_create",
        json!({"projectId": project_id, "name": "Mine", "layout": "LIST", "definition": {}, "idempotencyKey": "v1"})).await;
    let view_id = view["id"].as_str().unwrap().to_string();
    let views = mcp_ok(&env, &token, "view_list", json!({"projectId": project_id})).await;
    assert!(
        views["views"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["id"] == json!(view_id))
    );
    assert!(
        !mcp_err(
            &env,
            &token,
            "view_update",
            json!({"viewId": view_id, "expectedVersion": 99, "name": "x"})
        )
        .await
        .is_empty()
    );
    let renamed = mcp_ok(
        &env,
        &token,
        "view_update",
        json!({"viewId": view_id, "expectedVersion": view["version"], "name": "Renamed"}),
    )
    .await;
    assert_eq!(renamed["name"], "Renamed");
    mcp_ok(
        &env,
        &token,
        "view_delete",
        json!({"viewId": view_id, "expectedVersion": renamed["version"]}),
    )
    .await;
    let views = mcp_ok(&env, &token, "view_list", json!({"projectId": project_id})).await;
    assert!(views["views"].as_array().unwrap().is_empty());
    // A view grouped by a label group that was deleted is read with the default grouping, and saves as it is read (PFI-169).
    let group = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/label-groups"),
        &env.owner_cookie,
        Some("k-group-1"),
        Some(json!({"name": "Customer", "selection": "SINGLE"})),
    )
    .await;
    assert_eq!(group.status, 201, "{}", group.body);
    let group_id = group.body["id"].as_str().unwrap().to_string();
    let grouped = mcp_ok(
        &env,
        &token,
        "view_create",
        json!({"projectId": project_id, "name": "By customer", "layout": "TABLE", "idempotencyKey": "v-group",
               "definition": {"group": "LABEL_GROUP", "labelGroupId": group_id,
                              "filter": {"labelSets": [{"labelIds": [], "includeNone": group_id}]}}}),
    )
    .await;
    assert_eq!(grouped["definition"]["group"], "LABEL_GROUP");
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/label-groups/{group_id}?expectedVersion=1"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{}", removed.body);
    let views = mcp_ok(&env, &token, "view_list", json!({"projectId": project_id})).await;
    let read = views["views"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == grouped["id"])
        .unwrap()
        .clone();
    assert_eq!(read["definition"]["group"], "STATUS", "{read}");
    assert_eq!(read["missingLabelGroupId"], json!(group_id));
    assert!(
        read["definition"]["filter"].get("labelSets").is_none(),
        "{read}"
    );
    let saved = mcp_ok(
        &env,
        &token,
        "view_update",
        json!({"viewId": read["id"], "expectedVersion": read["version"], "definition": read["definition"]}),
    )
    .await;
    assert_eq!(saved["definition"], read["definition"]);
    assert!(saved.get("missingLabelGroupId").is_none(), "{saved}");
    // Workspace-wide views.
    let wide = mcp_ok(&env, &token, "view_create_workspace",
        json!({"workspaceId": env.workspace_id, "targetKind": "WORKSPACE", "name": "All", "idempotencyKey": "vw1"})).await;
    let wide_list = mcp_ok(
        &env,
        &token,
        "view_list_workspace",
        json!({"workspaceId": env.workspace_id, "targetKind": "WORKSPACE"}),
    )
    .await;
    assert!(
        wide_list["views"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["id"] == wide["id"])
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn board_and_reports_are_bounded_and_hide_trashed_work(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, PLAN_SCOPES).await;
    let project_id = project(&env, "Board").await;
    let first = ticket(&env, &project_id, "alpha-visible").await;
    ticket(&env, &project_id, "beta-visible").await;
    let secret = ticket(&env, &project_id, "gamma-trashed").await;

    let board = mcp_ok(
        &env,
        &token,
        "board_get",
        json!({"projectId": project_id, "perColumnLimit": 1}),
    )
    .await;
    let columns = board["columns"].as_array().unwrap();
    let first_column = columns
        .iter()
        .find(|c| c["ticketCount"].as_i64().unwrap_or(0) > 1)
        .expect("a column with several Tickets");
    assert_eq!(first_column["tickets"].as_array().unwrap().len(), 1);
    assert_eq!(first_column["ticketsTruncated"], true);

    // Trash one Ticket: it disappears from every read.
    let trashed = rest(
        &env,
        "POST",
        &format!("/v1/tickets/{secret}/commands/trash"),
        &env.owner_cookie,
        Some("trash-1"),
        Some(json!({})),
    )
    .await;
    assert_eq!(trashed.status, 204, "{}", trashed.body);
    for (tool, args) in [
        (
            "board_get",
            json!({"projectId": project_id, "perColumnLimit": 50}),
        ),
        ("work_list", json!({"workspaceId": env.workspace_id})),
        ("plan_schedule", json!({"projectId": project_id})),
        ("report_project_activity", json!({"projectId": project_id})),
        ("report_status_summary", json!({"projectId": project_id})),
    ] {
        let text = mcp_ok(&env, &token, tool, args).await.to_string();
        assert!(
            !text.contains("gamma-trashed"),
            "{tool} leaks a trashed Ticket"
        );
    }
    let summary = mcp_ok(
        &env,
        &token,
        "report_status_summary",
        json!({"projectId": project_id}),
    )
    .await;
    let web = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/status-summary"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let strip = |mut v: Value| {
        v.as_object_mut().unwrap().remove("generatedAt");
        v
    };
    assert_eq!(strip(summary), strip(web.body));
    let velocity = mcp_ok(
        &env,
        &token,
        "report_velocity",
        json!({"projectId": project_id}),
    )
    .await;
    assert!(velocity.is_object());

    // work_list pages by cursor; reading changes no state.
    let page1 = mcp_ok(
        &env,
        &token,
        "work_list",
        json!({"workspaceId": env.workspace_id, "limit": 1}),
    )
    .await;
    assert_eq!(page1["tickets"].as_array().unwrap().len(), 1);
    let cursor = page1["nextCursor"]
        .as_str()
        .expect("more pages")
        .to_string();
    let page2 = mcp_ok(
        &env,
        &token,
        "work_list",
        json!({"workspaceId": env.workspace_id, "limit": 1, "cursor": cursor}),
    )
    .await;
    assert_ne!(page1["tickets"][0]["id"], page2["tickets"][0]["id"]);
    assert_eq!(page1["total"], 2);
    let _ = first;
    // A bad lens is refused, not guessed.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "work_list",
            json!({"workspaceId": env.workspace_id, "lens": "EVERYTHING"})
        )
        .await,
        "invalid_arguments"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn scopes_roles_and_policy_are_checked_for_planning_tools(pool: PgPool) {
    let env = setup(pool).await;
    let project_id = project(&env, "Guarded").await;
    let reader = token_for(&env, &env.owner_cookie, "workspace:read plan:read").await;

    // (A new consent replaces the person's grant for the client, so the tokens are made one at a time.)
    // tools/list offers the write tools too; the scope is checked when they are called.
    let listed = modern_list(&env.app, &reader).await;
    assert!(listed.body["result"]["tools"].is_array(), "{}", listed.body);
    let names = tool_names(&listed);
    assert!(
        names.contains(&"board_get".to_string()) && names.contains(&"sprint_report".to_string())
    );
    assert!(names.contains(&"sprint_create".to_string()), "{names:?}");
    // A read-only connection cannot write, and is told which scope is missing.
    let denied = modern_call(&env.app, &reader, "sprint_create",
        json!({"projectId": project_id, "name": "x", "startsOn": "2026-11-23", "endsOn": "2026-11-30"})).await;
    assert_eq!(error_code(&denied), "insufficient_scope");
    let writer = token_for(&env, &env.owner_cookie, PLAN_SCOPES).await;
    let names = tool_names(&modern_list(&env.app, &writer).await);
    assert!(names.contains(&"sprint_create".to_string()));

    // A member without access to the (private) Project, and an outsider, get not_found.
    let member_cookie = add_member(&env, "plain@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, PLAN_SCOPES).await;
    assert_eq!(
        mcp_err(&env, &member, "board_get", json!({"projectId": project_id})).await,
        "not_found"
    );
    let outsider = token_for(&env, &env.outsider_cookie, PLAN_SCOPES).await;
    assert_eq!(
        mcp_err(
            &env,
            &outsider,
            "plan_get",
            json!({"projectId": project_id})
        )
        .await,
        "not_found"
    );
    assert_eq!(
        mcp_err(
            &env,
            &outsider,
            "work_list",
            json!({"workspaceId": env.workspace_id})
        )
        .await,
        "not_found"
    );

    // The Workspace policy can turn writes off; reads keep working.
    sqlx::query("INSERT INTO penfii.workspace_mcp_policy (workspace_id, mcp_enabled, allow_write, allow_destructive, allow_administrative, updated_by)
                 VALUES ($1, true, false, false, false, $2)")
        .bind(env.workspace_id).bind(env.owner_id).execute(&env.pool).await.unwrap();
    assert_eq!(mcp_err(&env, &writer, "sprint_create",
        json!({"projectId": project_id, "name": "x", "startsOn": "2026-11-23", "endsOn": "2026-11-30"})).await, "policy_denied");
    mcp_ok(&env, &writer, "plan_get", json!({"projectId": project_id})).await;
    let _ = structured;
}

/// The web Board leaves every description out (a card or row never shows one), while the Project's Ticket list and
/// the MCP Board still return whole Tickets and the MCP Ticket list keeps its compact items. Measured on the same
/// 48 Tickets with a 12,000-byte description each.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_web_board_leaves_descriptions_out_and_the_full_readers_keep_them(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, PLAN_SCOPES).await;
    let project_id = project(&env, "Long bodies").await;
    let mut expected = std::collections::HashMap::new();
    for n in 0..48 {
        // 12,000 bytes of text that differs per Ticket.
        let text: String = format!("body-{n:02} ")
            .repeat(1_500)
            .chars()
            .take(12_000)
            .collect();
        let created = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project_id}/tickets"),
            &env.owner_cookie,
            Some(&format!("k-long-{n}")),
            Some(json!({"title": format!("long {n}"), "descriptionMd": &text,
                        "hierarchyKind": "TASK", "fileIds": []})),
        )
        .await;
        assert_eq!(created.status, 201, "{}", created.body);
        expected.insert(created.body["id"].as_str().unwrap().to_owned(), text);
    }

    let board = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/board"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(board.status, 200, "{}", board.body);
    let listed: Vec<&Value> = board.body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|c| c["tickets"].as_array().unwrap())
        .collect();
    assert_eq!(listed.len(), 48);
    for ticket in &listed {
        assert!(ticket.get("descriptionMd").is_none(), "{ticket}");
        // What a card and a row need is still there.
        for field in [
            "id",
            "key",
            "title",
            "statusId",
            "labels",
            "childSummary",
            "dependencies",
            "milestones",
            "revisionNo",
            "updatedAt",
        ] {
            assert!(ticket.get(field).is_some(), "{field} missing: {ticket}");
        }
    }
    let board_text = String::from_utf8(board.bytes.clone()).unwrap();
    assert!(!board_text.contains("body-07"), "a description leaked");

    // The Project's Ticket list: whole Tickets, in the same order, each with its description.
    let full = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(full.status, 200, "{}", full.body);
    let full_list = full.body.as_array().unwrap();
    assert_eq!(
        full_list.iter().map(|t| &t["id"]).collect::<Vec<_>>(),
        listed.iter().map(|t| &t["id"]).collect::<Vec<_>>()
    );
    let mut description_bytes = 0;
    for ticket in full_list {
        let id = ticket["id"].as_str().unwrap();
        assert_eq!(ticket["descriptionMd"], expected[id].as_str());
        // Every other field equals the Board's.
        let mut without = ticket.clone();
        let description = without
            .as_object_mut()
            .unwrap()
            .remove("descriptionMd")
            .unwrap();
        description_bytes += r#""descriptionMd":,"#.len() + description.to_string().len();
        let on_board = listed.iter().find(|t| t["id"] == ticket["id"]).unwrap();
        assert_eq!(&&without, on_board);
    }
    // The Board as it was before: the same response with the descriptions in it.
    let before = board.bytes.len() + description_bytes;
    let reduction = 1.0 - board.bytes.len() as f64 / before as f64;
    assert!(
        reduction >= 0.85,
        "board {} bytes, {before} with descriptions: {reduction:.3}",
        board.bytes.len()
    );

    // The detail still has the whole description.
    let one = listed[0]["id"].as_str().unwrap();
    let detail = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{one}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(detail.body["descriptionMd"], expected[one].as_str());

    // MCP board_get: whole Tickets, as before.
    let mcp_board = mcp_ok(
        &env,
        &token,
        "board_get",
        json!({"projectId": project_id, "perColumnLimit": 50}),
    )
    .await;
    let mcp_tickets: Vec<&Value> = mcp_board["columns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|c| c["tickets"].as_array().unwrap())
        .collect();
    assert_eq!(mcp_tickets.len(), 48);
    for ticket in mcp_tickets {
        let id = ticket["id"].as_str().unwrap();
        assert_eq!(ticket["description"], expected[id].as_str());
    }
    // MCP ticket_list: the compact items, without a description, as before.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read ticket:read").await;
    let items = mcp_ok(
        &env,
        &reader,
        "ticket_list",
        json!({"projectId": project_id, "limit": 50}),
    )
    .await;
    assert_eq!(items["total"], 48);
    for item in items["items"].as_array().unwrap() {
        assert!(item.get("description").is_none(), "{item}");
        assert!(item.get("title").is_some() && item.get("revisionNo").is_some());
    }

    // Someone who does not take part in the Project is refused all three.
    let member_cookie = add_member(&env, "board-stranger@penfii.test", "MEMBER").await;
    for path in ["board", "tickets"] {
        let refused = rest(
            &env,
            "GET",
            &format!("/v1/projects/{project_id}/{path}"),
            &member_cookie,
            None,
            None,
        )
        .await;
        assert_eq!(refused.status, 404, "{path}: {}", refused.body);
    }
    let member = token_for(&env, &member_cookie, PLAN_SCOPES).await;
    assert_eq!(
        mcp_err(&env, &member, "board_get", json!({"projectId": project_id})).await,
        "not_found"
    );
}
