//! A transition comment over MCP (PFI-064/065): it is a Ticket comment, so `{format, value}` is read like any comment
//! body and a bare string keeps its old meaning, plain text, never reinterpreted as Markdown.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read ticket:read ticket:write";

fn state(workflow: &Value, category: &str) -> Uuid {
    workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == category)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_required_transition_comment_is_stored_as_a_ticket_comment(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("k-proj-transitions"),
        Some(json!({"name": "Transitions", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    let workflow = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let (todo, done) = (
        state(&workflow.body, "NOT_STARTED"),
        state(&workflow.body, "DONE"),
    );
    sqlx::query("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) VALUES($1,$2,$3,'Finish',$4)")
        .bind(project_id.parse::<Uuid>().unwrap()).bind(todo).bind(done).bind(json!([{"kind":"INPUT","comment":true}]))
        .execute(&env.pool).await.unwrap();

    let mut stored = Vec::new();
    for (key, comment) in [
        (
            "plain",
            json!("**not bold** [x](penfii:user/00000000-0000-4000-8000-000000000001)"),
        ),
        (
            "markdown",
            json!({"format": "markdown", "value": "**bold** and `code`"}),
        ),
    ] {
        let ticket = rest(
            &env,
            "POST",
            &format!("/v1/projects/{project_id}/tickets"),
            &env.owner_cookie,
            Some(&format!("k-ticket-{key}")),
            Some(json!({"title": key, "hierarchyKind": "TASK", "fileIds": []})),
        )
        .await;
        assert_eq!(ticket.status, 201, "{}", ticket.body);
        let id = ticket.body["id"].as_str().unwrap().to_string();
        mcp_ok(
            &env,
            &token,
            "ticket_change_status",
            json!({"ticketId": id, "expectedRevision": ticket.body["revisionNo"], "statusId": done, "comment": comment}),
        )
        .await;
        let body: String =
            sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
                .bind(id.parse::<Uuid>().unwrap())
                .fetch_one(&env.pool)
                .await
                .unwrap();
        stored.push(body);
    }
    assert_eq!(
        stored,
        vec![
            "\\*\\*not bold\\*\\* \\[x\\](penfii\\:user/00000000-0000-4000-8000-000000000001)"
                .to_string(),
            "**bold** and `code`".to_string(),
        ]
    );
}

/// PFI-063/065 over MCP: a definition is applied under its version, the options name what a path asks for, a
/// missing input is refused before anything is written, and the inputs are written with the move.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn workflow_apply_options_and_a_transition_with_inputs(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read ticket:read ticket:write project:read project:write",
    )
    .await;
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("k-proj-apply"),
        Some(json!({"name": "Apply", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    let workflow = mcp_ok(
        &env,
        &token,
        "project_workflow",
        json!({"projectId": project_id}),
    )
    .await;
    let version = workflow["version"]
        .as_i64()
        .expect("project_workflow gives the version");
    let (todo, done) = (state(&workflow, "NOT_STARTED"), state(&workflow, "DONE"));
    let definition = json!({"projectId": project_id, "expectedWorkflowVersion": version, "mode": "FLEXIBLE",
        "transitions": [{"name": "Finish", "fromStatusId": todo, "toStatusId": done,
                         "rules": [{"kind": "INPUT", "fields": ["description"], "comment": true}]}]});
    let mut validate = definition.clone();
    validate["validateOnly"] = json!(true);
    let check = mcp_ok(&env, &token, "workflow_apply", validate).await;
    let warnings: Vec<Value> = check["warnings"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|w| w["code"].clone())
        .collect();
    let mut apply = definition.clone();
    apply["acknowledgedWarnings"] = json!(warnings);
    mcp_ok(&env, &token, "workflow_apply", apply.clone()).await;
    // The same version again is stale: refused, nothing changes.
    let stale = mcp_err(&env, &token, "workflow_apply", apply).await;
    assert!(stale.contains("conflict"), "{stale}");

    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        Some("k-ticket-inputs"),
        Some(json!({"title": "inputs", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    let id = ticket.body["id"].as_str().unwrap().to_string();
    let options = mcp_ok(
        &env,
        &token,
        "ticket_transition_options",
        json!({"ticketId": id, "toStatusId": done}),
    )
    .await;
    let text = options.to_string();
    assert!(
        text.contains("Finish") && text.contains("description"),
        "{options}"
    );
    let missing = mcp_err(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": id, "expectedRevision": 1, "statusId": done}),
    )
    .await;
    assert_eq!(missing, "transition_input_required");
    let revision: i64 = sqlx::query_scalar("SELECT revision_no FROM penfii.tickets WHERE id=$1")
        .bind(id.parse::<Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(revision, 1, "a refused transition writes nothing");
    mcp_ok(
        &env,
        &token,
        "ticket_change_status",
        json!({"ticketId": id, "expectedRevision": 1, "statusId": done,
               "inputs": {"description": {"format": "markdown", "value": "## Done\n- [x] checked"}},
               "comment": {"format": "plain", "value": "*as is*"}}),
    )
    .await;
    let (status, description): (Uuid, String) =
        sqlx::query_as("SELECT status_id, description_md FROM penfii.tickets WHERE id=$1")
            .bind(id.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        (status, description.as_str()),
        (done, "## Done\n- [x] checked")
    );
    let comment: String =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id=$1")
            .bind(id.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(comment, "\\*as is\\*");
}
