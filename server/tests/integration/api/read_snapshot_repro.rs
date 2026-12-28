//! A read made of several statements checks rights in one and reads content in the next ones. A change that commits
//! between them must not put content in front of a person who may no longer, or could never, read it.
//!
//! Each test fixes the order: the reader's connections wait inside their first look at one table, after that statement
//! has its snapshot, until the change has committed.

use super::automation_rules::make_rule;
use super::docs::{api, doc_with, make_doc};
use super::inbox::{member, send_doc};
use super::{World, channel, grant, invite_member, make_ticket, new_project, post_as, workspace};
use crate::common::{request, send};
use axum::http::StatusCode;
use penfii_core::automation::rules;
use penfii_core::{conversation, docs, planning, references, work};
use serde_json::{Value, json};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, raw_sql};
use uuid::Uuid;

const GATE: i64 = 71_001;

/// A write of the owner's, with an `Idempotency-Key` for the commands that need one.
async fn keyed(world: &World, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = Uuid::new_v4().to_string();
    let cookie = Some(world.owner_cookie.as_str());
    let write = request(method, path, cookie, Some(&key), body);
    let reply = send(&world.app, write).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

/// `penfii.<table>` becomes a view that asks for the gate in every statement of a gated connection that looks at it.
/// Everyone else reads and writes the rows as before. Returns the gated connections.
async fn gate(world: &World, table: &str) -> PgPool {
    raw_sql(&format!(
        "CREATE FUNCTION penfii.qa_gate() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
         BEGIN
             IF current_setting('application_name') = 'qa-gated' THEN
                 PERFORM pg_advisory_xact_lock_shared({GATE});
             END IF;
             RETURN true;
         END $$;
         CREATE SCHEMA qa_rows;
         ALTER TABLE penfii.{table} SET SCHEMA qa_rows;
         CREATE VIEW penfii.{table} AS SELECT * FROM qa_rows.{table} WHERE (SELECT penfii.qa_gate());"
    ))
    .execute(&world.pool)
    .await
    .unwrap();
    PgPoolOptions::new()
        .max_connections(2)
        .connect_with(
            (*world.pool.connect_options())
                .clone()
                .application_name("qa-gated"),
        )
        .await
        .unwrap()
}

/// Runs `read` on the gated connections and `change` after the read's first look at the table and before its next.
async fn with_change_during<T: Send + 'static>(
    world: &World,
    read: impl Future<Output = T> + Send + 'static,
    change: impl Future<Output = ()>,
) -> T {
    let mut held = world.pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
    let read = tokio::spawn(read);
    while !read.is_finished() {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND application_name = 'qa-gated' AND wait_event_type = 'Lock'",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting > 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(!read.is_finished(), "the read did not stop at the gate");
    change.await;
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(GATE)
        .execute(&mut *held)
        .await
        .unwrap();
    read.await.unwrap()
}

async fn label(world: &World, project: &str, name: &str) -> String {
    let path = format!("/v1/projects/{project}/labels");
    let body = Some(json!({"name": name}));
    let (status, value) = api(world, "POST", &world.owner_cookie, &path, body).await;
    assert_eq!(status, StatusCode::CREATED, "{value}");
    value["id"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_moved_while_it_is_read_shows_nothing_of_the_new_project(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = world.workspace_id;
    let (a, _) = new_project(&world, ws, "Source").await;
    let (b, _) = new_project(&world, ws, "Closed to the reader").await;
    let (reader, _) = invite_member(&world, ws, "MEMBER").await;
    grant(&world, &a, reader, "EDITOR").await;
    let from = label(&world, &a, "plain").await;
    let to = label(&world, &b, "qa-secret-label").await;
    let (status, ticket) = make_ticket(
        &world,
        &a,
        &Uuid::new_v4().to_string(),
        json!({"title": "Travels", "hierarchyKind": "TASK", "labelIds": [from]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let id = Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
    let gated = gate(&world, "tickets").await;

    let read = async move { work::get_ticket(&gated, reader, id).await };
    let result = with_change_during(&world, read, async {
        let (status, moved) = post_as(
            &world,
            &world.owner_cookie,
            &format!("/v1/tickets/{id}/commands/move-to-project"),
            "qa-move",
            json!({"targetProjectId": b, "expectedRevision": ticket["revisionNo"], "labelMap": {from.clone(): to}}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{moved}");
    })
    .await;

    if let Ok(read) = result {
        let read = format!("{read:?}");
        assert!(!read.contains("qa-secret-label"), "{read}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_sent_after_a_person_left_is_not_in_their_read(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "qa-repro-messages").await;
    let (reader, _) = member(&world, ws, "qa-reader").await;
    let room = channel(&world, ws, "qa-room", "PRIVATE").await;
    let owner = world.owner_cookie.clone();
    let membership = format!("/v1/channels/{room}/members/{reader}");
    let (status, added) = api(
        &world,
        "PUT",
        &owner,
        &membership,
        Some(json!({"role": "MEMBER"})),
    )
    .await;
    assert!(status.is_success(), "{added}");
    send_doc(&world, &owner, room, json!("before"), None, None).await;
    let gated = gate(&world, "conversations").await;

    let read =
        async move { conversation::list_messages(&gated, reader, room, None, None, None).await };
    let result = with_change_during(&world, read, async {
        let (status, removed) = api(&world, "DELETE", &owner, &membership, None).await;
        assert!(status.is_success(), "{removed}");
        send_doc(&world, &owner, room, json!("qa-after-removal"), None, None).await;
    })
    .await;

    if let Ok(messages) = result {
        let read = serde_json::to_string(&messages).unwrap();
        assert!(!read.contains("qa-after-removal"), "{read}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reply_sent_after_a_person_left_is_not_in_their_read_of_the_thread(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "qa-repro-messages").await;
    let (reader, _) = member(&world, ws, "qa-reader").await;
    let room = channel(&world, ws, "qa-room", "PRIVATE").await;
    let owner = world.owner_cookie.clone();
    let membership = format!("/v1/channels/{room}/members/{reader}");
    let (status, added) = api(
        &world,
        "PUT",
        &owner,
        &membership,
        Some(json!({"role": "MEMBER"})),
    )
    .await;
    assert!(status.is_success(), "{added}");
    let root = send_doc(&world, &owner, room, json!("before"), None, None).await;
    let root = Uuid::parse_str(root["id"].as_str().unwrap()).unwrap();
    let gated = gate(&world, "conversations").await;

    let read =
        async move { conversation::list_thread(&gated, reader, root, None, None, None).await };
    let result = with_change_during(&world, read, async {
        let (status, removed) = api(&world, "DELETE", &owner, &membership, None).await;
        assert!(status.is_success(), "{removed}");
        send_doc(
            &world,
            &owner,
            room,
            json!("qa-after-removal"),
            Some(root),
            None,
        )
        .await;
    })
    .await;

    if let Ok(messages) = result {
        let read = serde_json::to_string(&messages).unwrap();
        assert!(!read.contains("qa-after-removal"), "{read}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_written_after_a_person_lost_the_page_is_not_in_their_read(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "qa-repro-comments").await;
    let (reader, _) = member(&world, ws, "qa-reader").await;
    let owner = world.owner_cookie.clone();
    let page: Value = make_doc(
        &world,
        &owner,
        ws,
        "Restricted",
        json!({"visibility": "RESTRICTED", "participants": [{"userId": reader, "role": "VIEWER"}]}),
    )
    .await;
    let id = Uuid::parse_str(page["id"].as_str().unwrap()).unwrap();
    let gated = gate(&world, "doc_pages").await;

    let read = async move { docs::list_comments(&gated, reader, id, None, None).await };
    let result = with_change_during(&world, read, async {
        let path = format!("/v1/docs/{id}/participants");
        let body = Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]}));
        let (status, removed) = api(&world, "PUT", &owner, &path, body).await;
        assert!(status.is_success(), "{removed}");
        let path = format!("/v1/docs/{id}/comments");
        let body = Some(json!({"bodyMd": "qa-after-removal"}));
        let (status, written) = api(&world, "POST", &owner, &path, body).await;
        assert!(status.is_success(), "{written}");
    })
    .await;

    if let Ok(comments) = result {
        assert!(
            !comments.to_string().contains("qa-after-removal"),
            "{comments}"
        );
    }
}

/// A Ticket whose reader has one role, in its Project.
struct Reading {
    world: World,
    gated: PgPool,
    project: String,
    reader: Uuid,
    ticket: Uuid,
}

impl Reading {
    async fn new(pool: PgPool) -> Reading {
        let world = World::new(pool).await;
        let ws = world.workspace_id;
        let (project, _) = new_project(&world, ws, "Read").await;
        let (reader, _) = invite_member(&world, ws, "MEMBER").await;
        grant(&world, &project, reader, "EDITOR").await;
        let (status, ticket) = make_ticket(
            &world,
            &project,
            &Uuid::new_v4().to_string(),
            json!({"title": "Read me", "hierarchyKind": "TASK"}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{ticket}");
        let ticket = Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
        let gated = gate(&world, "project_user_grants").await;
        Reading {
            world,
            gated,
            project,
            reader,
            ticket,
        }
    }

    async fn owner(&self, method: &str, path: &str, body: Option<Value>) -> Value {
        keyed(&self.world, method, path, body).await
    }

    /// Runs `read` with the gate; meanwhile the reader loses the Project and the owner writes with `write`. The answer
    /// is a refusal or what the reader was shown before: nothing written since.
    async fn check<T, F>(&self, read: impl Fn(PgPool) -> F, write: impl Future<Output = ()>)
    where
        T: std::fmt::Debug + Send + 'static,
        F: Future<Output = Result<T, penfii_core::CoreError>> + Send + 'static,
    {
        let seen = read(self.world.pool.clone()).await.unwrap();
        let result = with_change_during(&self.world, read(self.gated.clone()), async {
            let path = format!("/v1/projects/{}/grants/{}", self.project, self.reader);
            self.owner("DELETE", &path, None).await;
            write.await;
        })
        .await;
        if let Ok(read) = result {
            assert_eq!(format!("{read:?}"), format!("{seen:?}"));
        }
    }

    async fn retitle(&self) {
        let path = format!("/v1/tickets/{}", self.ticket);
        let now = self.owner("GET", &path, None).await;
        let body = json!({"expectedRevision": now["revisionNo"], "title": "qa-after title"});
        self.owner("PATCH", &path, Some(body)).await;
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_comments(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { work::comments(&db, who, ticket).await },
        async {
            let path = format!("/v1/tickets/{ticket}/comments");
            at.owner("POST", &path, Some(json!({"bodyMd": "qa-after comment"})))
                .await;
        },
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_activity(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { work::ticket_activity(&db, who, ticket, None, None).await },
        at.retitle(),
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_revisions(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { work::revisions(&db, who, ticket, None, None).await },
        at.retitle(),
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_revision(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { work::revision_detail(&db, who, ticket, 1).await },
        at.retitle(),
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_children(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { work::children(&db, who, ticket).await },
        async {
            let (status, child) = make_ticket(
                &at.world,
                &at.project,
                "qa-child",
                json!({"title": "qa-after child", "hierarchyKind": "SUBTASK", "parentId": ticket}),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{child}");
        },
    )
    .await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn project_activity(pool: PgPool) {
    let at = Reading::new(pool).await;
    let who = at.reader;
    let project = Uuid::parse_str(&at.project).unwrap();
    at.check(
        |db| async move { work::activity(&db, who, project).await },
        at.retitle(),
    )
    .await;
}

/// A private channel with the reader in it and one message of the owner's.
async fn room_of(world: &World) -> (Uuid, Uuid, Uuid, Uuid) {
    let ws = workspace(world, &format!("qa-repro-{}", Uuid::new_v4())).await;
    let (reader, _) = member(world, ws, "qa-reader").await;
    let room = channel(world, ws, "qa-room", "PRIVATE").await;
    let owner = &world.owner_cookie;
    let membership = format!("/v1/channels/{room}/members/{reader}");
    let (status, added) = api(
        world,
        "PUT",
        owner,
        &membership,
        Some(json!({"role": "MEMBER"})),
    )
    .await;
    assert!(status.is_success(), "{added}");
    let first = send_doc(world, owner, room, json!("first"), None, None).await;
    let first = Uuid::parse_str(first["id"].as_str().unwrap()).unwrap();
    (ws, room, reader, first)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn channel_change_feed(pool: PgPool) {
    let world = World::new(pool).await;
    let (_, room, reader, _) = room_of(&world).await;
    let seen = conversation::queries::list_changes(&world.pool, reader, room, None, None)
        .await
        .unwrap();
    let gated = gate(&world, "conversations").await;
    let read =
        async move { conversation::queries::list_changes(&gated, reader, room, None, None).await };
    let result = with_change_during(&world, read, async {
        let owner = world.owner_cookie.clone();
        let path = format!("/v1/channels/{room}/members/{reader}");
        let (status, removed) = api(&world, "DELETE", &owner, &path, None).await;
        assert!(status.is_success(), "{removed}");
        send_doc(&world, &owner, room, json!("qa-after"), None, None).await;
    })
    .await;
    if let Ok(changes) = result {
        // A change carries no text: what was not there before the removal must not be there.
        assert_eq!(format!("{changes:?}"), format!("{seen:?}"));
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn message_history_for_an_auditor(pool: PgPool) {
    let world = World::new(pool).await;
    let (_, room, reader, message) = room_of(&world).await;
    sqlx::query("INSERT INTO penfii.channel_content_auditors(channel_id,user_id) VALUES($1,$2)")
        .bind(room)
        .bind(reader)
        .execute(&world.pool)
        .await
        .unwrap();
    let gated = gate(&world, "channel_content_auditors").await;
    let read = async move { conversation::message_history(&gated, reader, message).await };
    let result = with_change_during(&world, read, async {
        sqlx::query("DELETE FROM penfii.channel_content_auditors WHERE user_id=$1")
            .bind(reader)
            .execute(&world.pool)
            .await
            .unwrap();
        for (version, body) in [(1, "qa-after one"), (2, "qa-after two")] {
            let path = format!("/v1/messages/{message}");
            let body = json!({"expectedVersion": version, "bodyMd": body});
            keyed(&world, "PATCH", &path, Some(body)).await;
        }
    })
    .await;
    if let Ok(history) = result {
        let read = format!("{history:?}");
        assert!(!read.contains("qa-after"), "{read}");
    }
}

/// A Workspace with a template and a reader who is then removed from it, while the owner writes with `write`.
async fn template_check(pool: PgPool, list: bool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "qa-repro-templates").await;
    let (reader, _) = member(&world, ws, "qa-reader").await;
    let owner = world.owner_cookie.clone();
    let templates = format!("/v1/workspaces/{ws}/doc-templates");
    let doc = make_doc(&world, &owner, ws, "First", json!({})).await;
    let body = Some(json!({"name": "Plan", "fromDocId": doc["id"]}));
    let (status, template) = api(&world, "POST", &owner, &templates, body).await;
    assert!(status.is_success(), "{template}");
    let id = Uuid::parse_str(template["id"].as_str().unwrap()).unwrap();
    let gated = gate(&world, "workspace_members").await;
    let read = async move {
        if list {
            docs::list_templates(&gated, reader, ws).await
        } else {
            docs::get_template(&gated, reader, ws, id).await
        }
    };
    let result = with_change_during(&world, read, async {
        let path = format!("/v1/workspaces/{ws}/members/{reader}");
        let (status, removed) = api(&world, "DELETE", &owner, &path, None).await;
        assert!(status.is_success(), "{removed}");
        let (status, written) = if list {
            let body = Some(json!({"name": "qa-after template", "fromDocId": doc["id"]}));
            api(&world, "POST", &owner, &templates, body).await
        } else {
            let path = format!("{templates}/{id}");
            let body = Some(
                json!({"expectedVersion": template["version"], "name": "Plan", "contentMd": "qa-after text"}),
            );
            api(&world, "PATCH", &owner, &path, body).await
        };
        assert!(status.is_success(), "{written}");
    })
    .await;
    if let Ok(read) = result {
        assert!(!read.to_string().contains("qa-after"), "{read}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn template_list(pool: PgPool) {
    template_check(pool, true).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn one_template(pool: PgPool) {
    template_check(pool, false).await;
}

/// Stands for the Project reads of a Ticket's surroundings: child candidates, Ticket templates and pins.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_dependencies(pool: PgPool) {
    let at = Reading::new(pool).await;
    let (who, ticket) = (at.reader, at.ticket);
    at.check(
        |db| async move { planning::ticket_dependencies(&db, who, ticket).await },
        async {
            let (status, first) = make_ticket(
                &at.world,
                &at.project,
                "qa-first",
                json!({"title": "qa-after predecessor", "hierarchyKind": "TASK"}),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{first}");
            let path = format!("/v1/tickets/{ticket}/dependencies");
            at.owner("POST", &path, Some(json!({"predecessorId": first["id"]})))
                .await;
        },
    )
    .await;
}

/// Stands for the planning and report reads: Sprint results and report, and the Tickets of a scope.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn project_planning(pool: PgPool) {
    let at = Reading::new(pool).await;
    let who = at.reader;
    let project = Uuid::parse_str(&at.project).unwrap();
    at.check(
        |db| async move { planning::project_planning(&db, who, project).await },
        async {
            let path = format!("/v1/projects/{project}/milestones");
            at.owner("POST", &path, Some(json!({"name": "qa-after milestone"})))
                .await;
        },
    )
    .await;
}

/// Stands for the automation reads: a rule, its versions, its runs and one run.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rule_list_for_a_workspace_admin(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = world.workspace_id;
    let (project, _) = new_project(&world, ws, "Ruled").await;
    let (reader, _) = invite_member(&world, ws, "ADMIN").await;
    let gated = gate(&world, "workspace_members").await;
    let read = async move { rules::list_rules(&gated, reader, ws, None, None, None).await };
    let result = with_change_during(&world, read, async {
        let path = format!("/v1/workspaces/{ws}/members/{reader}");
        keyed(&world, "PATCH", &path, Some(json!({"role": "MEMBER"}))).await;
        make_rule(&world, world.owner_id, &project, "qa-after rule").await;
    })
    .await;
    if let Ok(read) = result {
        let read = format!("{read:?}");
        assert!(!read.contains("qa-after"), "{read}");
    }
}

/// Stands for the Inbox and the references of a Doc: both check, then read titles.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_references(pool: PgPool) {
    let world = World::new(pool).await;
    let ws = workspace(&world, "qa-repro-references").await;
    let (reader, _) = member(&world, ws, "qa-reader").await;
    let owner = world.owner_cookie.clone();
    let people = json!([
        {"userId": world.owner_id, "role": "MANAGER"},
        {"userId": reader, "role": "VIEWER"},
    ]);
    let extra = json!({"visibility": "RESTRICTED", "participants": people});
    let doc = make_doc(&world, &owner, ws, "Restricted", extra).await;
    let id = Uuid::parse_str(doc["id"].as_str().unwrap()).unwrap();
    let gated = gate(&world, "doc_page_participants").await;
    let read = async move { references::for_doc(&gated, reader, id, None, None, None).await };
    let result = with_change_during(&world, read, async {
        let path = format!("/v1/docs/{id}/participants");
        let body = Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]}));
        let (status, removed) = api(&world, "PUT", &owner, &path, body).await;
        assert!(status.is_success(), "{removed}");
        let link = json!([{
            "id": "a", "type": "paragraph", "props": {},
            "content": [{"type": "reference", "props": {"kind": "DOC", "id": id}}],
            "children": [],
        }]);
        let body = crate::common::md_doc(&doc_with(link), true);
        let extra = json!({"contentMd": body});
        make_doc(&world, &owner, ws, "qa-after source", extra).await;
    })
    .await;
    if let Ok(read) = result {
        assert!(!read.to_string().contains("qa-after"), "{read}");
    }
}
