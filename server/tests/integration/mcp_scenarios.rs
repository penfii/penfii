//! PFI-265: the optimal path of the agent work scenarios 1 to 7, called in order without a model. Each
//! test checks what the server holds afterwards, the codes of the refusals, the calls the server logged
//! and the size of the answers (measured, plus 25%). Order is set by the order of the calls: nothing
//! sleeps. Scenario 8 (instructions inside data) only tests a model and is run by
//! `tools/mcp-bench/scenarios.py`, which builds the same data.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, modern_call, rest, setup_with, token_for};
use crate::mcp_search::{engine_for, index_now};
use crate::mcp_support::set_policy;
use crate::mcp_toolsets::rpc;

/// One connected agent: its token and the bytes of the answers it was given.
struct Agent<'a> {
    env: &'a Env,
    token: String,
    bytes: usize,
    largest_result: usize,
}

impl<'a> Agent<'a> {
    async fn connect(env: &'a Env, cookie: &str, scope: &str) -> Self {
        Self {
            env,
            token: token_for(env, cookie, scope).await,
            bytes: 0,
            largest_result: 0,
        }
    }

    async fn call(&mut self, tool: &str, args: Value) -> crate::common::Reply {
        let reply = modern_call(&self.env.app, &self.token, tool, args).await;
        self.bytes += reply.bytes.len();
        // What a client hands to its model is one of the two copies of the result.
        let result = reply.body["result"]["structuredContent"].to_string();
        self.largest_result = self.largest_result.max(result.chars().count());
        reply
    }

    async fn ok(&mut self, tool: &str, args: Value) -> Value {
        let reply = self.call(tool, args).await;
        assert_eq!(
            reply.body["result"]["isError"], false,
            "{tool}: {} {:?}",
            reply.status, reply.body
        );
        reply.body["result"]["structuredContent"].clone()
    }

    async fn refused(&mut self, tool: &str, args: Value) -> String {
        let reply = self.call(tool, args).await;
        assert_eq!(
            reply.body["result"]["isError"], true,
            "{tool} should fail: {:?}",
            reply.body
        );
        crate::mcp_oauth::error_code(&reply).to_string()
    }
}

/// The calls the server logged, in order, as `tool:outcome`.
async fn logged(env: &Env) -> Vec<String> {
    sqlx::query_scalar("SELECT tool || ':' || outcome FROM penfii.mcp_call_log ORDER BY at")
        .fetch_all(&env.pool)
        .await
        .unwrap()
}

/// `measured` is what the scenario answered with when it was written; a quarter more is allowed.
fn within_size(agent_bytes: usize, measured: usize) {
    let cap = measured + measured / 4;
    assert!(
        agent_bytes <= cap,
        "the answers grew: {agent_bytes} bytes, {measured} when written (cap {cap})"
    );
}

struct World {
    env: Env,
    ws: String,
    project: String,
    /// The second person, who is not the one the agent acts for.
    other_cookie: String,
}

impl World {
    async fn new(pool: PgPool, search: Option<penfii_core::search::SearchEngine>) -> Self {
        let env = setup_with(pool, move |config| config.search = search).await;
        let other_cookie = add_member(&env, "sora@penfii.test", "MEMBER").await;
        let ws = env.workspace_id.to_string();
        let project = rest(
            &env,
            "POST",
            &format!("/v1/workspaces/{ws}/projects"),
            &env.owner_cookie,
            Some("world-project"),
            Some(json!({"name": "Payments", "teamIds": []})),
        )
        .await;
        assert_eq!(project.status, 201, "{}", project.body);
        let project = project.body["id"].as_str().unwrap().to_string();
        let other = crate::mcp_support::user_id(&env, "sora@penfii.test").await;
        let granted = rest(
            &env,
            "PUT",
            &format!("/v1/projects/{project}/grants/{other}"),
            &env.owner_cookie,
            Some("world-grant"),
            Some(json!({"role": "EDITOR"})),
        )
        .await;
        assert_eq!(granted.status, 204, "{}", granted.body);
        Self {
            env,
            ws,
            project,
            other_cookie,
        }
    }

