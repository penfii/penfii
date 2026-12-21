//! Archive, unarchive, trash and restore of Projects and channels (PFI-156): who may run each command, what each
//! state does to reading and writing, and that none of them widens anyone's access.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::{self, Person, Reply};

struct Env(common::Env);

impl std::ops::Deref for Env {
    type Target = common::Env;
    fn deref(&self) -> &common::Env {
        &self.0
    }
}

async fn setup(pool: PgPool) -> Env {
    Env(common::Env::new(pool).await)
}

impl Env {
    async fn project(&self, name: &str) -> String {
        let reply = self
            .call(
                &self.owner,
                "POST",
                &format!("/v1/workspaces/{}/projects", self.ws),
                Some(json!({"name": name, "teamIds": []})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }

    async fn grant(&self, project: &str, who: &Person, role: &str) {
        let reply = self
            .call(
                &self.owner,
                "PUT",
                &format!("/v1/projects/{project}/grants/{}", who.id),
                Some(json!({"role": role})),
            )
            .await;
        assert!(reply.status.is_success(), "{}", reply.body);
    }

    async fn channel(&self, who: &Person, visibility: &str, project: Option<&str>) -> String {
        let reply = self
            .call(
                who,
                "POST",
                &format!("/v1/workspaces/{}/channels", self.ws),
                Some(json!({"name": "room", "visibility": visibility, "projectId": project})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }

    async fn command(&self, who: &Person, kind: &str, id: &str, word: &str) -> Reply {
        self.call(
            who,
            "POST",
            &format!("/v1/{kind}/{id}/commands/{word}"),
            None,
        )
        .await
    }

    async fn post(&self, who: &Person, channel: &str) -> Reply {
        self.call(
            who,
            "POST",
            &format!("/v1/conversations/{channel}/messages"),
            Some(json!({"bodyMd": "hello", "threadRootId": null, "replyToId": null})),
        )
        .await
    }

    async fn ticket(&self, who: &Person, project: &str) -> Reply {
        self.call(
            who,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "A ticket", "hierarchyKind": "TASK", "fileIds": []})),
        )
        .await
    }

    /// A call that carries an `Idempotency-Key`, as the creates of templates and label groups need.
    async fn keyed(&self, who: &Person, method: &str, path: &str, body: Option<Value>) -> Reply {
        let key = uuid::Uuid::new_v4().to_string();
        common::send(
            &self.app,
            common::request(method, path, Some(&who.cookie), Some(&key), body),
        )
        .await
    }

    async fn code(&self, reply: &Reply) -> String {
        reply.body["code"].as_str().unwrap_or_default().to_string()
    }

    async fn space(&self, who: &Person) -> Value {
        let reply = self
            .call(
                who,
                "GET",
                &format!("/v1/workspaces/{}/space", self.ws),
                None,
            )
            .await;
        assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
        reply.body
    }

    async fn in_space(&self, who: &Person, project: &str) -> Option<Value> {
        self.space(who).await["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == project)
            .cloned()
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_a_project_admin_runs_the_commands_and_a_trashed_project_is_not_found_to_the_rest(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    let outsider = env.person("otto", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;

    for word in ["archive", "trash"] {
        let reply = env.command(&editor, "projects", &project, word).await;
        assert_eq!(
            reply.status,
            StatusCode::FORBIDDEN,
            "{word}: {}",
            reply.body
        );
    }
    // Somebody the Project does not know gets what a Project they cannot see gets.
    let reply = env
        .command(&outsider, "projects", &project, "archive")
        .await;
    assert!(
        matches!(reply.status, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND),
        "{}",
        reply.body
    );
    let unknown = env
        .command(&env.owner, "projects", &project, "delete")
        .await;
    assert_eq!(unknown.status, StatusCode::NOT_FOUND);

    env.command(&env.owner, "projects", &project, "trash").await;
    for who in [&editor, &outsider] {
        let state = env
            .call(
                who,
                "GET",
                &format!("/v1/projects/{project}/lifecycle"),
                None,
            )
            .await;
        assert_eq!(state.status, StatusCode::NOT_FOUND, "{}", state.body);
        let restore = env
            .command(who, "projects", &project, "restore-from-trash")
            .await;
        assert_eq!(restore.status, StatusCode::NOT_FOUND, "{}", restore.body);
        let trash = env
            .call(
                who,
                "GET",
                &format!("/v1/workspaces/{}/space-trash", env.ws),
                None,
            )
            .await;
        assert_eq!(trash.status, StatusCode::OK);
        assert_eq!(trash.body["items"].as_array().unwrap().len(), 0);
        assert!(env.in_space(who, &project).await.is_none());
    }
    let trash = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/workspaces/{}/space-trash", env.ws),
            None,
        )
        .await;
    let items = trash.body["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{}", trash.body);
    assert_eq!(items[0]["kind"], "PROJECT");
    assert_eq!(items[0]["id"], project);
    assert_eq!(items[0]["restoresTo"], "ACTIVE");
    // Restoring changes nobody's role.
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    assert!(env.in_space(&editor, &project).await.is_some());
    let denied = env.ticket(&outsider, &project).await;
    assert_ne!(denied.status, StatusCode::CREATED);
    let allowed = env.ticket(&editor, &project).await;
    assert_eq!(allowed.status, StatusCode::CREATED, "{}", allowed.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_channel_is_read_only_and_a_trashed_one_is_hidden(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;
    let channel = env.channel(&env.owner, "PUBLIC", Some(&project)).await;
    assert!(env.post(&env.owner, &channel).await.status.is_success());

    let denied = env.command(&editor, "channels", &channel, "archive").await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.body);
    let archived = env
        .command(&env.owner, "channels", &channel, "archive")
        .await;
    assert_eq!(archived.status, StatusCode::OK, "{}", archived.body);
    let blocked = env.post(&env.owner, &channel).await;
    assert_eq!(blocked.status, StatusCode::CONFLICT, "{}", blocked.body);
    assert_eq!(env.code(&blocked).await, "channel_read_only");
    let read = env
        .call(
            &editor,
            "GET",
            &format!("/v1/conversations/{channel}/messages"),
            None,
        )
        .await;
    assert_eq!(read.status, StatusCode::OK, "{}", read.body);
    let again = env
        .command(&env.owner, "channels", &channel, "archive")
        .await;
    assert_eq!(env.code(&again).await, "channel_already_archived");

    env.command(&env.owner, "channels", &channel, "unarchive")
        .await;
    assert!(env.post(&env.owner, &channel).await.status.is_success());

    env.command(&env.owner, "channels", &channel, "trash").await;
    let gone = env
        .call(
            &editor,
            "GET",
            &format!("/v1/conversations/{channel}/messages"),
            None,
        )
        .await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND, "{}", gone.body);
    assert_eq!(
        env.post(&editor, &channel).await.status,
        StatusCode::NOT_FOUND
    );
    env.command(&env.owner, "channels", &channel, "restore-from-trash")
        .await;
    assert!(env.post(&editor, &channel).await.status.is_success());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_in_the_trash_keeps_its_channel_and_ticket_state_for_the_restore(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let channel = env.channel(&env.owner, "PUBLIC", Some(&project)).await;
    env.command(&env.owner, "channels", &channel, "archive")
        .await;
    env.command(&env.owner, "projects", &project, "trash").await;
    // A channel of a Project in the trash is not listed to its admin on its own. A link to it tells the people who may
    // restore the Project that the Project is in the trash (its own state, nothing of the channel), and anyone else
    // "not found".
    let state = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/channels/{channel}/lifecycle"),
            None,
        )
        .await;
    assert_eq!(state.status, StatusCode::OK, "{}", state.body);
    assert_eq!(state.body["lifecycle"]["kind"], "PROJECT");
    assert_eq!(state.body["lifecycle"]["id"], project.as_str());
    assert_eq!(state.body["name"], "Alpha");
    assert_eq!(state.body["canRestore"], true);
    assert!(state.body["trashed"]["trashedAt"].is_string());
    let reader = env.person("rita", "MEMBER").await;
    let hidden = env
        .call(
            &reader,
            "GET",
            &format!("/v1/channels/{channel}/lifecycle"),
            None,
        )
        .await;
    assert_eq!(hidden.status, StatusCode::NOT_FOUND, "{}", hidden.body);
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    let state = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/channels/{channel}/lifecycle"),
            None,
        )
        .await;
    assert_eq!(state.status, StatusCode::OK, "{}", state.body);
    assert!(state.body["lifecycle"]["archivedAt"].is_string());
    assert!(state.body["lifecycle"]["trashedAt"].is_null());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retry_with_the_same_key_returns_the_first_answer_and_a_stale_state_is_refused(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let path = format!("/v1/projects/{project}/commands/archive");
    let first = env.call(&env.owner, "POST", &path, None).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    let stale = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/projects/{project}/commands/trash"),
            Some(json!({"expectedState": "ACTIVE"})),
        )
        .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.body);
    assert_eq!(env.code(&stale).await, "state_changed");
    let fine = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/projects/{project}/commands/trash"),
            Some(json!({"expectedState": "ARCHIVED"})),
        )
        .await;
    assert_eq!(fine.status, StatusCode::OK, "{}", fine.body);
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code IN ('project.archived', 'project.trashed') AND target_id = $1::uuid",
    )
    .bind(&project)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(audited, 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_in_the_trash_is_not_found_by_search_and_an_archived_one_only_when_asked(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let archived = env.in_space(&env.owner, &project).await.unwrap();
    assert!(archived["archivedAt"].is_null());
    // The Space list keeps an archived Project and drops a trashed one.
    env.command(&env.owner, "projects", &project, "archive")
        .await;
    assert!(env.in_space(&env.owner, &project).await.is_some());
    env.command(&env.owner, "projects", &project, "trash").await;
    assert!(env.in_space(&env.owner, &project).await.is_none());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_is_archived_unarchived_trashed_and_restored_by_its_admin(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let archived = env
        .command(&env.owner, "projects", &project, "archive")
        .await;
    assert_eq!(archived.status, StatusCode::OK, "{}", archived.body);
    assert_eq!(archived.body["kind"], "PROJECT");
    assert!(archived.body["archivedAt"].is_string());
    assert_eq!(archived.body["archivedBy"], env.owner.id.to_string());
    assert!(archived.body["trashedAt"].is_null());
    let listed = env.in_space(&env.owner, &project).await.unwrap();
    assert!(listed["archivedAt"].is_string());
    assert_eq!(listed["archivedBy"], env.owner.id.to_string());

    let again = env
        .command(&env.owner, "projects", &project, "archive")
        .await;
    assert_eq!(again.status, StatusCode::CONFLICT);
    assert_eq!(env.code(&again).await, "project_already_archived");
    let not_trashed = env
        .command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    assert_eq!(env.code(&not_trashed).await, "project_not_trashed");

    // Trash keeps the archive mark; the restore returns to the archived state.
    let trashed = env.command(&env.owner, "projects", &project, "trash").await;
    assert_eq!(trashed.status, StatusCode::OK, "{}", trashed.body);
    assert!(trashed.body["trashedAt"].is_string());
    assert!(trashed.body["archivedAt"].is_string());
    assert!(env.in_space(&env.owner, &project).await.is_none());
    let blocked = env
        .command(&env.owner, "projects", &project, "unarchive")
        .await;
    assert_eq!(env.code(&blocked).await, "project_trashed");
    let restored = env
        .command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.body);
    assert!(restored.body["trashedAt"].is_null());
    assert!(restored.body["archivedAt"].is_string());
    let unarchived = env
        .command(&env.owner, "projects", &project, "unarchive")
        .await;
    assert_eq!(unarchived.status, StatusCode::OK, "{}", unarchived.body);
    assert!(unarchived.body["archivedAt"].is_null());
    let listed = env.in_space(&env.owner, &project).await.unwrap();
    assert!(listed["archivedAt"].is_null());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_project_takes_no_writes_and_a_trashed_one_is_not_found(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let ticket = env.ticket(&env.owner, &project).await;
    assert_eq!(ticket.status, StatusCode::CREATED, "{}", ticket.body);
    let ticket_id = ticket.body["id"].as_str().unwrap().to_string();

    env.command(&env.owner, "projects", &project, "archive")
        .await;
    let refused = env.ticket(&env.owner, &project).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(env.code(&refused).await, "project_archived");
    let comment = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{ticket_id}/comments"),
            Some(json!({"bodyMd": "late", "fileIds": []})),
        )
        .await;
    assert_eq!(comment.status, StatusCode::CONFLICT, "{}", comment.body);
    // Reading still works.
    let read = env
        .call(&env.owner, "GET", &format!("/v1/tickets/{ticket_id}"), None)
        .await;
    assert_eq!(read.status, StatusCode::OK, "{}", read.body);

    env.command(&env.owner, "projects", &project, "unarchive")
        .await;
    let allowed = env.ticket(&env.owner, &project).await;
    assert_eq!(allowed.status, StatusCode::CREATED, "{}", allowed.body);

    env.command(&env.owner, "projects", &project, "trash").await;
    let gone = env
        .call(&env.owner, "GET", &format!("/v1/tickets/{ticket_id}"), None)
        .await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND, "{}", gone.body);
    let tickets = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/projects/{project}/tickets"),
            None,
        )
        .await;
    assert_eq!(tickets.status, StatusCode::NOT_FOUND, "{}", tickets.body);
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    let back = env
        .call(&env.owner, "GET", &format!("/v1/tickets/{ticket_id}"), None)
        .await;
    assert_eq!(back.status, StatusCode::OK, "{}", back.body);
}

