//! Erasing for good leaves no copy of the erased text (PFI-232): a marker is put into everything that is later erased
//! or deleted, then every text and JSON column of the schema is searched. A new place that copies text makes this fail.
//! Also the operator commands behind it: the leftovers of earlier releases, and applying erasures again to a database
//! restored from a backup.

use axum::http::StatusCode;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::common::{self, Person, Reply};

/// Every marker starts with this; nothing that stays contains it.
use penfii_core::events::{EventRow, HandlerFuture, PgConsumer};
use sqlx::PgConnection;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Notify;

const MARK: &str = "ZQX";

struct Env(common::Env);

impl std::ops::Deref for Env {
    type Target = common::Env;
    fn deref(&self) -> &common::Env {
        &self.0
    }
}

async fn setup(pool: PgPool) -> Env {
    penfii_core::automation::actions::configure_limits(common::limits());
    Env(common::Env::with_objects(pool, ObjectStore::in_memory()).await)
}

impl Env {
    async fn send(
        &self,
        who: &Person,
        method: &str,
        path: &str,
        key: Option<&str>,
        body: Option<Value>,
    ) -> Reply {
        common::send(
            &self.app,
            common::request(method, path, Some(&who.cookie), key, body),
        )
        .await
    }

    /// The owner's write, which has to succeed.
    async fn ok(&self, method: &str, path: &str, body: Value) -> Value {
        self.ok_as(&self.owner, method, path, Some(body)).await
    }

    async fn ok_as(&self, who: &Person, method: &str, path: &str, body: Option<Value>) -> Value {
        let key = Uuid::new_v4().to_string();
        let reply = self.send(who, method, path, Some(&key), body).await;
        assert!(
            reply.status.is_success(),
            "{method} {path}: {} {}",
            reply.status,
            reply.body
        );
        reply.body
    }

    /// A finished upload of the owner, named `name`.
    async fn upload(&self, name: &str) -> String {
        let made = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{}/files", self.ws),
                json!({"filename": name, "byteSize": 3}),
            )
            .await;
        let id = made["id"].as_str().unwrap().to_string();
        let put = common::send(
            &self.app,
            axum::http::Request::builder()
                .method("PUT")
                .uri(format!("/v1/files/{id}/content"))
                .header("cookie", &self.owner.cookie)
                .header("x-penfii-client", "1")
                .header("content-length", "3")
                .body(axum::body::Body::from("abc"))
                .unwrap(),
        )
        .await;
        assert_eq!(put.status, StatusCode::OK, "{}", put.body);
        id
    }

    async fn project(&self, name: &str) -> String {
        let made = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{}/projects", self.ws),
                json!({"name": name, "teamIds": []}),
            )
            .await;
        id_of(&made)
    }

    async fn ticket(&self, project: &str, body: Value) -> Value {
        self.ok("POST", &format!("/v1/projects/{project}/tickets"), body)
            .await
    }

    async fn channel(&self, name: &str, visibility: &str) -> String {
        let made = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{}/channels", self.ws),
                json!({"name": name, "visibility": visibility}),
            )
            .await;
        id_of(&made)
    }

    async fn doc(&self, title: &str, text: &str) -> String {
        let made = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{}/docs", self.ws),
                json!({"title": title, "contentMd": text, "visibility": "WORKSPACE"}),
            )
            .await;
        id_of(&made)
    }

    /// A template made from a Doc, which is the only way to make one.
    async fn template(&self, name: &str, from: &str) -> String {
        let made = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{}/doc-templates", self.ws),
                json!({"name": name, "fromDocId": from}),
            )
            .await;
        id_of(&made)
    }

    /// Delivers every event and runs every Automation run that is due.
    async fn deliver(&self) {
        let registry = penfii_core::consumers::registry(None, None);
        loop {
            penfii_core::events::run_until_idle(&self.pool, &registry)
                .await
                .unwrap();
            let ran = penfii_core::automation::runner::run_pending(&self.pool, None, None)
                .await
                .unwrap();
            if ran == 0 {
                break;
            }
        }
    }

    async fn purge_ticket(&self, ticket: &str) {
        self.ok(
            "POST",
            &format!("/v1/tickets/{ticket}/commands/trash"),
            json!({}),
        )
        .await;
        self.ok(
            "POST",
            &format!("/v1/tickets/{ticket}/commands/purge"),
            json!({}),
        )
        .await;
    }

    async fn purge_doc(&self, doc: &str) {
        self.ok_as(&self.owner, "DELETE", &format!("/v1/docs/{doc}"), None)
            .await;
        self.ok_as(&self.owner, "POST", &format!("/v1/docs/{doc}/purge"), None)
            .await;
    }

    async fn purge_space(&self, kind: &str, id: &str, name: &str) {
        self.ok(
            "POST",
            &format!("/v1/{kind}/{id}/commands/trash"),
            json!({}),
        )
        .await;
        self.ok(
            "POST",
            &format!("/v1/{kind}/{id}/purge"),
            json!({"confirmName": name}),
        )
        .await;
    }
}

fn id_of(made: &Value) -> String {
    made["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no id: {made}"))
        .to_string()
}

/// Where the marker still is: `table.column (rows)`. Allowed to keep it: the earlier versions of a message that was
/// deleted the normal way (its author and the channel's auditor may read them), and the `name` of an audit entry (the
/// name of a deleted Project or public channel identifies what was deleted).
async fn leftovers(pool: &PgPool) -> Vec<String> {
    let columns = sqlx::query(
        "SELECT table_name::text AS t, column_name::text AS c FROM information_schema.columns
         WHERE table_schema = 'penfii' AND data_type IN ('text', 'jsonb', 'json', 'character varying', 'ARRAY')
         ORDER BY 1, 2",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert!(columns.len() > 100, "the search reads the schema");
    let mut found = Vec::new();
    for row in columns {
        let table: String = row.get("t");
        let column: String = row.get("c");
        if table == "message_versions" {
            continue;
        }
        let value = if table == "audit_entries" && column == "data" {
            "(data - 'name')::text".to_string()
        } else {
            format!("\"{column}\"::text")
        };
        let rows: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM penfii.\"{table}\" WHERE {value} LIKE '%{MARK}%'"
        ))
        .fetch_one(pool)
        .await
        .unwrap();
        if rows > 0 {
            found.push(format!("{table}.{column} ({rows})"));
        }
    }
    found
}