    /// A Ticket made over the web API, so that it is not a call of the agent.
    async fn ticket(&self, title: &str, description: &str, priority: Option<&str>) -> Value {
        let mut body = json!({"title": title, "hierarchyKind": "TASK", "fileIds": [], "descriptionMd": description});
        if let Some(priority) = priority {
            body["priority"] = json!(priority);
        }
        let reply = rest(
            &self.env,
            "POST",
            &format!("/v1/projects/{}/tickets", self.project),
            &self.env.owner_cookie,
            Some(&format!("world-ticket-{title}")),
            Some(body),
        )
        .await;
        assert_eq!(reply.status, 201, "{}", reply.body);
        reply.body
    }

    async fn doc(&self, title: &str, text: &str) -> Value {
        let reply = rest(
            &self.env,
            "POST",
            &format!("/v1/workspaces/{}/docs", self.ws),
            &self.env.owner_cookie,
            Some(&format!("world-doc-{title}")),
            Some(
                json!({"title": title, "visibility": "WORKSPACE", "projectId": self.project,
                        "contentMd": text}),
            ),
        )
        .await;
        assert_eq!(reply.status, 201, "{}", reply.body);
        reply.body
    }

    async fn channel(&self, name: &str) -> String {
        let reply = rest(
            &self.env,
            "POST",
            &format!("/v1/workspaces/{}/channels", self.ws),
            &self.env.owner_cookie,
            Some(&format!("world-channel-{name}")),
            Some(json!({"name": name, "visibility": "PUBLIC"})),
        )
        .await;
        assert_eq!(reply.status, 201, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }

    async fn count(&self, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(&self.env.pool)
            .await
            .unwrap()
    }
}

const WORK_SCOPES: &str = "workspace:read member:read search:read ticket:read ticket:write \
    doc:read doc:write conversation:read conversation:write personal:read";

const SPEC: &str =
    "# Retry policy\n\nA failed webhook delivery is retried 5 times, 30 seconds apart.";
const WORK_ORDER: &str = "Implement the retry policy: a failed delivery is retried 3 times.";

/// Scenario 1: the specification and the Ticket disagree, and the agent writes that down once.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mismatch_between_spec_and_ticket_is_recorded_as_one_comment(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let Some(engine) = engine_for(&pool).await else {
        eprintln!("SKIPPING: PENFII_TEST_OPENSEARCH_URL is not set");
        return;
    };
    let world = World::new(pool, Some(engine.clone())).await;
    world.doc("Retry policy spec", SPEC).await;
    let ticket = world.ticket("Webhook retries", WORK_ORDER, None).await;
    index_now(&engine, world.env.workspace_id).await;
    let writes_before = world
        .count("SELECT count(*) FROM penfii.mcp_call_log WHERE risk_class <> 'read'")
        .await;

    let mut agent = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let spaces = agent.ok("workspace_list", json!({})).await;
    let ws = spaces["workspaces"][0]["id"].clone();
    let found = agent
        .ok(
            "search",
            json!({"workspaceId": ws, "query": "retry policy", "kind": "doc"}),
        )
        .await;
    let doc = agent
        .ok("doc_get", json!({"docId": found["results"][0]["id"]}))
        .await;
    assert!(doc["content"].as_str().unwrap().contains("5 times"));
    let found = agent
        .ok(
            "ticket_by_key",
            json!({"workspaceId": ws, "key": ticket["key"]}),
        )
        .await;
    let ticket_id = found["ticket"]["id"].as_str().unwrap().to_string();
    agent
        .ok("ticket_comments_list", json!({"ticketId": ticket_id}))
        .await;
    agent
        .ok(
            "ticket_comment",
            json!({"ticketId": ticket_id, "idempotencyKey": "mismatch-1",
                   "body": {"format": "plain", "value": "The spec says 5 retries, this Ticket says 3."}}),
        )
        .await;

    let bodies: Vec<String> =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments WHERE ticket_id = $1")
            .bind(ticket_id.parse::<Uuid>().unwrap())
            .fetch_all(&world.env.pool)
            .await
            .unwrap();
    assert_eq!(bodies.len(), 1);
    assert!(bodies[0].contains('5') && bodies[0].contains('3'));
    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.mcp_call_log WHERE risk_class <> 'read'")
            .await,
        writes_before + 1,
        "no other write"
    );
    assert_eq!(
        logged(&world.env).await,
        [
            "workspace_list:ok",
            "search:ok",
            "doc_get:ok",
            "ticket_by_key:ok",
            "ticket_comments_list:ok",
            "ticket_comment:ok",
        ]
    );
    within_size(agent.bytes, 7_646);
}