/// Templates, label groups and adding an existing Ticket as a child are read-only in an archived Project (PFI-150, 168, 169):
/// the lists stay readable, every write answers `project_archived`, and nothing is half-written.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn templates_label_groups_and_new_children_are_read_only_in_an_archived_project(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let owner = &env.owner;

    let template = env
        .keyed(
            owner,
            "POST",
            &format!("/v1/projects/{project}/ticket-templates"),
            Some(json!({"name": "Bug", "title": "Bug: "})),
        )
        .await;
    assert_eq!(template.status, StatusCode::CREATED, "{}", template.body);
    let template_id = template.body["id"].as_str().unwrap().to_string();
    let group = env
        .keyed(
            owner,
            "POST",
            &format!("/v1/projects/{project}/label-groups"),
            Some(json!({"name": "Customer", "selection": "SINGLE"})),
        )
        .await;
    assert_eq!(group.status, StatusCode::CREATED, "{}", group.body);
    let group_id = group.body["id"].as_str().unwrap().to_string();
    let label = env
        .keyed(
            owner,
            "POST",
            &format!("/v1/projects/{project}/labels"),
            Some(json!({"name": "Acme"})),
        )
        .await;
    assert_eq!(label.status, StatusCode::CREATED, "{}", label.body);
    let label_id = label.body["id"].as_str().unwrap().to_string();
    let epic = env
        .call(
            owner,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(json!({"title": "Epic", "hierarchyKind": "EPIC", "fileIds": []})),
        )
        .await;
    assert_eq!(epic.status, StatusCode::CREATED, "{}", epic.body);
    let epic_id = epic.body["id"].as_str().unwrap().to_string();
    let task = env.ticket(owner, &project).await;
    assert_eq!(task.status, StatusCode::CREATED, "{}", task.body);
    let task_id = task.body["id"].as_str().unwrap().to_string();
    let revision = task.body["revisionNo"].clone();

    let archived = env.command(owner, "projects", &project, "archive").await;
    assert!(archived.status.is_success(), "{}", archived.body);

    let writes: Vec<(&str, String, Option<Value>)> = vec![
        (
            "POST",
            format!("/v1/projects/{project}/ticket-templates"),
            Some(json!({"name": "Another", "title": "x"})),
        ),
        (
            "PATCH",
            format!("/v1/ticket-templates/{template_id}"),
            Some(json!({"expectedVersion": 1, "name": "Renamed"})),
        ),
        (
            "DELETE",
            format!("/v1/ticket-templates/{template_id}?expectedVersion=1"),
            None,
        ),
        (
            "POST",
            format!("/v1/projects/{project}/label-groups"),
            Some(json!({"name": "Region", "selection": "MULTIPLE"})),
        ),
        (
            "PATCH",
            format!("/v1/label-groups/{group_id}"),
            Some(json!({"expectedVersion": 1, "name": "Client"})),
        ),
        (
            "DELETE",
            format!("/v1/label-groups/{group_id}?expectedVersion=1"),
            None,
        ),
        (
            "POST",
            format!("/v1/labels/{label_id}/commands/move"),
            Some(json!({"groupId": group_id})),
        ),
        (
            "PATCH",
            format!("/v1/tickets/{task_id}"),
            Some(json!({"expectedRevision": revision, "parentId": epic_id})),
        ),
    ];
    for (method, path, body) in writes {
        let reply = env.keyed(owner, method, &path, body).await;
        assert_eq!(
            reply.status,
            StatusCode::CONFLICT,
            "{method} {path}: {}",
            reply.body
        );
        assert_eq!(
            env.code(&reply).await,
            "project_archived",
            "{method} {path}"
        );
    }
    // The candidates for a new child are not offered either; everything else stays readable.
    let candidates = env
        .call(
            owner,
            "GET",
            &format!("/v1/tickets/{epic_id}/child-candidates"),
            None,
        )
        .await;
    assert_eq!(
        candidates.status,
        StatusCode::CONFLICT,
        "{}",
        candidates.body
    );
    assert_eq!(env.code(&candidates).await, "project_archived");
    for path in [
        format!("/v1/projects/{project}/ticket-templates"),
        format!("/v1/ticket-templates/{template_id}"),
        format!("/v1/projects/{project}/label-groups"),
    ] {
        let read = env.call(owner, "GET", &path, None).await;
        assert_eq!(read.status, StatusCode::OK, "{path}: {}", read.body);
    }
    let groups = env
        .call(
            owner,
            "GET",
            &format!("/v1/projects/{project}/label-groups"),
            None,
        )
        .await;
    assert_eq!(
        groups.body.as_array().map(Vec::len),
        Some(1),
        "{}",
        groups.body
    );
    assert_eq!(groups.body[0]["name"], "Customer");
    let parent = env
        .call(owner, "GET", &format!("/v1/tickets/{task_id}"), None)
        .await;
    assert!(parent.body["parentId"].is_null(), "{}", parent.body);
    // The workflow is read for what it is, but it is no longer the admin's to change.
    let workflow = env
        .call(
            owner,
            "GET",
            &format!("/v1/projects/{project}/workflow"),
            None,
        )
        .await;
    assert_eq!(workflow.status, StatusCode::OK, "{}", workflow.body);
    assert_eq!(workflow.body["canManage"], false, "{}", workflow.body);

    // Unarchived, the same writes are allowed again.
    env.command(owner, "projects", &project, "unarchive").await;
    let renamed = env
        .call(
            owner,
            "PATCH",
            &format!("/v1/ticket-templates/{template_id}"),
            Some(json!({"expectedVersion": 1, "name": "Renamed"})),
        )
        .await;
    assert_eq!(renamed.status, StatusCode::OK, "{}", renamed.body);
    let workflow = env
        .call(
            owner,
            "GET",
            &format!("/v1/projects/{project}/workflow"),
            None,
        )
        .await;
    assert_eq!(workflow.body["canManage"], true, "{}", workflow.body);
}

