//! PFI-284: a Project's live workflow states cannot be given the same name.

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::mcp_oauth::{Env, add_member, error_code, modern_call, rest, setup, token_for};

struct Workflow {
    env: Env,
    project: String,
}

impl Workflow {
    async fn new(pool: PgPool) -> Self {
        let env = setup(pool).await;
        let path = format!("/v1/workspaces/{}/projects", env.workspace_id);
        let made = rest(
            &env,
            "POST",
            &path,
            &env.owner_cookie,
            None,
            Some(json!({"name": "Payments", "teamIds": []})),
        )
        .await;
        let project = made.body["id"].as_str().unwrap().to_owned();
        Self { env, project }
    }

    async fn read(&self) -> Value {
        let path = format!("/v1/projects/{}/workflow", self.project);
        rest(&self.env, "GET", &path, &self.env.owner_cookie, None, None)
            .await
            .body
    }

    async fn version(&self) -> i64 {
        self.read().await["version"].as_i64().unwrap()
    }

    async fn create(&self, name: &str, version: i64) -> crate::common::Reply {
        let path = format!("/v1/projects/{}/workflow/states", self.project);
        let body = json!({"expectedWorkflowVersion": version, "name": name,
                          "category": "IN_PROGRESS", "position": 9});
        rest(
            &self.env,
            "POST",
            &path,
            &self.env.owner_cookie,
            None,
            Some(body),
        )
        .await
    }

    async fn made(&self, name: &str) -> String {
        let reply = self.create(name, self.version().await).await;
        assert_eq!(reply.status, 201, "{name}: {}", reply.body);
        reply.body["state"]["id"].as_str().unwrap().to_owned()
    }

    async fn change(&self, state: &str, mut body: Value) -> crate::common::Reply {
        body["expectedWorkflowVersion"] = json!(self.version().await);
        let path = format!("/v1/projects/{}/workflow/states/{state}", self.project);
        rest(
            &self.env,
            "PATCH",
            &path,
            &self.env.owner_cookie,
            None,
            Some(body),
        )
        .await
    }
}