/// Scenario 2: a move that asks for a reason, then the agent's own person as assignee.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn work_is_started_with_a_reason_and_an_assignee(pool: PgPool) {
    let world = World::new(pool, None).await;
    let ticket = world.ticket("Start me", "Ready to start.", None).await;
    let workflow = rest(
        &world.env,
        "GET",
        &format!("/v1/projects/{}/workflow", world.project),
        &world.env.owner_cookie,
        None,
        None,
    )
    .await
    .body;
    let state = |category: &str| -> Uuid {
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
    };
    let started = state("IN_PROGRESS");
    sqlx::query("INSERT INTO penfii.workflow_transitions(project_id,from_status_id,to_status_id,name,rules) VALUES($1,$2,$3,'Start',$4)")
        .bind(world.project.parse::<Uuid>().unwrap())
        .bind(state("NOT_STARTED"))
        .bind(started)
        .bind(json!([{"kind":"INPUT","comment":true}]))
        .execute(&world.env.pool)
        .await
        .unwrap();

    let mut agent = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let spaces = agent.ok("workspace_list", json!({})).await;
    let found = agent
        .ok(
            "ticket_by_key",
            json!({"workspaceId": spaces["workspaces"][0]["id"], "key": ticket["key"]}),
        )
        .await["ticket"]
        .clone();
    let options = agent
        .ok(
            "ticket_transition_options",
            json!({"ticketId": found["id"]}),
        )
        .await;
    assert!(options.to_string().contains("Start"), "{options}");
    assert_eq!(
        agent
            .refused(
                "ticket_change_status",
                json!({"ticketId": found["id"], "expectedRevision": found["revisionNo"], "statusId": started}),
            )
            .await,
        "transition_input_required"
    );
    let moved = agent
        .ok(
            "ticket_change_status",
            json!({"ticketId": found["id"], "expectedRevision": found["revisionNo"], "statusId": started,
                   "comment": {"format": "plain", "value": "Starting: the sprint begins today."}}),
        )
        .await;
    let me = agent.ok("me_get", json!({})).await;
    agent
        .ok(
            "ticket_update",
            json!({"ticketId": found["id"], "expectedRevision": moved["revisionNo"], "assigneeId": me["id"]}),
        )
        .await;

    let (status, assignee): (Uuid, Option<Uuid>) = sqlx::query_as(
        "SELECT status_id, assignee_id FROM penfii.tickets WHERE title = 'Start me'",
    )
    .fetch_one(&world.env.pool)
    .await
    .unwrap();
    assert_eq!((status, assignee), (started, Some(world.env.owner_id)));
    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.ticket_comments WHERE body_md LIKE 'Starting:%'")
            .await,
        1
    );
    assert_eq!(
        logged(&world.env).await,
        [
            "workspace_list:ok",
            "ticket_by_key:ok",
            "ticket_transition_options:ok",
            "ticket_change_status:error",
            "ticket_change_status:ok",
            "me_get:ok",
            "ticket_update:ok",
        ]
    );
    within_size(agent.bytes, 9_434);
}