async fn count(pool: &PgPool, table: &str) -> i64 {
    sqlx::query_scalar(&format!("SELECT count(*) FROM penfii.{table}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A draft about a thing, as a client would have saved it.
async fn draft(env: &Env, who: Uuid, context: &str, text: &str) {
    sqlx::query(
        "INSERT INTO penfii.drafts(id, user_id, workspace_id, context_kind, context_id, generation,
                                   payload_schema_version, payload)
         VALUES (gen_random_uuid(), $1, $2, 'CHANNEL_COMPOSE', $3, gen_random_uuid(), 2, $4)",
    )
    .bind(who)
    .bind(env.ws)
    .bind(context.parse::<Uuid>().unwrap())
    .bind(json!({"schemaVersion": 2, "body": text}))
    .execute(&env.pool)
    .await
    .unwrap();
}

/// What [`scene`] made: the things to erase, and the things that stay.
struct Scene {
    record: (String, String),
    ticket: String,
    keyed: (String, String, Value),
    doc: String,
    ticket_comment: (String, String),
    doc_comment: (String, String),
    template: String,
    attachment: (String, String),
    channel: String,
    project: String,
    kept_ticket: String,
    kept_doc: String,
}

/// Replaces the text of a page so that what was there becomes an automatic record; the record's id.
async fn recorded(env: &Env, doc: &str, revision: i64, title: &str, text: &str) -> String {
    sqlx::query("UPDATE penfii.doc_pages SET content_run_started_at = NULL WHERE id = $1::uuid")
        .bind(doc)
        .execute(&env.pool)
        .await
        .unwrap();
    env.ok(
        "PUT",
        &format!("/v1/docs/{doc}/content"),
        json!({"expectedRevisionNo": revision, "title": title, "contentMd": text}),
    )
    .await;
    sqlx::query_scalar("SELECT id::text FROM penfii.doc_records WHERE page_id = $1::uuid ORDER BY replaced_at DESC LIMIT 1").bind(doc).fetch_one(&env.pool).await.unwrap()
}

/// Text with markers in every place that later gets erased, after it has been through events, the Inbox, Automation,
/// commands and drafts.
async fn scene(env: &Env) -> Scene {
    let member = env.person("mia", "MEMBER").await;
    let home = env.project("Home").await;
    env.ok(
        "PUT",
        &format!("/v1/projects/{home}/grants/{}", member.id),
        json!({"role": "EDITOR"}),
    )
    .await;
    rule(env, &home, "kept rule", &member, "about {{ticket.title}}").await;

    // What stays.
    let kept_ticket = id_of(
        &env.ticket(&home, json!({"title": "stays", "hierarchyKind": "TASK"}))
            .await,
    );
    let kept_doc = env.doc("stays", "stays").await;

    // A Ticket with everything: keyed commands, a comment, attachments, a draft, an Automation run that told someone.
    let keyed_path = format!("/v1/projects/{home}/tickets");
    let keyed_body = json!({"title": "ZQX-ticket-title", "hierarchyKind": "TASK",
                            "descriptionMd": "ZQX-ticket-description", "assigneeId": member.id});
    let keyed_key = Uuid::new_v4().to_string();
    let made = env
        .send(
            &env.owner,
            "POST",
            &keyed_path,
            Some(&keyed_key),
            Some(keyed_body.clone()),
        )
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    let ticket = id_of(&made.body);
    env.ok(
        "PATCH",
        &format!("/v1/tickets/{ticket}"),
        json!({"expectedRevision": 1, "title": "ZQX-ticket-title-two"}),
    )
    .await;
    env.ok(
        "POST",
        &format!("/v1/tickets/{ticket}/comments"),
        json!({"bodyMd": "ZQX-comment-on-erased"}),
    )
    .await;
    let file = env.upload("ZQX-erased-file.txt").await;
    env.ok(
        "POST",
        &format!("/v1/tickets/{ticket}/attachments"),
        json!({"fileId": file}),
    )
    .await;
    draft(env, member.id, &ticket, "ZQX-draft-on-ticket").await;
    let other = id_of(
        &env.ticket(&home, json!({"title": "waits", "hierarchyKind": "TASK"}))
            .await,
    );
    let edges = env
        .ok(
            "POST",
            &format!("/v1/tickets/{ticket}/dependencies"),
            json!({"predecessorId": other}),
        )
        .await;
    let edge: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.ticket_dependencies WHERE successor_id = $1")
            .bind(ticket.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}: {edges}"));
    env.ok(
        "POST",
        &format!("/v1/dependencies/{edge}/commands/waive"),
        json!({"reason": "ZQX-waive-reason"}),
    )
    .await;

    // A comment and an attachment deleted the normal way, on a Ticket that stays.
    let comment = id_of(
        &env.ok(
            "POST",
            &format!("/v1/tickets/{kept_ticket}/comments"),
            json!({"bodyMd": "ZQX-deleted-ticket-comment"}),
        )
        .await,
    );
    let file = env.upload("ZQX-removed-attachment.txt").await;
    let attached = env
        .ok(
            "POST",
            &format!("/v1/tickets/{kept_ticket}/attachments"),
            json!({"fileId": file}),
        )
        .await;
    let attachment: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.ticket_attachments WHERE file_id = $1")
            .bind(file.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap_or_else(|e| panic!("{e}: {attached}"));

    // A Doc with a comment, a version of its text, a file and a draft.
    let doc = env.doc("ZQX-doc-title", "ZQX-doc-text").await;
    env.ok(
        "POST",
        &format!("/v1/docs/{doc}/comments"),
        json!({"bodyMd": "ZQX-comment-on-erased-doc"}),
    )
    .await;
    draft(env, member.id, &doc, "ZQX-draft-on-doc").await;
    recorded(env, &doc, 1, "ZQX-doc-title-two", "ZQX-doc-text-two").await;
    let doc_comment = id_of(
        &env.ok(
            "POST",
            &format!("/v1/docs/{kept_doc}/comments"),
            json!({"bodyMd": "ZQX-deleted-doc-comment"}),
        )
        .await,
    );
    let source = env.doc("a source", "ZQX-template-text").await;
    let template = env.template("a template", &source).await;
    let file = env.upload("ZQX-file-of-a-record").await;
    env.ok(
        "POST",
        &format!("/v1/docs/{source}/files"),
        json!({"fileId": file}),
    )
    .await;
    env.ok("PUT", &format!("/v1/docs/{source}/content"), json!({"expectedRevisionNo": 1, "title": "ZQX-source", "contentMd": format!("ZQX-secret [f](penfii:file/{file})")})).await;
    let record = recorded(env, &source, 2, "a source", "emptied").await;
    sqlx::query("DELETE FROM penfii.doc_page_files WHERE page_id = $1::uuid")
        .bind(&source)
        .execute(&env.pool)
        .await
        .unwrap();

    // A private channel with a message and a draft, and a Project with a Ticket, a Sprint and a rule.
    let channel = env.channel("zqx-channel", "PRIVATE").await;
    let sent = env
        .ok(
            "POST",
            &format!("/v1/conversations/{channel}/messages"),
            json!({"bodyMd": "ZQX-message", "threadRootId": null, "replyToId": null}),
        )
        .await;
    draft(env, env.owner.id, &id_of(&sent), "ZQX-draft-in-thread").await;
    let project = env.project("ZQX-project").await;
    env.ok(
        "PUT",
        &format!("/v1/projects/{project}/grants/{}", member.id),
        json!({"role": "EDITOR"}),
    )
    .await;
    rule(
        env,
        &project,
        "ZQX-rule-name",
        &member,
        "ZQX-rule-text {{ticket.title}}",
    )
    .await;
    let scoped = id_of(&env.ok("POST", &format!("/v1/workspaces/{}/docs", env.ws), json!({"title": "ZQX-scoped", "contentMd": "ZQX-scoped-text", "visibility": "PROJECT", "scopeProjectId": project, "projectId": project})).await);
    let pinned = env.upload("ZQX-file-of-a-project-record").await;
    env.ok(
        "POST",
        &format!("/v1/docs/{scoped}/files"),
        json!({"fileId": pinned}),
    )
    .await;
    env.ok("PUT", &format!("/v1/docs/{scoped}/content"), json!({"expectedRevisionNo": 1, "title": "ZQX-scoped", "contentMd": format!("ZQX-scoped [f](penfii:file/{pinned})")})).await;
    recorded(env, &scoped, 2, "ZQX-scoped-two", "ZQX-scoped-text-two").await;
    env.ticket(
        &project,
        json!({"title": "ZQX-project-ticket", "hierarchyKind": "TASK", "assigneeId": member.id}),
    )
    .await;
    env.ok(
        "POST",
        &format!("/v1/projects/{project}/sprints"),
        json!({"name": "ZQX-sprint", "startsOn": "2026-11-02", "endsOn": "2026-11-13"}),
    )
    .await;

    env.deliver().await;
    Scene {
        record: (source, record),
        ticket_comment: (kept_ticket.clone(), comment),
        doc_comment: (kept_doc.clone(), doc_comment),
        attachment: (kept_ticket.clone(), attachment.to_string()),
        keyed: (keyed_path, keyed_key, keyed_body),
        ticket,
        doc,
        template,
        channel,
        project,
        kept_ticket,
        kept_doc,
    }
}

/// An active rule of a Project that tells `recipient` about every new title.
async fn rule(env: &Env, project: &str, name: &str, recipient: &Person, text: &str) {
    rule_with(env, project, name, recipient, text, None).await;
}

async fn rule_with(
    env: &Env,
    project: &str,
    name: &str,
    recipient: &Person,
    text: &str,
    search: Option<Value>,
) {
    use penfii_contracts::CreateAutomationRuleRequest;
    use penfii_core::automation::rules;
    let made = rules::create_rule(
        &env.pool,
        env.owner.id,
        CreateAutomationRuleRequest {
            workspace_id: env.ws,
            scope_kind: "PROJECT".into(),
            project_id: Some(project.parse().unwrap()),
            name: name.into(),
            description: None,
            owner_user_id: None,
            definition: Some({
                let mut definition = json!({
                    "schema": 1,
                    "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
                    "branches": [{"actions": [{"kind": "notify_user", "params":
                        {"recipientId": recipient.id, "text": text}}]}],
                    "scope": {"projectIds": [project], "channelIds": []}
                });
                if let Some(search) = search {
                    definition["search"] = search;
                }
                definition
            }),
        },
    )
    .await
    .unwrap();
    let checked = rules::validate_rule(&env.pool, env.owner.id, made.summary.id)
        .await
        .unwrap();
    assert!(checked.valid, "{:?}", checked.problems);
    rules::activate_rule(
        &env.pool,
        env.owner.id,
        made.summary.id,
        &checked.scope_hash,
    )
    .await
    .unwrap();
}

/// Erases and deletes everything of the scene that holds a marker.
async fn erase_all(env: &Env, scene: &Scene) {
    // A Ticket with dependencies is not erased; the link goes, its history of waivers stays.
    let edge: Uuid = sqlx::query_scalar("SELECT id FROM penfii.ticket_dependencies")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/dependencies/{edge}"),
        None,
    )
    .await;
    env.purge_ticket(&scene.ticket).await;
    env.purge_doc(&scene.doc).await;
    let (source, record) = &scene.record;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/docs/{source}/records/{record}"),
        None,
    )
    .await;
    let (ticket, comment) = &scene.ticket_comment;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/tickets/{ticket}/comments/{comment}"),
        None,
    )
    .await;
    let (doc, comment) = &scene.doc_comment;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/docs/{doc}/comments/{comment}"),
        None,
    )
    .await;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/workspaces/{}/doc-templates/{}", env.ws, scene.template),
        None,
    )
    .await;
    let (ticket, attachment) = &scene.attachment;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/tickets/{ticket}/attachments/{attachment}"),
        None,
    )
    .await;
    env.purge_space("channels", &scene.channel, "zqx-channel")
        .await;
    env.purge_space("projects", &scene.project, "ZQX-project")
        .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn nothing_that_was_erased_stays_anywhere(pool: PgPool) {
    let env = setup(pool).await;
    let scene = scene(&env).await;
    // The markers are where the ticket says copies live, so the search below means something.
    let before = leftovers(&env.pool).await;
    for place in [
        "automation_runs.context",
        "automation_run_steps.params_resolved",
        "commands.result_refs",
        "dependency_waiver_history.reason",
        "domain_events.facts",
        "drafts.payload",
        "event_recipients.decision",
        "files.filename",
    ] {
        assert!(
            before.iter().any(|found| found.starts_with(place)),
            "{place} is not in {before:#?}"
        );
    }

    erase_all(&env, &scene).await;
    assert_eq!(leftovers(&env.pool).await, Vec::<String>::new());

    // Delivering every event again makes no Inbox entry and brings no text back.
    let items = count(&env.pool, "inbox_items").await;
    sqlx::query(
        "UPDATE penfii.consumer_receipts SET state = 'PENDING', attempts = 0, available_at = now()",
    )
    .execute(&env.pool)
    .await
    .unwrap();
    env.deliver().await;
    assert_eq!(count(&env.pool, "inbox_items").await, items);
    assert_eq!(leftovers(&env.pool).await, Vec::<String>::new());

    // A retry of the command that made the erased Ticket is "not found" and makes nothing.
    let tickets = count(&env.pool, "tickets").await;
    let (path, key, body) = &scene.keyed;
    let retry = env
        .send(&env.owner, "POST", path, Some(key), Some(body.clone()))
        .await;
    assert_eq!(retry.status, StatusCode::NOT_FOUND, "{}", retry.body);
    assert_eq!(count(&env.pool, "tickets").await, tickets);

    // What stays is still there.
    for (kind, id) in [("tickets", &scene.kept_ticket), ("docs", &scene.kept_doc)] {
        let read = env
            .send(&env.owner, "GET", &format!("/v1/{kind}/{id}"), None, None)
            .await;
        assert_eq!(read.status, StatusCode::OK, "{}", read.body);
    }
    // New audit entries do not name the Doc.
    let titled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code LIKE 'doc.%' AND data ? 'title'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(titled, 0);
}