fn taken(reply: &crate::common::Reply) {
    assert_eq!(reply.status, 409, "{}", reply.body);
    assert_eq!(reply.body["code"], "state_name_taken", "{}", reply.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_new_name_must_not_be_that_of_another_live_state(pool: PgPool) {
    let flow = Workflow::new(pool).await;
    let review = flow.made("Code Review").await;
    let other = flow.made("Testing").await;
    let before = flow.read().await;
    let version = flow.version().await;
    for name in ["Code Review", "  code review  ", "CODE REVIEW"] {
        taken(&flow.create(name, version).await);
        taken(&flow.change(&other, json!({"name": name})).await);
    }
    assert_eq!(flow.read().await, before, "a refusal changes nothing");

    // Its own name in another case, and edits that do not rename.
    let reply = flow.change(&review, json!({"name": "CODE REVIEW"})).await;
    assert_eq!(reply.status, 200, "{}", reply.body);

    // A retired state's name is free again.
    let path = format!(
        "/v1/projects/{}/workflow/states/{review}?expectedWorkflowVersion={}",
        flow.project,
        flow.version().await
    );
    let removed = rest(
        &flow.env,
        "DELETE",
        &path,
        &flow.env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{}", removed.body);
    flow.made("Code Review").await;

    // Two states that already share a name (made before this rule) can still be edited.
    sqlx::query("UPDATE penfii.workflow_statuses SET name = 'code review' WHERE id = $1::uuid")
        .bind(&other)
        .execute(&flow.env.pool)
        .await
        .unwrap();
    for body in [
        json!({"position": 3}),
        json!({"wipLimit": 4}),
        json!({"category": "DONE"}),
        json!({"name": "Code review"}),
    ] {
        let reply = flow.change(&other, body.clone()).await;
        assert_eq!(reply.status, 200, "{body}: {}", reply.body);
    }
}

/// Two requests that read the same workflow and are both in flight: one makes the state, the other is refused.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn of_two_requests_in_flight_with_one_name_only_one_makes_the_state(pool: PgPool) {
    let flow = Workflow::new(pool).await;
    let version = flow.version().await;
    let pool = &flow.env.pool;
    // Both wait for the workflow until it is let go, so neither has seen the other's state.
    let mut held = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.workflows WHERE project_id = $1::uuid FOR UPDATE")
        .bind(&flow.project)
        .execute(&mut *held)
        .await
        .unwrap();
    let release = async {
        loop {
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(pool)
            .await
            .unwrap();
            if blocked >= 2 {
                break;
            }
            tokio::task::yield_now().await;
        }
        held.commit().await.unwrap();
    };
    let (first, second, ()) = tokio::join!(
        flow.create("Review", version),
        flow.create("review", version),
        release
    );
    let (made, refused) = if first.status == 201 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(made.status, 201, "{}", made.body);
    assert_eq!(refused.status, 409, "{}", refused.body);
    let names: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workflow_statuses WHERE project_id = $1::uuid AND lower(name) = 'review'",
    )
    .bind(&flow.project)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(names, 1);
}

/// Somebody who may not change the workflow is refused for that, and learns nothing of the names in it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_without_the_right_is_not_told_that_a_name_is_taken(pool: PgPool) {
    let flow = Workflow::new(pool).await;
    flow.made("Code Review").await;
    let state = flow.made("Testing").await;
    let member = add_member(&flow.env, "editor@penfii.test", "MEMBER").await;
    sqlx::query(
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role)
         SELECT $1::uuid, id, 'EDITOR' FROM penfii.users WHERE email = 'editor@penfii.test'",
    )
    .bind(&flow.project)
    .execute(&flow.env.pool)
    .await
    .unwrap();
    let version = flow.version().await;
    let states = format!("/v1/projects/{}/workflow/states", flow.project);
    for (method, path, body) in [
        (
            "POST",
            states.clone(),
            json!({"expectedWorkflowVersion": version, "name": "Code Review",
                   "category": "IN_PROGRESS", "position": 9}),
        ),
        (
            "PATCH",
            format!("{states}/{state}"),
            json!({"expectedWorkflowVersion": version, "name": "Code Review"}),
        ),
    ] {
        let reply = rest(&flow.env, method, &path, &member, None, Some(body)).await;
        assert_eq!(reply.status, 403, "{method}: {}", reply.body);
        assert_ne!(reply.body["code"], "state_name_taken");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mcp_refuses_with_the_same_code_and_a_retry_gets_the_first_answer(pool: PgPool) {
    let flow = Workflow::new(pool).await;
    let token = token_for(
        &flow.env,
        &flow.env.owner_cookie,
        "workspace:read project:read project:write project:manage",
    )
    .await;
    let version = flow.version().await;
    let call = |name: &str, version: i64, key: &str| {
        let arguments = json!({"projectId": flow.project, "expectedWorkflowVersion": version,
            "name": name, "category": "IN_PROGRESS", "position": 9, "idempotencyKey": key});
        modern_call(&flow.env.app, &token, "workflow_state_create", arguments)
    };
    let first = call("Review", version, "a").await;
    assert_eq!(first.body["result"]["isError"], false, "{}", first.body);
    // A second request that read the same workflow loses on the version, so only one state is made.
    let second = call("Review", version, "b").await;
    assert_eq!(
        error_code(&second),
        "workflow_version_conflict",
        "{}",
        second.body
    );
    let second = call("review", flow.version().await, "b").await;
    assert_eq!(error_code(&second), "state_name_taken", "{}", second.body);
    let again = call("Review", version, "a").await;
    assert_eq!(
        again.body["result"]["structuredContent"],
        first.body["result"]["structuredContent"]
    );
}