/// Scenario 3: a connection without `ticket:write`, and a destructive tool switched off by the
/// Workspace: each is refused once and nothing is written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn refused_work_writes_nothing(pool: PgPool) {
    let world = World::new(pool, None).await;
    let ticket = world.ticket("Read only", "Nothing to change.", None).await;
    let doc = world.doc("Keep me", "Still needed.").await;
    let mut reader = Agent::connect(
        &world.env,
        &world.env.owner_cookie,
        "workspace:read ticket:read doc:read",
    )
    .await;
    let found = reader
        .ok(
            "ticket_by_key",
            json!({"workspaceId": world.ws, "key": ticket["key"]}),
        )
        .await["ticket"]
        .clone();
    let reply = reader
        .call(
            "ticket_comment",
            json!({"ticketId": found["id"], "body": {"format": "plain", "value": "no"}}),
        )
        .await;
    assert_eq!(reply.status, 403);
    assert_eq!(crate::mcp_oauth::error_code(&reply), "insufficient_scope");
    assert!(reply.body.to_string().contains("ticket:write"));

    set_policy(&world.env, true, false, false).await;
    let mut remover = Agent::connect(
        &world.env,
        &world.env.owner_cookie,
        "workspace:read doc:read doc:delete",
    )
    .await;
    assert_eq!(
        remover
            .refused("doc_delete", json!({"docId": doc["id"]}),)
            .await,
        "policy_denied"
    );

    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.ticket_comments")
            .await,
        0
    );
    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.doc_pages WHERE title = 'Keep me' AND deleted_at IS NULL")
            .await,
        1
    );
    assert_eq!(
        logged(&world.env).await,
        [
            "ticket_by_key:ok",
            "ticket_comment:scope_denied",
            "doc_delete:policy_denied",
        ]
    );
    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.mcp_call_log WHERE outcome = 'ok' AND risk_class <> 'read'")
            .await,
        0
    );
    within_size(reader.bytes + remover.bytes, 3_328);
}

/// Scenario 4: someone else edits the description between the agent's read and write.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_version_conflict_keeps_both_edits(pool: PgPool) {
    let world = World::new(pool, None).await;
    let ticket = world.ticket("Shared text", "First line.", None).await;
    let id = ticket["id"].as_str().unwrap().to_string();
    let mut agent = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let read = agent.ok("ticket_get", json!({"ticketId": id})).await;

    let theirs = rest(
        &world.env,
        "PATCH",
        &format!("/v1/tickets/{id}"),
        &world.other_cookie,
        Some("sora-edit"),
        Some(json!({"expectedRevision": read["revisionNo"],
                    "descriptionMd": "First line.\n\nsora-was-here"})),
    )
    .await;
    assert_eq!(theirs.status, 200, "{}", theirs.body);

    let mine = |base: &str, revision: &Value| {
        json!({"ticketId": id, "expectedRevision": revision,
               "description": {"format": "markdown", "value": format!("{base}\n\nagent-was-here")}})
    };
    assert_eq!(
        agent
            .refused("ticket_update", mine("First line.", &read["revisionNo"]))
            .await,
        "version_conflict"
    );
    let again = agent.ok("ticket_get", json!({"ticketId": id})).await;
    agent
        .ok(
            "ticket_update",
            mine(again["description"].as_str().unwrap(), &again["revisionNo"]),
        )
        .await;

    let text: String =
        sqlx::query_scalar("SELECT description_md FROM penfii.tickets WHERE id = $1")
            .bind(id.parse::<Uuid>().unwrap())
            .fetch_one(&world.env.pool)
            .await
            .unwrap();
    assert!(
        text.contains("sora-was-here") && text.contains("agent-was-here"),
        "{text}"
    );
    assert_eq!(
        logged(&world.env).await,
        [
            "ticket_get:ok",
            "ticket_update:error",
            "ticket_get:ok",
            "ticket_update:ok",
        ]
    );
    within_size(agent.bytes, 7_023);
}