/// A digest of every table, to show that a dry run changed nothing.
async fn checksums(pool: &PgPool) -> Vec<(String, String)> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT table_name::text FROM information_schema.tables
         WHERE table_schema = 'penfii' AND table_type = 'BASE TABLE' ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let mut all = Vec::new();
    for table in tables {
        let digest: String = sqlx::query_scalar(&format!(
            "SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t::text), '')) FROM penfii.\"{table}\" t"
        ))
        .fetch_one(pool)
        .await
        .unwrap();
        all.push((table, digest));
    }
    all
}

async fn sql(pool: &PgPool, statement: &str, id: &str) {
    let done = sqlx::query(statement)
        .bind(id.parse::<Uuid>().unwrap())
        .execute(pool)
        .await
        .unwrap();
    assert!(done.rows_affected() > 0, "{statement}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn leftovers_of_earlier_releases_are_removed_only_with_apply(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let scene = scene(&env).await;
    // What is live with a marker goes the ordinary way first, so that whatever is found later is a leftover.
    let (ticket, comment) = &scene.ticket_comment;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/tickets/{ticket}/comments/{comment}"),
        None,
    )
    .await;
    env.purge_space("channels", &scene.channel, "zqx-channel")
        .await;
    env.purge_space("projects", &scene.project, "ZQX-project")
        .await;
    // A message deleted the normal way keeps its earlier version.
    let open = env.channel("open", "PUBLIC").await;
    let sent = env
        .ok(
            "POST",
            &format!("/v1/conversations/{open}/messages"),
            json!({"bodyMd": "ZQX-kept-version", "threadRootId": null, "replyToId": null}),
        )
        .await;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/messages/{}", id_of(&sent)),
        Some(json!({"expectedVersion": 1})),
    )
    .await;
    // The record of the page that stays, with its marker and file, is deleted the normal way.
    let (source, record) = &scene.record;
    env.ok_as(
        &env.owner,
        "DELETE",
        &format!("/v1/docs/{source}/records/{record}"),
        None,
    )
    .await;
    env.deliver().await;

    // The rows as an earlier release left them: emptied or marked themselves, their copies still there.
    let pool = &env.pool;
    for statement in [
        "UPDATE penfii.tickets SET trashed_at = now(), purged_at = now(), title = '[purged]', description_md = '' WHERE id = $1",
        "UPDATE penfii.ticket_revisions SET snapshot = '{}' WHERE ticket_id = $1",
        "UPDATE penfii.ticket_comments SET body_md = '', deleted_at = now() WHERE ticket_id = $1",
        "UPDATE penfii.activity_entries SET data = '{}' WHERE ticket_id = $1",
        "UPDATE penfii.files SET deleted_at = now()
         WHERE id IN (SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id = $1 AND comment_id IS NULL)",
    ] {
        sql(pool, statement, &scene.ticket).await;
    }
    for statement in [
        "UPDATE penfii.doc_pages SET deleted_at = now(), purged_at = now(), title = '[purged]', content_md = '' WHERE id = $1",
        "DELETE FROM penfii.doc_comments WHERE page_id = $1",
        // No release before automatic records had any.
        "DELETE FROM penfii.doc_records WHERE page_id = $1",
        "INSERT INTO penfii.audit_entries(id, workspace_id, action_code, outcome_code, target_kind, target_id, data)
         SELECT gen_random_uuid(), workspace_id, 'doc.purged', 'OK', 'DOC', id, '{\"title\": \"ZQX-doc-title\"}'
         FROM penfii.doc_pages WHERE id = $1",
    ] {
        sql(pool, statement, &scene.doc).await;
    }
    sql(
        pool,
        "UPDATE penfii.doc_comments SET deleted_at = now() WHERE id = $1",
        &scene.doc_comment.1,
    )
    .await;
    sql(
        pool,
        "UPDATE penfii.doc_templates SET deleted_at = now() WHERE id = $1",
        &scene.template,
    )
    .await;
    sql(
        pool,
        "UPDATE penfii.files SET deleted_at = now()
         WHERE id = (SELECT file_id FROM penfii.ticket_attachments WHERE id = $1)",
        &scene.attachment.1,
    )
    .await;
    sql(
        pool,
        "INSERT INTO penfii.domain_events(event_id, workspace_id, target_kind, target_id, event_kind, actor_kind,
                                          command_id, facts)
         VALUES (gen_random_uuid(), $1, 'SPRINT', gen_random_uuid(), 'sprint.started', 'SYSTEM', gen_random_uuid(),
                 '{\"name\": \"ZQX-gone-sprint\"}')",
        &env.ws.to_string(),
    )
    .await;
    assert!(!leftovers(pool).await.is_empty());

    let before = checksums(pool).await;
    let dry = operator::scrub(pool, false).await.unwrap();
    assert_eq!(checksums(pool).await, before, "a dry run changes nothing");
    // `sentCopies` has nothing here: `what_a_run_sent_with_an_erased_title_loses_it` covers it.
    for class in operator::SCRUBBED
        .into_iter()
        .filter(|class| *class != "sentCopies")
    {
        assert!(
            dry.left_behind
                .get(class)
                .is_some_and(|counts| !counts.is_empty()),
            "{class}: {dry:?}"
        );
    }

    let done = operator::scrub(pool, true).await.unwrap();
    assert_eq!(done.left_behind, dry.left_behind);
    // The answer kept for a retry of sending the message that was deleted the normal way is no leftover of a
    // permanent deletion: it goes when idempotency receipts expire.
    assert_eq!(
        leftovers(pool).await,
        vec!["commands.result_refs (1)".to_string()]
    );
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.message_versions WHERE body_md LIKE '%ZQX-kept-version%'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(kept, 1);

    let again = operator::scrub(pool, true).await.unwrap();
    assert!(
        again.left_behind.values().all(|counts| counts.is_empty()),
        "{again:?}"
    );
}

