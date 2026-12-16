//! PFI-106: a sprint goal, a milestone / Team / channel description and the reason of a status change are Markdown. Text
//! typed before keeps what it showed (a one-time data step), an MCP bare string is plain and is escaped at the door, the web
//! routes store what they are sent, and every writer runs the same write contract.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read workspace:write member:read member:write team:write ticket:read ticket:write plan:read plan:write";

async fn project(env: &Env) -> String {
    let created = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some("k-short-project"),
        Some(json!({"name": "Short text", "teamIds": []})),
    )
    .await;
    created.body["id"].as_str().unwrap().to_string()
}

async fn text_of(env: &Env, sql: &str, id: &str) -> Option<String> {
    sqlx::query_scalar(sql)
        .bind(id.parse::<Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

/// What each short field holds, as the MCP and the web routes write it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_writers_store_markdown_and_an_mcp_bare_string_is_plain(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let project_id = project(&env).await;

    // MCP: a bare string shows as typed, {format: markdown} is stored as sent.
    let sprint = mcp_ok(
        &env,
        &token,
        "sprint_create",
        json!({"projectId": project_id, "name": "S", "goal": "*ship* it_now", "startsOn": "2026-11-23", "endsOn": "2026-12-04"}),
    )
    .await;
    let sprint_id = sprint["id"].as_str().unwrap();
    assert_eq!(
        text_of(
            &env,
            "SELECT goal FROM penfii.sprints WHERE id=$1",
            sprint_id
        )
        .await
        .as_deref(),
        Some("\\*ship\\* it\\_now")
    );
    mcp_ok(
        &env,
        &token,
        "sprint_update",
        json!({"sprintId": sprint_id, "expectedVersion": sprint["version"], "goal": {"format": "markdown", "value": "**ship** it"}}),
    )
    .await;
    assert_eq!(
        text_of(
            &env,
            "SELECT goal FROM penfii.sprints WHERE id=$1",
            sprint_id
        )
        .await
        .as_deref(),
        Some("**ship** it")
    );

    // The web route stores what it is sent (Markdown).
    let milestone = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/milestones"),
        &env.owner_cookie,
        Some("k-short-ms"),
        Some(json!({"name": "M", "description": "- one\n- **two**"})),
    )
    .await;
    assert_eq!(milestone.status, 201, "{}", milestone.body);
    let milestone_id = milestone.body["id"].as_str().unwrap();
    assert_eq!(
        text_of(
            &env,
            "SELECT description FROM penfii.milestones WHERE id=$1",
            milestone_id
        )
        .await
        .as_deref(),
        Some("- one\n- **two**")
    );

    // A Team and a channel, by both ways; the limits hold and the contract refuses a NUL.
    let team = mcp_ok(
        &env,
        &token,
        "team_create",
        json!({"workspaceId": ws, "name": "T", "description": "# not a heading", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    assert_eq!(
        text_of(
            &env,
            "SELECT description FROM penfii.teams WHERE id=$1",
            team["id"].as_str().unwrap()
        )
        .await
        .as_deref(),
        Some("\\# not a heading")
    );
    let channel = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        &env.owner_cookie,
        Some("k-short-ch"),
        Some(json!({"name": "short-text", "visibility": "PUBLIC", "description": "line one\nline **two**"})),
    )
    .await;
    assert_eq!(channel.status, 201, "{}", channel.body);
    let channel_id = channel.body["id"].as_str().unwrap();
    assert_eq!(
        text_of(
            &env,
            "SELECT description FROM penfii.channels WHERE id=$1",
            channel_id
        )
        .await
        .as_deref(),
        Some("line one\nline **two**"),
        "a line break is allowed in a channel description now"
    );
    let too_long = rest(
        &env,
        "PATCH",
        &format!("/v1/milestones/{milestone_id}"),
        &env.owner_cookie,
        None,
        Some(json!({"expectedVersion": 1, "description": "x".repeat(501)})),
    )
    .await;
    assert!(
        too_long.status.as_u16() == 400 || too_long.status.as_u16() == 422,
        "{} {}",
        too_long.status,
        too_long.body
    );
    assert!(
        too_long.body.to_string().contains("500 characters"),
        "{}",
        too_long.body
    );
    let nul = mcp_err(
        &env,
        &token,
        "sprint_update",
        json!({"sprintId": sprint_id, "expectedVersion": 2, "goal": {"format": "markdown", "value": "a\u{0}b"}}),
    )
    .await;
    assert!(nul.to_string().contains("body_invalid_character"), "{nul}");
}

/// The data step: old plain text is written as `escape_plain` once, a second run changes nothing, and text written after it
/// (already Markdown) is left alone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn old_plain_text_keeps_its_meaning_once_and_new_markdown_is_never_escaped(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id;
    let project_id = project(&env).await;
    let sprint = mcp_ok(
        &env,
        &token,
        "sprint_create",
        json!({"projectId": project_id, "name": "S", "startsOn": "2026-11-23", "endsOn": "2026-12-04"}),
    )
    .await;
    let sprint_id: Uuid = sprint["id"].as_str().unwrap().parse().unwrap();
    let team = mcp_ok(
        &env,
        &token,
        "team_create",
        json!({"workspaceId": ws, "name": "T", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    let team_id: Uuid = team["id"].as_str().unwrap().parse().unwrap();
    // One status change with a reason: its entry holds the reason.
    let ticket = rest(
        &env,
        "POST",
        &format!("/v1/projects/{project_id}/tickets"),
        &env.owner_cookie,
        Some("k-short-ticket"),
        Some(json!({"title": "t", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    let ticket_id: Uuid = ticket.body["id"].as_str().unwrap().parse().unwrap();
    let workflow = rest(
        &env,
        "GET",
        &format!("/v1/projects/{project_id}/workflow"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let done = workflow.body["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .clone();
    let moved = rest(
        &env,
        "POST",
        &format!("/v1/tickets/{ticket_id}/commands/change-status"),
        &env.owner_cookie,
        Some("k-short-status"),
        Some(json!({"expectedRevision": ticket.body["revisionNo"], "statusId": done, "reason": "**done** early"})),
    )
    .await;
    assert!(moved.status.is_success(), "{} {}", moved.status, moved.body);
    let reason = |env: &Env| {
        let pool = env.pool.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT data->>'reason' FROM penfii.activity_entries WHERE ticket_id=$1 AND activity_kind='ticket.status_changed'",
            )
            .bind(ticket_id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(
        reason(&env).await.as_deref(),
        Some("**done** early"),
        "a new reason is stored as Markdown"
    );

    // The database as it was before this release: plain text with Markdown characters, and no step recorded.
    sqlx::query("UPDATE penfii.sprints SET goal = '*old* goal_1' WHERE id = $1")
        .bind(sprint_id)
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.teams SET description = '# old team' WHERE id = $1")
        .bind(team_id)
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.activity_entries SET data = jsonb_set(data, '{reason}', '\"1. old [reason]\"') WHERE ticket_id = $1 AND activity_kind = 'ticket.status_changed'")
        .bind(ticket_id).execute(&env.pool).await.unwrap();
    sqlx::query("DELETE FROM penfii.data_steps")
        .execute(&env.pool)
        .await
        .unwrap();

    // Batches of one row, so that the cursor is used; a second run does nothing.
    let first = penfii_core::short_text_migration::run(&env.pool, 1)
        .await
        .unwrap();
    assert!(
        first
            .rewritten
            .iter()
            .any(|(step, rows)| step.ends_with("sprints.goal") && *rows == 1),
        "{first:?}"
    );
    let literal = |text: &str| penfii_core::legacy_markdown::escape_plain(text);
    let sprint_text = sprint_id.to_string();
    let goal = || {
        text_of(
            &env,
            "SELECT goal FROM penfii.sprints WHERE id=$1",
            &sprint_text,
        )
    };
    assert_eq!(goal().await, Some(literal("*old* goal_1")));
    assert_eq!(
        text_of(
            &env,
            "SELECT description FROM penfii.teams WHERE id=$1",
            &team_id.to_string()
        )
        .await,
        Some(literal("# old team"))
    );
    assert_eq!(reason(&env).await, Some(literal("1. old [reason]")));
    let second = penfii_core::short_text_migration::run(&env.pool, 1)
        .await
        .unwrap();
    assert!(
        second.rewritten.is_empty(),
        "a finished step is not run again: {second:?}"
    );
    assert_eq!(
        goal().await,
        Some(literal("*old* goal_1")),
        "never escaped twice"
    );

    // Text written after the step is Markdown and stays as written, also if the step is asked again.
    sqlx::query("UPDATE penfii.sprints SET goal = '**new** goal' WHERE id = $1")
        .bind(sprint_id)
        .execute(&env.pool)
        .await
        .unwrap();
    penfii_core::short_text_migration::run(&env.pool, 500)
        .await
        .unwrap();
    assert_eq!(goal().await.as_deref(), Some("**new** goal"));
    let steps: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.data_steps WHERE completed_at IS NOT NULL")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(steps, 5);
    let _: Value = json!(null);
}