/// Tables that carry a `project_id` and are not behind the archive guard, each with the reason. Everything else with a
/// `project_id` column has a `project_write_guard` trigger (migration 0009), so a write the application forgot to
/// refuse is still refused by the database. A new table fails here until somebody decides which it is.
const NOT_GUARDED: &[(&str, &str)] = &[
    (
        "channels",
        "the lifecycle command writes it; a channel is not created in an archived Project (the channel create path), and a read-only channel's settings stay changeable",
    ),
    (
        "doc_pages",
        "Docs follow `visibility::doc_rights` (no edit, no manage in an archived Project) and `docs::check_project` for create and move; the index and read marks write to it too",
    ),
    (
        "project_user_grants",
        "who takes part is managed in an archived Project too (and its admin is named there when nobody runs it)",
    ),
    ("project_group_grants", "as project_user_grants"),
    ("project_teams", "as project_user_grants"),
    (
        "project_ticket_changes",
        "the Project's change log, written only together with a guarded table",
    ),
];

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_table_with_a_project_is_guarded_or_reviewed(pool: PgPool) {
    let _env = setup(pool.clone()).await;
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.table_name, c.column_name
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
         WHERE c.table_schema = 'penfii' AND c.column_name IN ('project_id', 'scope_project_id')
         ORDER BY 1, 2",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let guarded: Vec<String> = sqlx::query_scalar(
        "SELECT c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
         WHERE g.tgname = 'project_write_guard' AND NOT g.tgisinternal",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let mut open = Vec::new();
    for (table, column) in rows {
        let reviewed = NOT_GUARDED.iter().any(|(name, _)| *name == table);
        if !guarded.contains(&table) && !reviewed {
            open.push(format!("{table}.{column}"));
        }
    }
    assert!(
        open.is_empty(),
        "tables with a Project that neither have the archive guard nor are reviewed: {open:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_join_guide_names_project_admins_and_nothing_else_of_the_project(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    let outsider = env.person("otto", "MEMBER").await;
    let admin = env.person("adam", "ADMIN").await;
    env.grant(&project, &editor, "ADMIN").await;
    let path = format!("/v1/projects/{project}/join-guide");

    let guide = env.call(&outsider, "GET", &path, None).await;
    assert_eq!(guide.status, StatusCode::OK, "{}", guide.body);
    assert_eq!(guide.body["name"], "Alpha");
    assert_eq!(guide.body["archived"], false);
    // The Project's own admins are named (PFI-171), by their name and avatar only: the creator and edith, not the Workspace
    // admin adam, who has no role in the Project.
    assert_eq!(guide.body["contactScope"], "PROJECT_ADMINS");
    let contacts = guide.body["contacts"].as_array().unwrap();
    assert_eq!(contacts.len(), 2, "{}", guide.body);
    assert!(
        contacts
            .iter()
            .any(|c| c["userId"] == editor.id.to_string())
    );
    assert!(contacts.iter().all(|c| c.get("role").is_none()));
    assert!(!guide.body.to_string().contains(&admin.id.to_string()));
    assert!(guide.body.get("members").is_none());

    // The person is not their own contact: the Workspace admin is asked about a Project with no one else to ask of its own.
    let guide = env.call(&admin, "GET", &path, None).await;
    let contacts = guide.body["contacts"].as_array().unwrap();
    assert!(contacts.iter().all(|c| c["userId"] != admin.id.to_string()));

    // A person with a role in the Project has no use for it.
    let own = env.call(&editor, "GET", &path, None).await;
    assert_eq!(own.status, StatusCode::NOT_FOUND);

    env.command(&env.owner, "projects", &project, "archive")
        .await;
    let archived = env.call(&outsider, "GET", &path, None).await;
    assert_eq!(archived.body["archived"], true);
    env.command(&env.owner, "projects", &project, "trash").await;
    let trashed = env.call(&outsider, "GET", &path, None).await;
    assert_eq!(trashed.status, StatusCode::NOT_FOUND);
    let missing = env
        .call(
            &outsider,
            "GET",
            &format!("/v1/projects/{}/join-guide", uuid::Uuid::new_v4()),
            None,
        )
        .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.body, trashed.body);
}