/// A copy of the database as it is now, as a backup restored elsewhere would be.
async fn copy_of(pool: &PgPool) -> PgPool {
    let name: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await
        .unwrap();
    // Not built from the name: PostgreSQL cuts a name at 63 bytes, which the test database's already is.
    let copy = format!("restored_{}", Uuid::new_v4().simple());
    let options = (*pool.connect_options()).clone();
    let mut admin = sqlx::ConnectOptions::connect(&options.clone().database("postgres"))
        .await
        .unwrap();
    // A database is copied only while nobody else is connected to it; the pool connects again afterwards.
    sqlx::query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1")
        .bind(&name)
        .execute(&mut admin)
        .await
        .unwrap();
    for statement in [format!("CREATE DATABASE \"{copy}\" TEMPLATE \"{name}\"")] {
        sqlx::query(&statement).execute(&mut admin).await.unwrap();
    }
    PgPool::connect_with(options.database(&copy)).await.unwrap()
}

async fn drop_copy(pool: &PgPool, copy: PgPool) {
    let name: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&copy)
        .await
        .unwrap();
    copy.close().await;
    // FORCE: in sqlx 0.8.6 `close` can return with a connection still open. One that is given back while `close` waits
    // for the last permit goes to the idle queue, which `close` does not look at again.
    sqlx::query(&format!("DROP DATABASE \"{name}\" WITH (FORCE)"))
        .execute(pool)
        .await
        .unwrap();
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn erasures_after_a_backup_are_applied_again_to_the_restored_database(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let scene = scene(&env).await;
    // A sub-ticket of the Ticket that will be erased: it has to survive, without its parent.
    let project: Uuid = sqlx::query_scalar("SELECT project_id FROM penfii.tickets WHERE id = $1")
        .bind(scene.ticket.parse::<Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap();
    let child = id_of(
        &env.ticket(
            &project.to_string(),
            json!({"title": "sub stays", "hierarchyKind": "SUBTASK", "parentId": scene.ticket}),
        )
        .await,
    );
    env.deliver().await;
    let backup = copy_of(&env.pool).await;

    // After the backup: the sub-ticket moves away and everything is erased.
    env.ok(
        "PATCH",
        &format!("/v1/tickets/{child}"),
        json!({"expectedRevision": 1, "parentId": scene.kept_ticket}),
    )
    .await;
    erase_all(&env, &scene).await;
    let list = operator::export(&env.pool).await.unwrap();
    assert_eq!(operator::export(&env.pool).await.unwrap(), list);
    assert!(!list.contains(MARK), "{list}");
    let kinds = [
        "ticket",
        "doc",
        "ticketComment",
        "docComment",
        "docTemplate",
        "docRecord",
        "project",
        "channel",
    ];
    for kind in kinds {
        assert!(
            list.contains(&format!("\"kind\":\"{kind}\"")),
            "{kind}: {list}"
        );
    }
    // Something the restored database never had.
    let unknown = format!(
        "{{\"kind\":\"doc\",\"id\":\"{}\",\"workspaceId\":\"{}\",\"at\":\"2026-01-01T00:00:00.000000Z\"}}\n",
        Uuid::new_v4(),
        env.ws
    );
    // As a backup script merges the lists of several runs (`sort -u`): ordered by the text, so by kind and not by
    // time, with one thing there twice when two runs gave it another time. Read backwards, a Project or channel comes
    // on the other side of what is in it.
    let mut lines: Vec<String> = format!("{list}{unknown}{list}")
        .lines()
        .map(str::to_string)
        .collect();
    let later: Vec<String> = list
        .lines()
        .map(|line| {
            let at = line.find("\"at\":").unwrap();
            format!("{}\"at\":\"2030-01-01T00:00:00.000000Z\"}}", &line[..at])
        })
        .collect();
    lines.extend(later);
    lines.sort();
    lines.dedup();
    let merged = lines.join("\n");
    lines.reverse();
    let reversed = lines.join("\n");

    let before = checksums(&backup).await;
    let dry = operator::apply(&backup, &merged, false).await.unwrap();
    assert_eq!(
        checksums(&backup).await,
        before,
        "a dry run changes nothing"
    );
    let done = operator::apply(&backup, &reversed, true).await.unwrap();
    assert_eq!(done.kinds, dry.kinds, "the order of the lines is nothing");
    assert!(done.held.is_empty(), "{done:?}");
    assert_eq!(done.kinds["doc"]["notFound"], 1);
    for kind in kinds {
        // Two Tickets: the Project's own went with it and is named too.
        let erased = if kind == "ticket" || kind == "doc" {
            2
        } else {
            1
        };
        assert_eq!(done.kinds[kind]["erased"], erased, "{kind}: {done:?}");
    }
    // The attachment removed after the backup is not an erasure of the list: it stays, and only it.
    assert_eq!(
        leftovers(&backup).await,
        vec!["files.filename (1)".to_string()]
    );
    let sub: (Option<Uuid>, String, String) =
        sqlx::query_as("SELECT parent_id, hierarchy_kind, title FROM penfii.tickets WHERE id = $1")
            .bind(child.parse::<Uuid>().unwrap())
            .fetch_one(&backup)
            .await
            .unwrap();
    assert_eq!(sub, (None, "TASK".into(), "sub stays".into()));
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.tickets WHERE title IN ('stays', 'waits') AND purged_at IS NULL",
    )
    .fetch_one(&backup)
    .await
    .unwrap();
    assert_eq!(kept, 2);

    let again = operator::apply(&backup, &merged, true).await.unwrap();
    assert!(
        again
            .kinds
            .values()
            .all(|counts| !counts.contains_key("erased")),
        "{again:?}"
    );
    drop_copy(&env.pool, backup).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_private_channel_with_tickets_is_left_and_reported(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let project = env.project("Home").await;
    let channel = id_of(
        &env.ok(
            "POST",
            &format!("/v1/workspaces/{}/channels", env.ws),
            json!({"name": "quiet", "visibility": "PRIVATE", "projectId": project}),
        )
        .await,
    );
    env.ticket(
        &project,
        json!({"title": "bound", "hierarchyKind": "TASK", "channelId": channel}),
    )
    .await;
    let line = format!(
        "{{\"kind\":\"channel\",\"id\":\"{channel}\",\"workspaceId\":\"{}\",\"at\":\"2026-01-01T00:00:00.000000Z\"}}",
        env.ws
    );
    let done = operator::apply(&env.pool, &line, true).await.unwrap();
    assert_eq!(done.held, vec![channel.parse::<Uuid>().unwrap()]);
    let there: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM penfii.channels WHERE id = $1)")
            .bind(channel.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(there);
}

/// Things that change places between the backup and the deletion of a Project: what moved into it is named by the list
/// and is erased where it is; what moved out of it is not named, so the Project waits until it is moved out here too.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_is_erased_again_only_with_what_the_list_names(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let doomed = env.project("Doomed").await;
    let other = env.project("Other").await;
    let ticket = async |project: &str, title: &str| {
        id_of(
            &env.ticket(project, json!({"title": title, "hierarchyKind": "TASK"}))
                .await,
        )
    };
    let arrives = ticket(&other, "arrives").await;
    let leaves = ticket(&doomed, "leaves").await;
    let doc_in = async |title: &str, project: Option<&str>| {
        let mut body = json!({"title": title, "contentMd": title, "visibility": "WORKSPACE"});
        if let Some(project) = project {
            body = json!({"title": title, "contentMd": title, "projectId": project,
                          "visibility": "PROJECT", "scopeProjectId": project});
        }
        id_of(
            &env.ok("POST", &format!("/v1/workspaces/{}/docs", env.ws), body)
                .await,
        )
    };
    let doc_arrives = doc_in("doc arrives", None).await;
    let doc_leaves = doc_in("doc leaves", Some(&doomed)).await;
    // A page that is only in the trash is not erased and is not listed.
    let trashed = doc_in("only trashed", None).await;
    env.ok_as(&env.owner, "DELETE", &format!("/v1/docs/{trashed}"), None)
        .await;
    env.deliver().await;
    let backup = copy_of(&env.pool).await;

    let move_ticket = async |ticket: &str, to: &str| {
        env.ok(
            "POST",
            &format!("/v1/tickets/{ticket}/commands/move-to-project"),
            json!({"targetProjectId": to, "expectedRevision": 1}),
        )
        .await;
    };
    move_ticket(&arrives, &doomed).await;
    move_ticket(&leaves, &other).await;
    env.ok_as(
        &env.owner,
        "PUT",
        &format!("/v1/docs/{doc_arrives}/visibility"),
        Some(json!({"visibility": "PROJECT", "scopeProjectId": doomed})),
    )
    .await;
    env.ok_as(
        &env.owner,
        "PUT",
        &format!("/v1/docs/{doc_leaves}/visibility"),
        Some(json!({"visibility": "WORKSPACE",
                    "expected": {"visibility": "PROJECT", "scopeProjectId": doomed}})),
    )
    .await;
    env.purge_space("projects", &doomed, "Doomed").await;

    let list = operator::export(&env.pool).await.unwrap();
    for listed in [&doomed, &arrives, &doc_arrives] {
        assert!(list.contains(listed.as_str()), "{listed}: {list}");
    }
    for unlisted in [&leaves, &doc_leaves, &trashed] {
        assert!(!list.contains(unlisted.as_str()), "{unlisted}: {list}");
    }

    let uuid = |id: &str| id.parse::<Uuid>().unwrap();
    let live = async |table: &str, id: &str| -> bool {
        sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM penfii.{table} WHERE id = $1 AND purged_at IS NULL)"
        ))
        .bind(uuid(id))
        .fetch_one(&backup)
        .await
        .unwrap()
    };
    let first = operator::apply(&backup, &list, true).await.unwrap();
    assert_eq!(first.held, vec![uuid(&doomed)], "{first:?}");
    let holding: Vec<Uuid> = first.holding.iter().map(|held| held.id).collect();
    assert_eq!(holding, vec![uuid(&doc_leaves), uuid(&leaves)]);
    assert!(!live("tickets", &arrives).await);
    assert!(!live("doc_pages", &doc_arrives).await);
    assert!(live("tickets", &leaves).await);
    assert!(live("doc_pages", &doc_leaves).await);

    // The operator moves both out, as in the web app.
    penfii_core::work::move_to_project(
        &backup,
        env.owner.id,
        uuid(&leaves),
        penfii_core::work::MoveInput {
            target_project_id: uuid(&other),
            expected_revision: 1,
            ..Default::default()
        },
        "operator-move",
    )
    .await
    .unwrap();
    sql(
        &backup,
        "UPDATE penfii.doc_pages SET visibility = 'WORKSPACE', scope_project_id = NULL, project_id = NULL
         WHERE id = $1",
        &doc_leaves,
    )
    .await;
    let second = operator::apply(&backup, &list, true).await.unwrap();
    assert!(second.held.is_empty(), "{second:?}");
    assert_eq!(second.kinds["project"]["erased"], 1);
    assert!(live("tickets", &leaves).await);
    assert!(live("doc_pages", &doc_leaves).await);
    drop_copy(&env.pool, backup).await;
}