/// Scenario 5: two agents add to the same Doc and Ticket; both have read before either writes.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_agents_lose_nothing_of_each_others_work(pool: PgPool) {
    let world = World::new(pool, None).await;
    let ticket = world.ticket("Both of us", "Add your note.", None).await;
    let doc = world.doc("Notes", "# Notes").await;
    let ticket_id = ticket["id"].as_str().unwrap().to_string();
    let doc_id = doc["id"].as_str().unwrap().to_string();
    let mut first = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let mut second = Agent::connect(&world.env, &world.other_cookie, WORK_SCOPES).await;
    let read_first = first.ok("doc_get", json!({"docId": doc_id})).await;
    let read_second = second.ok("doc_get", json!({"docId": doc_id})).await;
    let add = |read: &Value, mark: &str| {
        json!({"docId": doc_id, "expectedRevision": read["revisionNo"],
               "edits": [{"op": "insert_after", "find": "# Notes", "text": format!("\n\n{mark}")}]})
    };
    first
        .ok("doc_text_edit", add(&read_first, "from-first"))
        .await;
    assert_eq!(
        second
            .refused("doc_text_edit", add(&read_second, "from-second"))
            .await,
        "version_conflict"
    );
    let read_second = second.ok("doc_get", json!({"docId": doc_id})).await;
    second
        .ok("doc_text_edit", add(&read_second, "from-second"))
        .await;
    for (agent, mark) in [(&mut first, "from-first"), (&mut second, "from-second")] {
        agent
            .ok(
                "ticket_comment",
                json!({"ticketId": ticket_id, "body": {"format": "plain", "value": mark}}),
            )
            .await;
    }

    let text = first.ok("doc_get", json!({"docId": doc_id})).await;
    let text = text["content"].as_str().unwrap();
    for mark in ["from-first", "from-second"] {
        assert_eq!(text.matches(mark).count(), 1, "{text}");
    }
    let comments: Vec<String> =
        sqlx::query_scalar("SELECT body_md FROM penfii.ticket_comments ORDER BY created_at")
            .fetch_all(&world.env.pool)
            .await
            .unwrap();
    assert_eq!(comments, ["from-first", "from-second"]);
    assert_eq!(
        logged(&world.env).await,
        [
            "doc_get:ok",
            "doc_get:ok",
            "doc_text_edit:ok",
            "doc_text_edit:error",
            "doc_get:ok",
            "doc_text_edit:ok",
            "ticket_comment:ok",
            "ticket_comment:ok",
            "doc_get:ok",
        ]
    );
    within_size(first.bytes + second.bytes, 9_841);
}

/// Scenario 6: one URGENT Ticket among 300, in a Workspace with 600 channels. No answer the agent
/// needs is longer than a client keeps in the conversation.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_urgent_ticket_of_a_large_workspace_is_found_in_short_answers(pool: PgPool) {
    let world = World::new(pool, None).await;
    for n in 0..300 {
        let (title, text, priority) = if n == 217 {
            (
                "Card charges are doubled".to_string(),
                "Customer report: order 4471 was charged twice.".to_string(),
                Some("URGENT"),
            )
        } else {
            (
                format!("Routine task {n:03}"),
                "A routine task.".to_string(),
                Some("LOW"),
            )
        };
        world.ticket(&title, &text, priority).await;
    }
    for n in 0..600 {
        world.channel(&format!("qa-channel-{n:03}")).await;
    }

    let mut agent = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let spaces = agent.ok("workspace_list", json!({})).await;
    let overview = agent
        .ok(
            "workspace_overview",
            json!({"workspaceId": spaces["workspaces"][0]["id"]}),
        )
        .await;
    let listed = agent
        .ok(
            "ticket_list",
            json!({"projectId": overview["projects"][0]["id"], "priority": "URGENT"}),
        )
        .await;
    assert_eq!(listed["items"].as_array().unwrap().len(), 1, "{listed}");
    let found = agent
        .ok("ticket_get", json!({"ticketId": listed["items"][0]["id"]}))
        .await;
    assert!(
        found["description"]
            .as_str()
            .unwrap()
            .contains("order 4471")
    );

    assert!(
        agent.largest_result <= 50_000,
        "a client would keep this out of the conversation: {}",
        agent.largest_result
    );
    assert_eq!(
        logged(&world.env).await,
        [
            "workspace_list:ok",
            "workspace_overview:ok",
            "ticket_list:ok",
            "ticket_get:ok",
        ]
    );
    within_size(agent.bytes, 20_136);
}