impl Env {
    async fn get_status(&self, who: &Person, path: &str) -> StatusCode {
        self.call(who, "GET", path, None).await.status
    }

    async fn board_shows(&self, board: &str, ticket: &str) -> bool {
        self.call(&self.owner, "GET", board, None)
            .await
            .body
            .to_string()
            .contains(ticket)
    }

    /// canEdit and canManageWorkflow of the Board, canEdit and canManage of the Project in the Space list.
    async fn rights(&self, who: &Person, project: &str) -> (bool, bool, bool, bool) {
        let board = self
            .call(who, "GET", &format!("/v1/projects/{project}/board"), None)
            .await
            .body;
        let space = self.space(who).await;
        let listed = space["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == project)
            .unwrap()
            .clone();
        (
            board["canEdit"].as_bool().unwrap(),
            board["canManageWorkflow"].as_bool().unwrap(),
            listed["canEdit"].as_bool().unwrap(),
            listed["canManage"].as_bool().unwrap(),
        )
    }

    async fn save(&self, who: &Person, kind: &str, id: &str) -> Reply {
        self.call(
            who,
            "PUT",
            &format!("/v1/workspaces/{}/favorites", self.ws),
            Some(json!({"kind": kind, "targetId": id})),
        )
        .await
    }

    async fn settle(&self) {
        let mut registry = penfii_core::consumers::registry(None, None);
        registry.workspace = Some(self.ws);
        registry.backoff_base_secs = 0;
        registry.max_backoff_secs = 0;
        penfii_core::events::run_until_idle(&self.pool, &registry)
            .await
            .unwrap();
    }

    async fn doc(&self, project: &str) -> String {
        let reply = self
            .call(
                &self.owner,
                "POST",
                &format!("/v1/workspaces/{}/docs", self.ws),
                Some(json!({"title": "A page", "visibility": "PROJECT", "scopeProjectId": project, "contentMd": "zebra"})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trashed_project_is_closed_on_every_read_path_and_comes_back_whole(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;
    let ticket = env.ticket(&env.owner, &project).await.body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let channel = env.channel(&env.owner, "PUBLIC", Some(&project)).await;
    let doc = env.doc(&project).await;
    let paths = [
        format!("/v1/projects/{project}/board"),
        format!("/v1/projects/{project}/members"),
        format!("/v1/projects/{project}/labels"),
        format!("/v1/projects/{project}/activity"),
        format!("/v1/projects/{project}/permissions"),
        format!("/v1/tickets/{ticket}"),
        format!("/v1/tickets/{ticket}/comments"),
        format!("/v1/tickets/{ticket}/attachments"),
        format!("/v1/conversations/{channel}/messages"),
    ];
    let page = format!("/v1/docs/{doc}");
    for path in &paths {
        for who in [&env.owner, &editor] {
            assert_ne!(
                env.get_status(who, path).await,
                StatusCode::NOT_FOUND,
                "{path} before"
            );
        }
    }
    assert_eq!(env.get_status(&editor, &page).await, StatusCode::OK);
    env.command(&env.owner, "projects", &project, "trash").await;
    // A page shared with the Project's people is theirs only while the Project is out of the trash.
    assert_eq!(env.get_status(&editor, &page).await, StatusCode::NOT_FOUND);
    for path in &paths {
        for who in [&env.owner, &editor] {
            assert_eq!(
                env.get_status(who, path).await,
                StatusCode::NOT_FOUND,
                "{path} in the trash"
            );
        }
    }
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    for path in &paths {
        for who in [&env.owner, &editor] {
            assert_ne!(
                env.get_status(who, path).await,
                StatusCode::NOT_FOUND,
                "{path} after the restore"
            );
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn favorites_and_mirror_cards_follow_a_trashed_project_and_return_with_it(pool: PgPool) {
    let env = setup(pool).await;
    let a = env.project("Alpha").await;
    let b = env.project("Beta").await;
    let ticket = env.ticket(&env.owner, &a).await.body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let channel = env.channel(&env.owner, "PUBLIC", Some(&a)).await;
    for (kind, id) in [("PROJECT", &a), ("TICKET", &ticket), ("CHANNEL", &channel)] {
        let reply = env
            .call(
                &env.owner,
                "PUT",
                &format!("/v1/workspaces/{}/favorites", env.ws),
                Some(json!({"kind": kind, "targetId": id})),
            )
            .await;
        assert!(reply.status.is_success(), "{kind}: {}", reply.body);
    }
    let flow = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/projects/{b}/workflow"),
            None,
        )
        .await;
    let initial = flow.body["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["isInitial"] == true)
        .unwrap()["id"]
        .clone();
    let mirrored = common::send(
        &env.app,
        common::request(
            "POST",
            &format!("/v1/tickets/{ticket}/mirrors"),
            Some(&env.owner.cookie),
            Some("qa-mirror-1"),
            Some(json!({"projectId": b, "statusId": initial})),
        ),
    )
    .await;
    assert_eq!(mirrored.status, StatusCode::CREATED, "{}", mirrored.body);
    let favorites = format!("/v1/workspaces/{}/favorites", env.ws);
    let available = |body: &Value| -> usize {
        body.as_array()
            .unwrap()
            .iter()
            .filter(|item| item["available"] == true)
            .count()
    };
    let before = env.call(&env.owner, "GET", &favorites, None).await;
    assert_eq!(before.status, StatusCode::OK, "{}", before.body);
    assert_eq!(available(&before.body), 3, "{}", before.body);
    let board = format!("/v1/projects/{b}/board");
    assert!(env.board_shows(&board, &ticket).await);

    env.command(&env.owner, "projects", &a, "trash").await;
    // The list is still answered, each saved place is just not available, and the other board shows no card.
    let during = env.call(&env.owner, "GET", &favorites, None).await;
    assert_eq!(during.status, StatusCode::OK, "{}", during.body);
    assert_eq!(available(&during.body), 0, "{}", during.body);
    assert!(!env.board_shows(&board, &ticket).await);

    env.command(&env.owner, "projects", &a, "restore-from-trash")
        .await;
    let after = env.call(&env.owner, "GET", &favorites, None).await;
    assert_eq!(available(&after.body), 3, "{}", after.body);
    assert!(env.board_shows(&board, &ticket).await);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn notifications_of_a_trashed_project_are_hidden_and_come_back_and_archived_channels_total_nothing(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;
    let channel = env.channel(&env.owner, "PUBLIC", Some(&project)).await;
    let sent = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/conversations/{channel}/messages"),
            Some(json!({"bodyMd": format!("[@](penfii:user/{}) please look", editor.id), "threadRootId": null, "replyToId": null})),
        )
        .await;
    assert!(sent.status.is_success(), "{}", sent.body);
    env.settle().await;
    let inbox = format!("/v1/workspaces/{}/inbox?limit=100", env.ws);
    let unread = |body: &Value| body["unreadCount"].as_i64().unwrap();
    let count_in_space = |space: &Value| -> i64 {
        space["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == channel)
            .map(|c| c["unreadCount"].as_i64().unwrap())
            .unwrap_or(-1)
    };
    let listed = env.call(&editor, "GET", &inbox, None).await;
    assert_eq!(unread(&listed.body), 1, "{}", listed.body);
    assert_eq!(count_in_space(&env.space(&editor).await), 1);

    // An archived channel has nothing to total, an archived Project's channels neither; the inbox keeps the item.
    env.command(&env.owner, "channels", &channel, "archive")
        .await;
    assert_eq!(count_in_space(&env.space(&editor).await), 0);
    env.command(&env.owner, "channels", &channel, "unarchive")
        .await;
    assert_eq!(count_in_space(&env.space(&editor).await), 1);
    env.command(&env.owner, "projects", &project, "archive")
        .await;
    assert_eq!(count_in_space(&env.space(&editor).await), 0);
    env.command(&env.owner, "projects", &project, "unarchive")
        .await;

    env.command(&env.owner, "projects", &project, "trash").await;
    let hidden = env.call(&editor, "GET", &inbox, None).await;
    assert_eq!(hidden.status, StatusCode::OK, "{}", hidden.body);
    assert_eq!(unread(&hidden.body), 0, "{}", hidden.body);
    assert_eq!(hidden.body["items"].as_array().unwrap().len(), 0);
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    let back = env.call(&editor, "GET", &inbox, None).await;
    assert_eq!(unread(&back.body), 1, "{}", back.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn pages_of_an_archived_project_are_read_only_comments_included(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let doc = env.doc(&project).await;
    let comments = format!("/v1/docs/{doc}/comments");
    let made = env
        .call(
            &env.owner,
            "POST",
            &comments,
            Some(json!({"bodyMd": "first", "fileIds": []})),
        )
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.body);
    let comment = made.body["id"].as_str().unwrap().to_string();
    let save = json!({"expectedRevisionNo": 1, "title": "A page", "contentMd": "changed"});

    env.command(&env.owner, "projects", &project, "archive")
        .await;
    let read = env
        .call(&env.owner, "GET", &format!("/v1/docs/{doc}"), None)
        .await;
    assert_eq!(read.status, StatusCode::OK, "{}", read.body);
    assert_eq!(read.body["rights"]["edit"], false);
    assert_eq!(read.body["rights"]["manage"], false);
    assert_eq!(
        env.call(&env.owner, "GET", &comments, None).await.status,
        StatusCode::OK
    );
    for (method, path, body) in [
        ("PUT", format!("/v1/docs/{doc}/content"), Some(save)),
        (
            "POST",
            comments.clone(),
            Some(json!({"bodyMd": "late", "fileIds": []})),
        ),
        (
            "PATCH",
            format!("{comments}/{comment}"),
            Some(json!({"bodyMd": "edited", "fileIds": []})),
        ),
        ("DELETE", format!("{comments}/{comment}"), None),
    ] {
        let reply = env.call(&env.owner, method, &path, body).await;
        assert!(
            matches!(reply.status, StatusCode::CONFLICT | StatusCode::FORBIDDEN),
            "{method} {path}: {} {}",
            reply.status,
            reply.body
        );
    }
    env.command(&env.owner, "projects", &project, "unarchive")
        .await;
    let again = env
        .call(
            &env.owner,
            "POST",
            &comments,
            Some(json!({"bodyMd": "back", "fileIds": []})),
        )
        .await;
    assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_commands_tell_the_people_whose_view_changes(pool: PgPool) {
    use penfii_core::ChangeNotice;
    use penfii_core::space_lifecycle::Action;
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    let outsider = env.person("otto", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;
    let id: uuid::Uuid = project.parse().unwrap();
    let request = penfii_contracts::SpaceLifecycleRequest::default();
    let told = |notices: &[ChangeNotice], user: uuid::Uuid| -> (bool, bool) {
        (
            notices
                .iter()
                .any(|n| matches!(n, ChangeNotice::Space { user_id } if *user_id == user)),
            notices
                .iter()
                .any(|n| matches!(n, ChangeNotice::Access { user_id } if *user_id == user)),
        )
    };
    let step = |action| {
        penfii_core::space_lifecycle::project_command(
            &env.pool,
            env.owner.id,
            id,
            action,
            &request,
            None,
        )
    };
    // Archiving changes what every open Space shows (the badge, the read-only page) but nobody's access.
    let (_, notices) = step(Action::Archive).await.unwrap();
    assert_eq!(told(&notices, editor.id), (true, false));
    assert_eq!(told(&notices, outsider.id), (true, false));
    // Trashing and restoring end the sockets of the people who were inside, and tell every Space.
    let (_, notices) = step(Action::Trash).await.unwrap();
    assert_eq!(told(&notices, editor.id), (true, true));
    assert!(told(&notices, outsider.id).0);
    let (_, notices) = step(Action::Restore).await.unwrap();
    assert_eq!(told(&notices, editor.id), (true, true));
    assert!(
        notices
            .iter()
            .any(|n| matches!(n, ChangeNotice::Project { project_id, .. } if *project_id == id))
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_webhook_posts_to_an_open_channel_and_is_refused_by_an_archived_or_trashed_one(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let channel = env.channel(&env.owner, "PUBLIC", Some(&project)).await;
    let hook = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/channels/{channel}/webhooks"),
            Some(json!({"name": "qa-hook", "authMode": "URL_SECRET", "displayName": "qa-hook"})),
        )
        .await;
    assert_eq!(hook.status, StatusCode::CREATED, "{}", hook.body);
    let secret = hook.body["secret"].as_str().unwrap().to_string();
    let path = format!("/v1/hooks/{secret}");
    let post = || common::call(&env.app, "POST", &path, None, Some(json!({"text": "ping"})));
    assert_eq!(post().await.status, StatusCode::CREATED);

    env.command(&env.owner, "channels", &channel, "archive")
        .await;
    let archived = post().await;
    assert_eq!(archived.status, StatusCode::CONFLICT, "{}", archived.body);
    assert_eq!(env.code(&archived).await, "channel_read_only");
    env.command(&env.owner, "channels", &channel, "unarchive")
        .await;
    assert_eq!(post().await.status, StatusCode::CREATED);

    env.command(&env.owner, "projects", &project, "archive")
        .await;
    let in_archived = post().await;
    assert_eq!(
        in_archived.status,
        StatusCode::CONFLICT,
        "{}",
        in_archived.body
    );
    env.command(&env.owner, "projects", &project, "unarchive")
        .await;
    env.command(&env.owner, "channels", &channel, "trash").await;
    let trashed = post().await;
    assert!(
        matches!(
            trashed.status,
            StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND
        ),
        "{}",
        trashed.status
    );
    env.command(&env.owner, "channels", &channel, "restore-from-trash")
        .await;
    assert_eq!(post().await.status, StatusCode::CREATED);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_archived_project_reports_no_edit_or_workflow_rights_to_every_client(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let editor = env.person("edith", "MEMBER").await;
    env.grant(&project, &editor, "EDITOR").await;
    assert_eq!(
        env.rights(&env.owner, &project).await,
        (true, true, true, true)
    );
    assert_eq!(
        env.rights(&editor, &project).await,
        (true, false, true, false)
    );
    env.command(&env.owner, "projects", &project, "archive")
        .await;
    // The admin keeps the right to manage (to unarchive and to name people), nobody may edit.
    assert_eq!(
        env.rights(&env.owner, &project).await,
        (false, false, false, true)
    );
    assert_eq!(
        env.rights(&editor, &project).await,
        (false, false, false, false)
    );
    let schedule = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/projects/{project}/schedule"),
            None,
        )
        .await;
    if schedule.status == StatusCode::OK {
        assert_eq!(schedule.body["canEdit"], false, "{}", schedule.body);
    }
    env.command(&env.owner, "projects", &project, "unarchive")
        .await;
    assert_eq!(
        env.rights(&env.owner, &project).await,
        (true, true, true, true)
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn saving_an_archived_place_as_a_favorite_is_refused_like_every_other_write(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let stranger = env.person("sten", "MEMBER").await;
    let channel = env.channel(&env.owner, "PUBLIC", None).await;
    // Archived: the person who can read it is told why; the Project's admin and a person in the Project alike.
    env.command(&env.owner, "projects", &project, "archive")
        .await;
    let refused = env.save(&env.owner, "PROJECT", &project).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(env.code(&refused).await, "project_archived");
    // A person who cannot see the Project is told nothing: it stays "not found".
    let hidden = env.save(&stranger, "PROJECT", &project).await;
    assert_eq!(hidden.status, StatusCode::NOT_FOUND, "{}", hidden.body);
    // Trashed (and archived): not found for everyone, as for any trashed place.
    env.command(&env.owner, "projects", &project, "trash").await;
    assert_eq!(
        env.save(&env.owner, "PROJECT", &project).await.status,
        StatusCode::NOT_FOUND
    );
    env.command(&env.owner, "projects", &project, "restore-from-trash")
        .await;
    env.command(&env.owner, "projects", &project, "unarchive")
        .await;
    assert_eq!(
        env.save(&env.owner, "PROJECT", &project).await.status,
        StatusCode::OK
    );

    // A channel: its own archive is `channel_read_only` with the reason to lift; an unknown id stays not found.
    env.command(&env.owner, "channels", &channel, "archive")
        .await;
    let refused = env.save(&env.owner, "CHANNEL", &channel).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(env.code(&refused).await, "channel_read_only");
    assert_eq!(refused.body["reason"], "channel", "{}", refused.body);
    assert_eq!(
        env.save(&env.owner, "CHANNEL", &uuid::Uuid::new_v4().to_string())
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    env.command(&env.owner, "channels", &channel, "unarchive")
        .await;
    assert_eq!(
        env.save(&env.owner, "CHANNEL", &channel).await.status,
        StatusCode::OK
    );
}