/// Waits, without a clock, until `done` is set or a session of this database is waiting for a lock.
async fn finished_or_blocked(pool: &PgPool, done: &AtomicBool) {
    while !done.load(Ordering::SeqCst) {
        let blocked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if blocked > 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
}

/// Stops between reading an event and writing what it makes of it.
struct Paused {
    owner: Uuid,
    reached: Notify,
    release: Notify,
}

impl PgConsumer for Paused {
    fn name(&self) -> &'static str {
        "test.paused"
    }
    fn accepts(&self, event_kind: &str) -> bool {
        event_kind == "ticket.created"
    }
    fn handle<'a>(&'a self, conn: &'a mut PgConnection, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(async move {
            self.reached.notify_one();
            self.release.notified().await;
            sqlx::query(
                "INSERT INTO penfii.event_recipients(event_id, recipient_id, notification_kind, logical_key, decision)
                 VALUES ($1, $2, 'assigned', $3, '{\"text\": \"ZQX-read-before\"}')",
            )
            .bind(event.event_id)
            .bind(self.owner)
            .bind(event.event_id.to_string())
            .execute(conn)
            .await?;
            Ok(())
        })
    }
}

/// An erasure that runs while a consumer is making something of the thing's event waits for it, and removes it too.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_a_consumer_is_still_writing_is_erased_too(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Home").await;
    let ticket = id_of(
        &env.ticket(&project, json!({"title": "goes", "hierarchyKind": "TASK"}))
            .await,
    );
    env.ok(
        "POST",
        &format!("/v1/tickets/{ticket}/commands/trash"),
        json!({}),
    )
    .await;
    let consumer = Arc::new(Paused {
        owner: env.owner.id,
        reached: Notify::new(),
        release: Notify::new(),
    });
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.pg = vec![consumer.clone()];
    registry.external.clear();
    penfii_core::events::fan_out(&env.pool, &registry, 100)
        .await
        .unwrap();
    let done = AtomicBool::new(false);
    let run: Arc<dyn PgConsumer> = consumer.clone();
    let consume = penfii_core::events::run_pg_consumer(&env.pool, &registry, &run);
    let erase = async {
        consumer.reached.notified().await;
        let purge = async {
            env.ok(
                "POST",
                &format!("/v1/tickets/{ticket}/commands/purge"),
                json!({}),
            )
            .await;
            done.store(true, Ordering::SeqCst);
        };
        let release = async {
            finished_or_blocked(&env.pool, &done).await;
            consumer.release.notify_one();
        };
        tokio::join!(purge, release);
    };
    let (handled, ()) = tokio::join!(consume, erase);
    assert_eq!(handled.unwrap(), 1);
    let texts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.event_recipients WHERE decision::text LIKE '%ZQX%'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(texts, 0);
}

