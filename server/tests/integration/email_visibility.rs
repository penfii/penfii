//! Who is shown whose e-mail address (PFI-234): the people of a Workspace are told apart by it, and every member may
//! read it where the Workspace's people are listed. Nowhere else. Every read route of the contract (GET, and the POSTs that
//! only read) and every MCP read tool is called as an ordinary member; an answer that starts to carry another person's address fails here.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::contract;
use crate::mcp_oauth::{Env, add_member, modern_call, modern_list, rest, setup, token_for};

/// The addresses that are looked for: a colleague and a colleague who has left.
const MARKED: [&str; 2] = ["zzmarked@penfii.test", "zzgone@penfii.test"];

/// The answers an ordinary member may see another member's address in. The documents name these (docs/api.md).
const REST_WITH_ADDRESSES: &[&str] = &[
    "/v1/workspaces/{id}/organizations/{organization_id}",
    "/v1/workspaces/{id}/people",
    "/v1/workspaces/{id}/search",
    "/v1/workspaces/{id}/teams/{team_id}/members",
];
const TOOLS_WITH_ADDRESSES: &[&str] = &[
    "member_directory",
    "member_search",
    "search",
    "team_members",
];

/// Read routes this test gets no answer from: what an ordinary member may not read, what is not JSON over HTTP, and
/// what needs something the test does not set up. A new route is either answered or added here with its reason.
const UNANSWERED_ROUTES: &[&str] = &[
    // Managers, administrators and auditors only.
    "/v1/automation/rules/{id} 403",
    "/v1/automation/rules/{id}/reapproval 403",
    "/v1/automation/rules/{id}/runs 403",
    "/v1/automation/rules/{id}/versions 403",
    "/v1/channels/{id}/webhooks 403",
    "/v1/docs/{id}/delete-preview 403",
    "/v1/milestones/{id}/delete-preview 403",
    "/v1/projects/{id}/permissions 403",
    "/v1/projects/{id}/private-channels 403",
    "/v1/projects/{id}/teams/{team_id}/members 403",
    "/v1/projects/{id}/trash 403",
    "/v1/sprints/{id}/close-preview 403",
    "/v1/sprints/{id}/delete-preview 403",
    "/v1/workspaces/{id}/audit 403",
    "/v1/workspaces/{id}/automation/owner-candidates 403",
    "/v1/workspaces/{id}/channels-without-manager 403",
    "/v1/workspaces/{id}/docs-without-manager 403",
    "/v1/workspaces/{id}/invitations 403",
    "/v1/workspaces/{id}/members 403",
    "/v1/workspaces/{id}/members/{user_id}/offboarding-impact 403",
    "/v1/workspaces/{id}/projects-without-admin 403",
    "/v1/workspaces/{id}/storage 403",
    // Only for what is archived or in the trash, which is its manager's to see.
    "/v1/channels/{id}/purge-impact 404",
    "/v1/projects/{id}/purge-impact 404",
    "/v1/docs/{id}/purge-preview 409",
    "/v1/docs/{id}/restore-places 409",
    // Nothing made for it: no run, guide, consent request or one-time address; history is the author's.
    "/v1/automation/runs/{id} 404",
    "/v1/projects/{id}/join-guide 404",
    "/v1/oauth/requests/{id} 404",
    "/v1/transfers/{secret} 404",
    "/v1/messages/{id}/history 404",
    // File bytes (no object storage here).
    "/v1/attachments/{id}/content 404",
    "/v1/files/{id}/content 404",
    "/v1/users/{id}/avatar 409",
    // Not a JSON read: sockets, the MCP endpoint and the sign-in redirects.
    "/mcp 405",
    "/oauth/authorize 400",
    "/v1/auth/{provider}/callback 303",
    "/v1/ws 400",
    "/v1/ws/docs/{id} 400",
    "/v1/ws/projects/{id} 400",
    "/v1/ws/user 400",
];
const UNANSWERED_TOOLS: &[&str] = &[
    // Managers, administrators and auditors only.
    "audit_list forbidden",
    "automation_owner_candidates forbidden",
    "automation_rule_get forbidden",
    "automation_rule_preview forbidden",
    "automation_rule_reapproval_get forbidden",
    "automation_rule_runs forbidden",
    "automation_rule_validate forbidden",
    "automation_rule_versions forbidden",
    "invitation_list forbidden",
    "member_list forbidden",
    "member_offboarding_impact forbidden",
    "milestone_delete_preview forbidden",
    "project_permissions_get forbidden",
    "project_private_channels_list forbidden",
    "project_team_members_list forbidden",
    "recovery_channels_without_manager forbidden",
    "recovery_docs_without_manager forbidden",
    "recovery_projects_without_admin forbidden",
    "sprint_close_preview forbidden",
    "sprint_delete_preview forbidden",
    "trash_list forbidden",
    "webhook_list forbidden",
    "workspace_storage forbidden",
    // Nothing made for it, or file bytes (see the routes above).
    "attachment_download not_found",
    "automation_run_get not_found",
    "doc_restore_places not_trashed",
    "file_download not_found",
    "file_download_link not_found",
    "file_status not_found",
    "message_history not_found",
    "project_join_guide not_found",
];