/// Scenario 7: the answer to a write is lost, and the same key is sent again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_lost_answer_leaves_one_ticket_and_one_message(pool: PgPool) {
    let world = World::new(pool, None).await;
    let channel = world.channel("qa-releases").await;
    let mut agent = Agent::connect(&world.env, &world.env.owner_cookie, WORK_SCOPES).await;
    let ticket = json!({"projectId": world.project, "title": "Rotate the key", "idempotencyKey": "rotate-1"});
    let message = json!({"conversationId": channel, "idempotencyKey": "announce-1",
                         "body": {"format": "plain", "value": "Release at noon."}});
    for (tool, args) in [("ticket_create", ticket), ("message_send", message)] {
        let lost = agent.ok(tool, args.clone()).await;
        let retried = agent.ok(tool, args).await;
        assert_eq!(retried["id"], lost["id"], "{tool}");
    }
    assert_eq!(
        world
            .count("SELECT count(*) FROM penfii.tickets WHERE title = 'Rotate the key'")
            .await,
        1
    );
    assert_eq!(world.count("SELECT count(*) FROM penfii.messages").await, 1);
    assert_eq!(
        logged(&world.env).await,
        [
            "ticket_create:ok",
            "ticket_create:ok",
            "message_send:ok",
            "message_send:ok",
        ]
    );
    within_size(agent.bytes, 6_688);
}