/// A run that read a Ticket which is erased before the run records what it read records nothing.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_run_records_nothing_of_a_ticket_erased_under_it(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Home").await;
    let owner = env.owner.clone();
    rule(&env, &project, "tell", &owner, "about {{ticket.title}}").await;
    env.deliver().await;
    let ticket = id_of(
        &env.ticket(
            &project,
            json!({"title": "ZQX-title", "hierarchyKind": "TASK"}),
        )
        .await,
    );
    let registry = penfii_core::consumers::registry(None, None);
    penfii_core::events::run_until_idle(&env.pool, &registry)
        .await
        .unwrap();
    let ticket_id: Uuid = ticket.parse().unwrap();
    // As an erasure does: the Ticket's row is taken first.
    let mut erasing = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.tickets WHERE id = $1 FOR UPDATE")
        .bind(ticket_id)
        .execute(&mut *erasing)
        .await
        .unwrap();
    let done = AtomicBool::new(false);
    let run = async {
        let ran = penfii_core::automation::runner::run_pending(&env.pool, None, None).await;
        done.store(true, Ordering::SeqCst);
        ran
    };
    let erase = async {
        finished_or_blocked(&env.pool, &done).await;
        sqlx::query(
            "UPDATE penfii.tickets SET trashed_at = now(), purged_at = now(), title = '' WHERE id = $1",
        )
        .bind(ticket_id)
        .execute(&mut *erasing)
        .await
        .unwrap();
        erasing.commit().await.unwrap();
    };
    let (ran, ()) = tokio::join!(run, erase);
    assert_eq!(ran.unwrap(), 1);
    let recorded: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.automation_run_steps WHERE params_resolved IS NOT NULL",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(recorded, 0);
}