/// The POST routes that only read, each with what it is asked. A new one is added here.
const POST_READS: &[&str] = &[
    "/v1/automation/rules/{id}/preview",
    "/v1/automation/rules/{id}/validate",
    "/v1/docs/{id}/move-preview",
    "/v1/invitations/preview",
    "/v1/projects/{id}/workflow/validate",
    "/v1/workspaces/{id}/references/resolve",
];
const UNANSWERED_POST_READS: &[&str] = &[
    // Managers only.
    "/v1/automation/rules/{id}/preview 403",
    "/v1/automation/rules/{id}/validate 403",
    "/v1/projects/{id}/workflow/validate 403",
    // Asked with a token that is no invitation's: a real one answers its holder with the address invited.
    "/v1/invitations/preview 404",
];

struct Seed {
    ids: Vec<(&'static str, String)>,
}

impl Seed {
    fn id(&self, name: &str) -> &str {
        &self.ids.iter().find(|(n, _)| *n == name).unwrap().1
    }

    /// The route with its parameters filled from what was made.
    fn path(&self, route: &str) -> String {
        let mut out = String::new();
        let mut before = "";
        for part in route.split('/').skip(1) {
            out.push('/');
            let name = match part {
                "{id}" => match before {
                    "workspaces" => "workspace",
                    "users" => "marked",
                    "rules" => "rule",
                    "runs" => "run",
                    "ticket-templates" => "ticketTemplate",
                    "projects" => "project",
                    "tickets" => "ticket",
                    "channels" | "conversations" => "channel",
                    "messages" => "message",
                    "docs" => "doc",
                    "sprints" => "sprint",
                    "milestones" => "milestone",
                    _ => "unknown",
                },
                "{rootId}" | "{message_id}" => "message",
                "{team_id}" => "team",
                "{user_id}" => "marked",
                "{organization_id}" => "workspace",
                "{templateId}" => "docTemplate",
                "{recordId}" => "docRecord",
                "{key}" => "ticketKey",
                "{revision_no}" | "{versionNo}" => "one",
                _ if part.starts_with('{') => "unknown",
                _ => "",
            };
            out.push_str(if name.is_empty() { part } else { self.id(name) });
            before = part;
        }
        out.push_str(&match route {
            r if r.ends_with("/search") || r.ends_with("/references/candidates") => "?q=zz".into(),
            "/v1/drafts" | "/v1/drafts/kept" => format!(
                "?contextKind=CHANNEL_COMPOSE&contextId={}",
                self.id("channel")
            ),
            "/v1/workspaces/{id}/views" => "?targetKind=WORKSPACE".into(),
            "/v1/workspaces/{id}/work" => "?scope=WORKSPACE".into(),
            "/v1/projects/{id}/board/cards" => format!("?ids={}", self.id("ticket")),
            "/v1/docs/{id}/ticket-source" => format!("?projectId={}", self.id("project")),
            "/v1/workspaces/{id}/recent-visits/retention-preview" => "?days=30".into(),
            _ => String::new(),
        });
        out
    }
}

fn marked_in(text: &str) -> bool {
    MARKED.iter().any(|address| text.contains(address))
}

async fn made(env: &Env, cookie: &str, method: &str, path: &str, body: Value) -> Value {
    let key = uuid::Uuid::new_v4().to_string();
    let reply = rest(env, method, path, cookie, Some(&key), Some(body)).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

fn text(value: &Value, field: &str) -> String {
    value[field]
        .as_str()
        .unwrap_or_else(|| panic!("no {field} in {value}"))
        .to_string()
}

/// A Workspace in which the marked people are named wherever a person can be: the owner and the colleague make
/// everything, and the viewer takes part in all of it.
async fn seed(env: &Env) -> (Seed, String) {
    let viewer = add_member(env, "viewer@penfii.test", "MEMBER").await;
    let marked = add_member(env, MARKED[0], "MEMBER").await;
    add_member(env, MARKED[1], "MEMBER").await;
    let user = async |cookie: &str| {
        text(
            &rest(env, "GET", "/v1/me", cookie, None, None).await.body,
            "id",
        )
    };
    let viewer_id = user(&viewer).await;
    let marked_id = user(&marked).await;
    let gone_id: uuid::Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
            .bind(MARKED[1])
            .fetch_one(&env.pool)
            .await
            .unwrap();
    let ws = env.workspace_id.to_string();
    let owner = env.owner_cookie.as_str();
    let at = |rest: &str| format!("/v1/workspaces/{ws}/{rest}");

    let department = made(
        env,
        owner,
        "POST",
        &at("departments"),
        json!({"name": "zz department"}),
    )
    .await;
    let members = [&viewer_id, &marked_id, &gone_id.to_string()].map(
        |id| json!({"userId": id, "role": if id == &marked_id { "MANAGER" } else { "MEMBER" }}),
    );
    let team = made(
        env,
        owner,
        "POST",
        &at("teams"),
        json!({"name": "zz team", "members": members}),
    )
    .await;
    let team_id = text(&team, "id");
    made(
        env,
        owner,
        "PUT",
        &at(&format!("teams/{team_id}/department")),
        json!({"departmentId": department["id"]}),
    )
    .await;
    let project = made(
        env,
        owner,
        "POST",
        &at("projects"),
        json!({"name": "zz project", "ticketPrefix": "ZZ", "teamIds": [team_id]}),
    )
    .await;
    let project_id = text(&project, "id");
    made(
        env,
        owner,
        "PUT",
        &format!("/v1/projects/{project_id}/teams/{team_id}/participation"),
        json!({"role": "EDITOR"}),
    )
    .await;
    let channel = made(
        env,
        owner,
        "POST",
        &at("channels"),
        json!({"name": "zz-channel", "visibility": "PUBLIC"}),
    )
    .await;
    let channel_id = text(&channel, "id");
    for cookie in [&viewer, &marked] {
        made(
            env,
            cookie,
            "POST",
            &format!("/v1/channels/{channel_id}/join"),
            json!({}),
        )
        .await;
    }
    let messages = format!("/v1/conversations/{channel_id}/messages");
    let message = made(
        env,
        &marked,
        "POST",
        &messages,
        json!({"bodyMd": "zz hello"}),
    )
    .await;
    let message_id = text(&message, "id");
    let edited = json!({"bodyMd": "zz hello again", "expectedVersion": message["version"]});
    made(
        env,
        &marked,
        "PATCH",
        &format!("/v1/messages/{message_id}"),
        edited,
    )
    .await;
    made(
        env,
        &viewer,
        "POST",
        &messages,
        json!({"bodyMd": "zz reply", "threadRootId": message_id}),
    )
    .await;
    made(
        env,
        &viewer,
        "POST",
        &at("dms"),
        json!({"userIds": [viewer_id, marked_id]}),
    )
    .await;

    let tickets = format!("/v1/projects/{project_id}/tickets");
    let ticket = made(env, &marked, "POST", &tickets, json!({"title": "zz ticket", "hierarchyKind": "TASK", "assigneeId": marked_id, "requesterId": marked_id})).await;
    let ticket_id = text(&ticket, "id");
    made(
        env,
        &marked,
        "POST",
        &format!("/v1/tickets/{ticket_id}/comments"),
        json!({"bodyMd": "zz comment"}),
    )
    .await;
    let doc = made(
        env,
        &marked,
        "POST",
        &at("docs"),
        json!({"title": "zz doc", "visibility": "WORKSPACE", "contentMd": "zz"}),
    )
    .await;
    let doc_id = text(&doc, "id");
    made(
        env,
        &marked,
        "POST",
        &format!("/v1/docs/{doc_id}/comments"),
        json!({"bodyMd": "zz doc comment"}),
    )
    .await;
    made(
        env,
        &marked,
        "POST",
        &format!("/v1/docs/{doc_id}/versions"),
        json!({"expectedRevisionNo": 1}),
    )
    .await;
    // The second save is by another person: what the first one wrote becomes an automatic record.
    let content = format!("/v1/docs/{doc_id}/content");
    for (writer, revision) in [(&marked, 1), (&viewer, 2)] {
        let body = json!({"expectedRevisionNo": revision, "title": "zz doc", "contentMd": format!("zz {revision}")});
        made(env, writer, "PUT", &content, body).await;
    }
    let records = rest(
        env,
        "GET",
        &format!("/v1/docs/{doc_id}/records"),
        &viewer,
        None,
        None,
    )
    .await;
    let record = &records.body["items"][0];
    assert_eq!(record["writtenBy"], json!(marked_id), "{}", records.body);
    let record_id = text(record, "id");
    let doc_template = made(
        env,
        owner,
        "POST",
        &at("doc-templates"),
        json!({"name": "zz doc template", "fromDocId": doc_id}),
    )
    .await;
    let ticket_template = made(
        env,
        owner,
        "POST",
        &format!("/v1/projects/{project_id}/ticket-templates"),
        json!({"name": "zz template", "assigneeId": marked_id}),
    )
    .await;
    let sprint = made(
        env,
        owner,
        "POST",
        &format!("/v1/projects/{project_id}/sprints"),
        json!({"name": "zz sprint", "startsOn": "2026-10-01", "endsOn": "2026-10-14"}),
    )
    .await;
    let milestone = made(
        env,
        owner,
        "POST",
        &format!("/v1/projects/{project_id}/milestones"),
        json!({"name": "zz milestone"}),
    )
    .await;
    let definition = json!({"schema": 1, "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed"},
        "branches": [{"name": "note", "actions": [{"kind": "comment", "params": {"text": "moved"}}]}],
        "scope": {"projectIds": [project_id], "channelIds": []}});
    let rule = made(env, owner, "POST", "/v1/automation/rules", json!({"workspaceId": ws, "scopeKind": "PROJECT", "projectId": project_id, "name": "zz rule", "definition": definition})).await;
    for (kind, target) in [("TICKET", &ticket_id), ("DOC", &doc_id)] {
        made(
            env,
            &viewer,
            "PUT",
            &at("favorites"),
            json!({"kind": kind, "targetId": target}),
        )
        .await;
    }
    made(
        env,
        &viewer,
        "POST",
        &at("later"),
        json!({"kind": "MESSAGE", "targetId": message_id}),
    )
    .await;

    let ids = vec![
        ("workspace", ws.clone()),
        ("marked", marked_id),
        ("team", team_id),
        ("department", text(&department, "id")),
        ("project", project_id),
        ("channel", channel_id),
        ("message", message_id),
        ("ticket", ticket_id),
        ("ticketKey", text(&ticket, "key")),
        ("doc", doc_id),
        ("docRecord", record_id),
        ("docTemplate", text(&doc_template, "id")),
        ("ticketTemplate", text(&ticket_template, "id")),
        ("sprint", text(&sprint, "id")),
        ("milestone", text(&milestone, "id")),
        ("rule", text(&rule, "id")),
        ("run", uuid::Uuid::new_v4().to_string()),
        ("one", "1".to_string()),
        ("unknown", uuid::Uuid::new_v4().to_string()),
    ];
    // The colleague who has left stays in the lists of people.
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE user_id = $1 AND workspace_id = $2")
        .bind(gone_id)
        .bind(env.workspace_id)
        .execute(&env.pool)
        .await
        .unwrap();
    (Seed { ids }, viewer)
}

fn check(what: &str, found: &BTreeSet<String>, listed: &[&str]) {
    let listed: BTreeSet<String> = listed.iter().map(|s| s.to_string()).collect();
    let new: Vec<_> = found.difference(&listed).collect();
    let gone: Vec<_> = listed.difference(found).collect();
    assert!(
        new.is_empty() && gone.is_empty(),
        "{what}: not listed {new:#?}, listed but not so {gone:#?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn another_members_address_is_in_the_lists_of_people_and_nowhere_else(pool: PgPool) {
    let env = setup(pool).await;
    let (seed, viewer) = seed(&env).await;

    let (mut with, mut unanswered) = (BTreeSet::new(), BTreeSet::new());
    for (route, operations) in contract::SPEC["paths"].as_object().unwrap() {
        if operations.get("get").is_none() {
            continue;
        }
        let reply = rest(&env, "GET", &seed.path(route), &viewer, None, None).await;
        if !reply.status.is_success() {
            unanswered.insert(format!("{route} {}", reply.status.as_u16()));
        } else if marked_in(&reply.body.to_string()) {
            with.insert(route.clone());
        }
    }

    let reads: BTreeSet<&str> = contract::SPEC["paths"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(route, operations)| {
            operations.get("post").is_some()
                && ["preview", "validate", "resolve"]
                    .iter()
                    .any(|end| route.ends_with(end))
        })
        .map(|(route, _)| route.as_str())
        .collect();
    assert_eq!(reads, POST_READS.iter().copied().collect());
    let mut post_unanswered = BTreeSet::new();
    for route in POST_READS {
        let body = match *route {
            "/v1/invitations/preview" => json!({"token": "0".repeat(64)}),
            "/v1/projects/{id}/workflow/validate" => json!({"mode": "OPEN", "transitions": []}),
            "/v1/workspaces/{id}/references/resolve" => {
                json!({"items": [{"kind": "USER", "id": seed.id("marked")}]})
            }
            _ => json!({}),
        };
        let reply = rest(&env, "POST", &seed.path(route), &viewer, None, Some(body)).await;
        let answer = reply.body.to_string();
        if !reply.status.is_success() {
            post_unanswered.insert(format!("{route} {}", reply.status.as_u16()));
        } else if marked_in(&answer) {
            with.insert(route.to_string());
        }
        if route.ends_with("/resolve") {
            assert!(answer.contains(seed.id("marked")), "{answer}");
        }
    }

    // The list of people keeps a colleague who has left.
    let people = rest(
        &env,
        "GET",
        &seed.path("/v1/workspaces/{id}/people"),
        &viewer,
        None,
        None,
    )
    .await;
    assert!(
        people.body.to_string().contains(MARKED[1]),
        "{}",
        people.body
    );

    let resource = rest(
        &env,
        "GET",
        "/.well-known/oauth-protected-resource",
        &viewer,
        None,
        None,
    )
    .await;
    let scopes: Vec<&str> = resource.body["scopes_supported"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap())
        .collect();
    let mut token = token_for(&env, &viewer, &scopes.join(" ")).await;
    let listed = modern_list(&env.app, &token).await;
    let mut calls = 0;
    let (mut tools_with, mut tools_unanswered) = (BTreeSet::new(), BTreeSet::new());
    for tool in listed.body["result"]["tools"].as_array().unwrap() {
        if tool["annotations"]["readOnlyHint"] != true {
            continue;
        }
        let name = tool["name"].as_str().unwrap();
        let mut args = serde_json::Map::new();
        for field in tool["inputSchema"]["required"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let field = field.as_str().unwrap();
            let id = match field {
                "workspaceId" => "workspace",
                "projectId" => "project",
                "ticketId" => "ticket",
                "docId" => "doc",
                "recordId" => "docRecord",
                "conversationId" | "channelId" => "channel",
                "messageId" | "rootId" | "threadRootId" => "message",
                "teamId" => "team",
                "userId" => "marked",
                "sprintId" => "sprint",
                "milestoneId" => "milestone",
                "ruleId" => "rule",
                "runId" => "run",
                "targetId" => "ticket",
                "templateId" if name == "doc_template_get" => "docTemplate",
                "templateId" => "ticketTemplate",
                _ => "",
            };
            let value = match field {
                _ if !id.is_empty() => json!(seed.id(id)),
                "query" | "q" => json!("zz"),
                "key" | "ticketKey" => json!(seed.id("ticketKey")),
                "revisionNo" | "versionNo" => json!(1),
                "kind" => json!("TICKET"),
                "targetKind" => json!("WORKSPACE"),
                "items" => json!([{"kind": "USER", "id": seed.id("marked")}]),
                _ => json!(seed.id("unknown")),
            };
            args.insert(field.to_string(), value);
        }
        // A search finds a person by their name or address; a plain word finds the rest.
        let mut queries = vec![args.clone()];
        if args.contains_key("query") {
            args.insert("query".into(), json!("zzmarked"));
            queries.push(args.clone());
            if name == "search" {
                args.insert("kind".into(), json!("person"));
                queries.push(args);
            }
        }
        // A tool asked more than once is unanswered only when none of its calls was answered.
        let mut refused = None;
        let mut answered = false;
        for args in queries {
            // A connection may make 120 calls a minute, and there are about as many tools that read.
            calls += 1;
            if calls % 100 == 0 {
                token = token_for(&env, &viewer, &scopes.join(" ")).await;
            }
            let reply = modern_call(&env.app, &token, name, Value::Object(args)).await;
            if reply.body["result"]["isError"] == true || reply.body.get("error").is_some() {
                let code = &reply.body["result"]["structuredContent"]["error"]["code"];
                let code = code.as_str().map(str::to_string);
                refused = Some(format!(
                    "{name} {}",
                    code.unwrap_or_else(|| reply.body["error"].to_string())
                ));
                continue;
            }
            answered = true;
            if marked_in(&reply.body.to_string()) {
                tools_with.insert(name.to_string());
            }
        }
        if !answered {
            tools_unanswered.extend(refused);
        }
    }

    check(
        "REST answers with another member's address",
        &with,
        REST_WITH_ADDRESSES,
    );
    check(
        "MCP answers with another member's address",
        &tools_with,
        TOOLS_WITH_ADDRESSES,
    );
    check("routes not answered", &unanswered, UNANSWERED_ROUTES);
    check("tools not answered", &tools_unanswered, UNANSWERED_TOOLS);
    check(
        "POST reads not answered",
        &post_unanswered,
        UNANSWERED_POST_READS,
    );
}