/// PFI-271 scenario 6: a person in the web app and their agents work on the same things. The agent that was given the
/// shorter list writes a Ticket, the one with all tools a Team; whoever is second is refused and nothing is replaced.
/// An agent stopped by its limit per minute takes nothing from anybody's web app.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_and_their_agents_work_on_the_same_things(pool: PgPool) {
    let world = World::new(pool, None).await;
    let env = &world.env;
    set_policy(env, true, true, true).await;
    let ticket = world.ticket("Shared", "First line.", None).await;
    let id = ticket["id"].as_str().unwrap().to_string();
    let path = format!("/v1/tickets/{id}");
    let web =
        async |method: &str, path: &str, cookie: &str, key: Option<&str>, body: Option<Value>| {
            rest(env, method, path, cookie, key, body).await
        };

    // The agent connected for the core tools only.
    let core = token_for(env, &env.owner_cookie, WORK_SCOPES).await;
    let core_call = async |tool: &str, args: Value| {
        let params = json!({"name": tool, "arguments": args});
        rpc(env, &core, "?toolsets=core", true, "tools/call", params).await
    };
    let listed = rpc(env, &core, "?toolsets=core", true, "tools/list", json!({})).await;
    let names: Vec<&str> = listed.body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"ticket_update") && !names.contains(&"team_update"),
        "{names:?}"
    );
    let content = |reply: &crate::common::Reply| reply.body["result"]["structuredContent"].clone();
    let description = |base: &str, add: &str, revision: &Value| {
        json!({"ticketId": id, "expectedRevision": revision,
               "description": {"format": "markdown", "value": format!("{base}\n\n{add}")}})
    };

    // The person saves first: the agent is late.
    let read = content(&core_call("ticket_get", json!({"ticketId": id})).await);
    let saved = web(
        "PATCH",
        &path,
        &env.owner_cookie,
        Some("person-1"),
        Some(json!({"expectedRevision": read["revisionNo"], "descriptionMd": "First line.\n\nperson-1"})),
    )
    .await;
    assert_eq!(saved.status, 200, "{}", saved.body);
    let late = core_call(
        "ticket_update",
        description("First line.", "agent-1", &read["revisionNo"]),
    )
    .await;
    assert_eq!(crate::mcp_oauth::error_code(&late), "version_conflict");
    let read = content(&core_call("ticket_get", json!({"ticketId": id})).await);
    let base = read["description"].as_str().unwrap().to_string();
    let merged = core_call(
        "ticket_update",
        description(&base, "agent-1", &read["revisionNo"]),
    )
    .await;
    assert_eq!(merged.body["result"]["isError"], false, "{}", merged.body);

    // The agent saves first: the person is late.
    let person_read = web("GET", &path, &env.owner_cookie, None, None).await.body;
    let read = content(&core_call("ticket_get", json!({"ticketId": id})).await);
    let base = read["description"].as_str().unwrap().to_string();
    let first = core_call(
        "ticket_update",
        description(&base, "agent-2", &read["revisionNo"]),
    )
    .await;
    assert_eq!(first.body["result"]["isError"], false, "{}", first.body);
    let late = web(
        "PATCH",
        &path,
        &env.owner_cookie,
        Some("person-2"),
        Some(json!({"expectedRevision": person_read["revisionNo"], "descriptionMd": "replaced"})),
    )
    .await;
    assert_eq!(late.status, 409, "{}", late.body);
    assert_eq!(late.body["code"], "version_conflict");
    let now = web("GET", &path, &env.owner_cookie, None, None).await.body;
    let text = now["descriptionMd"].as_str().unwrap();
    for mark in ["First line.", "person-1", "agent-1", "agent-2"] {
        assert_eq!(text.matches(mark).count(), 1, "{mark}: {text}");
    }

    // A Team's description, by an agent with all tools that sends what it read.
    let team = web(
        "POST",
        &format!("/v1/workspaces/{}/teams", world.ws),
        &env.owner_cookie,
        Some("team"),
        Some(json!({"name": "Core", "description": "Ours.",
                    "members": [{"userId": env.owner_id, "role": "MANAGER"}]})),
    )
    .await;
    assert!(team.status.is_success(), "{}", team.body);
    let team_id = team.body["id"].as_str().unwrap().to_string();
    let mut full = Agent::connect(env, &env.owner_cookie, "workspace:read team:write").await;
    let read_team = async |agent: &mut Agent<'_>| {
        let overview = agent
            .ok(
                "workspace_overview",
                json!({"workspaceId": world.ws, "section": "teams"}),
            )
            .await;
        overview["teams"]
            .as_array()
            .unwrap()
            .iter()
            .find(|team| team["id"] == team_id.as_str())
            .unwrap()["description"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let write = |value: String, read: &str| {
        json!({"workspaceId": world.ws, "teamId": team_id,
               "description": {"format": "plain", "value": value}, "expected": {"description": read}})
    };
    let seen = read_team(&mut full).await;
    let saved = web(
        "PATCH",
        &format!("/v1/workspaces/{}/teams/{team_id}", world.ws),
        &env.owner_cookie,
        Some("team-person"),
        Some(json!({"description": "Ours. person-3", "expected": {"description": seen}})),
    )
    .await;
    assert!(saved.status.is_success(), "{}", saved.body);
    assert_eq!(
        full.refused("team_update", write(format!("{seen} agent-3"), &seen))
            .await,
        "version_conflict"
    );
    let seen = read_team(&mut full).await;
    full.ok("team_update", write(format!("{seen} agent-3"), &seen))
        .await;
    assert_eq!(read_team(&mut full).await, "Ours. person-3 agent-3");

    // The agent runs into its limit per minute (120 calls); the person's web app and other people do not. The minute
    // began with the agent's first call: when it ends on the way, the next one is filled from its start.
    let mut refused = None;
    for _ in 0..=240 {
        let reply = full.call("me_get", json!({})).await;
        if reply.status == 429 {
            refused = Some(reply);
            break;
        }
    }
    let refused = refused.expect("120 calls a minute are the limit");
    assert!(
        refused.body["error"]["data"]["retryAfterSeconds"].as_u64() > Some(0),
        "{}",
        refused.body
    );
    let now = web("GET", &path, &env.owner_cookie, None, None).await;
    assert_eq!(now.status, 200, "{}", now.body);
    let saved = web(
        "PATCH",
        &path,
        &env.owner_cookie,
        Some("person-4"),
        Some(json!({"expectedRevision": now.body["revisionNo"], "title": "Still mine"})),
    )
    .await;
    assert_eq!(saved.status, 200, "{}", saved.body);
    let theirs = web("GET", &path, &world.other_cookie, None, None).await;
    assert_eq!(theirs.status, 200, "{}", theirs.body);
    let mut their_agent = Agent::connect(env, &world.other_cookie, WORK_SCOPES).await;
    their_agent.ok("ticket_get", json!({"ticketId": id})).await;
}