/// Removing the reasons of a waiver recorded in another Project leaves the deletion's own Project open to it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_waiver_of_another_project_does_not_stop_a_project_from_being_erased(pool: PgPool) {
    let env = setup(pool).await;
    let doomed = env.project("Doomed").await;
    let other = env.project("Other").await;
    let ticket = id_of(
        &env.ticket(&doomed, json!({"title": "goes", "hierarchyKind": "TASK"}))
            .await,
    );
    sqlx::query(
        "INSERT INTO penfii.dependency_waiver_history
             (id, workspace_id, project_id, dependency_id, predecessor_id, successor_id, action, reason, actor_id)
         VALUES ($1, $2, $3, $1, $4, $4, 'WAIVED', 'ZQX-reason', $5)",
    )
    .bind(Uuid::new_v4())
    .bind(env.ws)
    .bind(other.parse::<Uuid>().unwrap())
    .bind(ticket.parse::<Uuid>().unwrap())
    .bind(env.owner.id)
    .execute(&env.pool)
    .await
    .unwrap();
    env.purge_space("projects", &doomed, "Doomed").await;
}

/// Comments erased again lose the stored answers that held them, and one that an earlier release left with its text
/// loses the text.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn comments_applied_again_lose_their_copies(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let project = env.project("Home").await;
    let ticket = id_of(
        &env.ticket(&project, json!({"title": "stays", "hierarchyKind": "TASK"}))
            .await,
    );
    let doc = env.doc("stays", "stays").await;
    let on_ticket = id_of(
        &env.ok(
            "POST",
            &format!("/v1/tickets/{ticket}/comments"),
            json!({"bodyMd": "ZQX-on-ticket"}),
        )
        .await,
    );
    let on_doc = id_of(
        &env.ok(
            "POST",
            &format!("/v1/docs/{doc}/comments"),
            json!({"bodyMd": "ZQX-on-doc"}),
        )
        .await,
    );
    env.deliver().await;
    // As v0.7.2 left a deleted Doc comment: marked, with its text.
    sql(
        &env.pool,
        "UPDATE penfii.doc_comments SET deleted_at = now() WHERE id = $1",
        &on_doc,
    )
    .await;
    let line = |kind: &str, id: &str| {
        format!(
            "{{\"kind\":\"{kind}\",\"id\":\"{id}\",\"workspaceId\":\"{}\",\"at\":\"2026-01-01T00:00:00.000000Z\"}}\n",
            env.ws
        )
    };
    let list = line("ticketComment", &on_ticket) + &line("docComment", &on_doc);
    operator::apply(&env.pool, &list, true).await.unwrap();
    assert_eq!(leftovers(&env.pool).await, Vec::<String>::new());
}

/// A notice a run sent about one Ticket, with the title of another in its text: erasing the other removes the text,
/// here and from a notice sent before the sources were recorded, and leaves the notice and its neighbours.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn what_a_run_sent_with_an_erased_title_loses_it(pool: PgPool) {
    use penfii_core::erasure::operator;
    let env = setup(pool).await;
    let project = env.project("Home").await;
    let searched = id_of(
        &env.ticket(
            &project,
            json!({"title": "ZQX-searched", "hierarchyKind": "TASK", "priority": "HIGH"}),
        )
        .await,
    );
    env.deliver().await;
    let owner = env.owner.clone();
    rule(&env, &project, "plain", &owner, "a neighbour").await;
    rule_searching(&env, &project, "search", &owner, "open: {{search.list}}").await;
    env.deliver().await;
    env.ticket(
        &project,
        json!({"title": "low", "hierarchyKind": "TASK", "priority": "LOW"}),
    )
    .await;
    env.deliver().await;

    let texts = async |like: &str| -> (i64, i64) {
        let count = async |table: &str, column: &str| -> i64 {
            sqlx::query_scalar(&format!(
                "SELECT count(*) FROM penfii.{table} WHERE {column}::text LIKE $1"
            ))
            .bind(format!("%{like}%"))
            .fetch_one(&env.pool)
            .await
            .unwrap()
        };
        (
            count("domain_events", "facts").await,
            count("event_recipients", "decision").await,
        )
    };
    assert_eq!(texts("open: ").await, (1, 1), "the rule sent the title");
    assert_eq!(texts("a neighbour").await, (1, 1));
    env.purge_ticket(&searched).await;
    assert_eq!(texts("ZQX").await, (0, 0));
    assert_eq!(texts("a neighbour").await, (1, 1));
    let notices: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.inbox_items i JOIN penfii.domain_events e USING (event_id)
         WHERE e.event_kind = 'automation.notice'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(notices, 2, "the notices themselves stay");

    // As an earlier release left it: the text, and no record of where it came from.
    for statement in [
        "UPDATE penfii.domain_events SET facts = (facts - 'sources') || '{\"text\": \"open: ZQX-old\"}'
         WHERE event_kind = 'automation.notice' AND NOT facts ? 'text'",
        "UPDATE penfii.event_recipients SET decision = decision || '{\"text\": \"open: ZQX-old\"}'
         WHERE notification_kind = 'automation.notice' AND NOT decision ? 'text'",
    ] {
        sqlx::query(statement).execute(&env.pool).await.unwrap();
    }
    let dry = operator::scrub(&env.pool, false).await.unwrap();
    assert_eq!(texts("ZQX-old").await, (1, 1), "{dry:?}");
    let done = operator::scrub(&env.pool, true).await.unwrap();
    assert_eq!(
        done.left_behind["sentCopies"],
        dry.left_behind["sentCopies"]
    );
    assert_eq!(texts("ZQX").await, (0, 0), "{done:?}");
    assert_eq!(texts("a neighbour").await, (1, 1));

    // The source went with its Project: no row is left to say that it was erased.
    for statement in [
        "UPDATE penfii.domain_events SET facts = facts || jsonb_build_object('text', 'open: ZQX-gone',
             'sources', jsonb_build_array(gen_random_uuid()))
         WHERE event_kind = 'automation.notice' AND NOT facts ? 'text'",
        "UPDATE penfii.event_recipients SET decision = decision || '{\"text\": \"open: ZQX-gone\"}'
         WHERE notification_kind = 'automation.notice' AND NOT decision ? 'text'",
    ] {
        sqlx::query(statement).execute(&env.pool).await.unwrap();
    }
    let dry = operator::scrub(&env.pool, false).await.unwrap();
    assert_eq!(texts("ZQX-gone").await, (1, 1), "{dry:?}");
    let done = operator::scrub(&env.pool, true).await.unwrap();
    assert_eq!(
        done.left_behind["sentCopies"],
        dry.left_behind["sentCopies"]
    );
    assert_eq!(
        done.left_behind["sentCopies"]["notifications"], 1,
        "{done:?}"
    );
    assert_eq!(texts("ZQX").await, (0, 0), "{done:?}");
    assert_eq!(texts("a neighbour").await, (1, 1));
}

async fn rule_searching(env: &Env, project: &str, name: &str, recipient: &Person, text: &str) {
    rule_with(
        env,
        project,
        name,
        recipient,
        text,
        Some(json!({"limit": 20, "filter": {"op": "all", "children": [
            {"field": "priority", "operator": "is", "value": "HIGH"}]}})),
    )
    .await;
}

/// Rows written past their foreign keys: only what the two searches read matters.
async fn seed_sent_copies(conn: &mut PgConnection) -> (Uuid, Vec<Uuid>, Uuid, Vec<Uuid>) {
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *conn)
        .await
        .unwrap();
    let (workspace, ticket, channel) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let other = Uuid::new_v4();
    let mut expected = Vec::new();
    // An old notice (no `sources`) is tied to its Ticket through the step of its key: by the step's target, the
    // run's target or what the step read.
    for (by_step, by_run, by_source, key) in [
        (true, false, false, "old-step"),
        (false, true, false, "old-run"),
        (false, false, true, "old-source"),
        (false, false, false, "old-other"),
    ] {
        let run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO penfii.automation_runs(id,workspace_id,rule_id,version_id,trigger_kind,dedupe_key,target_ticket_id)
             VALUES($1,$2,$1,$1,'MANUAL',$3,$4)",
        )
        .bind(run)
        .bind(workspace)
        .bind(key)
        .bind(if by_run { ticket } else { other })
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO penfii.automation_run_steps(run_id,step_no,branch_index,action_kind,params,idempotency_key,
                                                     target_ticket_id,source_ticket_ids)
             VALUES($1,0,0,'NOTIFY','{}',$2,$3,$4)",
        )
        .bind(run)
        .bind(key)
        .bind(if by_step { ticket } else { other })
        .bind(vec![if by_source { ticket } else { other }])
        .execute(&mut *conn)
        .await
        .unwrap();
    }
    let notice = "automation.notice";
    let stopped = "automation.rule_suspended";
    for (kind, space, facts, found) in [
        (
            notice,
            workspace,
            json!({"text": "t", "sources": [ticket]}),
            true,
        ),
        (
            notice,
            workspace,
            json!({"text": "t", "sources": [other]}),
            false,
        ),
        // A notice with `sources` is not looked up through its step.
        (
            notice,
            workspace,
            json!({"text": "t", "sources": [], "key": "old-step"}),
            false,
        ),
        (
            notice,
            workspace,
            json!({"text": "t", "key": "old-step"}),
            true,
        ),
        (
            notice,
            workspace,
            json!({"text": "t", "key": "old-run"}),
            true,
        ),
        (
            notice,
            workspace,
            json!({"text": "t", "key": "old-source"}),
            true,
        ),
        (
            notice,
            workspace,
            json!({"text": "t", "key": "old-other"}),
            false,
        ),
        // Its text is already gone.
        (notice, workspace, json!({"sources": [ticket]}), false),
        (
            notice,
            other,
            json!({"text": "t", "sources": [ticket]}),
            false,
        ),
        (
            stopped,
            workspace,
            json!({"targetChannelId": channel, "targetChannelName": "c"}),
            true,
        ),
        (
            stopped,
            workspace,
            json!({"targetChannelId": other, "targetChannelName": "c"}),
            false,
        ),
        (
            stopped,
            workspace,
            json!({"targetChannelId": channel}),
            false,
        ),
        (
            "ticket.updated",
            workspace,
            json!({"text": "t", "sources": [ticket]}),
            false,
        ),
    ] {
        let event = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO penfii.domain_events(event_id,workspace_id,target_kind,target_id,event_kind,actor_kind,command_id,facts)
             VALUES($1,$2,'TICKET',$1,$3,'SYSTEM',$1,$4)",
        )
        .bind(event)
        .bind(space)
        .bind(kind)
        .bind(facts)
        .execute(&mut *conn)
        .await
        .unwrap();
        if found {
            expected.push(event);
        }
    }
    expected.sort();
    (workspace, vec![ticket], channel, expected)
}

/// The search for sent copies and the one for runs happen on every permanent deletion, so neither may read all of the
/// event history or of the recorded steps. With sequential scans priced out, the planner takes one only where no
/// index serves the query, whatever the size of the tables.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_search_for_sent_copies_finds_every_case_through_its_indexes(pool: PgPool) {
    penfii_core::apply_migrations(&pool).await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    let (workspace, tickets, channel, expected) = seed_sent_copies(&mut tx).await;
    let text = vec![tickets[0].to_string()];
    let all = vec![tickets[0].to_string(), channel.to_string()];
    let mut found: Vec<Uuid> = sqlx::query_scalar(penfii_core::erasure::SENT_EVENTS_SQL)
        .bind(workspace)
        .bind(&text)
        .bind(&tickets)
        .bind(&all)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    found.sort();
    assert_eq!(found, expected);

    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .unwrap();
    let sent: Vec<String> = sqlx::query_scalar(&format!(
        "EXPLAIN {}",
        penfii_core::erasure::SENT_EVENTS_SQL
    ))
    .bind(workspace)
    .bind(&text)
    .bind(&tickets)
    .bind(&all)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    let runs: Vec<String> = sqlx::query_scalar(&format!(
        "EXPLAIN {}",
        penfii_core::erasure::AUTOMATION_RUNS_SQL
    ))
    .bind(&tickets)
    .bind(&tickets)
    .bind(vec!["TICKET"])
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    for plan in [sent.join("\n"), runs.join("\n")] {
        assert!(!plan.contains("Seq Scan on domain_events"), "{plan}");
        assert!(!plan.contains("Seq Scan on automation_run"), "{plan}");
    }
}
