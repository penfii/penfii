//! Permanent deletion of Projects and channels in the trash (PFI-170) and the automatic clean-up (PFI-195): who may run it,
//! that it needs a recent sign-in in the web app, what it removes and what it keeps, and that the clean-up is off until a
//! Workspace admin turns it on and is safe against a restore, a second run and a changed setting.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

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

    async fn project_with_prefix(&self, name: &str, prefix: &str) -> Reply {
        self.call(
            &self.owner,
            "POST",
            &format!("/v1/workspaces/{}/projects", self.ws),
            Some(json!({"name": name, "teamIds": [], "ticketPrefix": prefix})),
        )
        .await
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

    async fn channel(
        &self,
        who: &Person,
        name: &str,
        visibility: &str,
        project: Option<&str>,
    ) -> String {
        let reply = self
            .call(
                who,
                "POST",
                &format!("/v1/workspaces/{}/channels", self.ws),
                Some(json!({"name": name, "visibility": visibility, "projectId": project})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }

    async fn call_keyed(&self, who: &Person, path: &str, body: Value) -> Reply {
        common::send(
            &self.app,
            common::request(
                "POST",
                path,
                Some(&who.cookie),
                Some(&Uuid::new_v4().to_string()),
                Some(body),
            ),
        )
        .await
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

    async fn post(&self, who: &Person, channel: &str, text: &str) -> Reply {
        self.call(
            who,
            "POST",
            &format!("/v1/conversations/{channel}/messages"),
            Some(json!({"bodyMd": text, "threadRootId": null, "replyToId": null})),
        )
        .await
    }

    async fn ticket(&self, who: &Person, project: &str, title: &str) -> String {
        let reply = self
            .call(
                who,
                "POST",
                &format!("/v1/projects/{project}/tickets"),
                Some(json!({"title": title, "hierarchyKind": "TASK", "fileIds": []})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    }

    async fn purge(&self, who: &Person, kind: &str, id: &str, typed: &str) -> Reply {
        self.call(
            who,
            "POST",
            &format!("/v1/{kind}/{id}/purge"),
            Some(json!({"confirmName": typed})),
        )
        .await
    }

    async fn impact(&self, who: &Person, kind: &str, id: &str) -> Reply {
        self.call(who, "GET", &format!("/v1/{kind}/{id}/purge-impact"), None)
            .await
    }

    /// `SELECT count(*)` of a statement with one uuid parameter.
    async fn count(&self, sql: &str, id: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id.parse::<Uuid>().unwrap())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    /// The session of the person looks as if they signed in `hours` ago and have not proved themselves since.
    async fn age_session(&self, who: &Person, hours: i64) {
        sqlx::query(
            "UPDATE penfii.sessions
             SET last_reauth_at = now() - make_interval(hours => $2::int),
                 authenticated_at = now() - make_interval(hours => $2::int)
             WHERE user_id = $1",
        )
        .bind(who.id)
        .bind(hours as i32)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn backdate(&self, table: &str, id: &str, days: i32) {
        sqlx::query(&format!(
            "UPDATE penfii.{table} SET trashed_at = now() - make_interval(days => $2) WHERE id = $1"
        ))
        .bind(id.parse::<Uuid>().unwrap())
        .bind(days)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn settings(&self, who: &Person) -> Reply {
        self.call(
            who,
            "GET",
            &format!("/v1/workspaces/{}/trash-settings", self.ws),
            None,
        )
        .await
    }

    async fn save_settings(
        &self,
        who: &Person,
        enabled: bool,
        days: i64,
        version: i64,
        confirm: bool,
    ) -> Reply {
        self.call(
            who,
            "PUT",
            &format!("/v1/workspaces/{}/trash-settings", self.ws),
            Some(
                json!({"spaceCleanupEnabled": enabled, "spaceCleanupDays": days,
                        "expectedVersion": version, "confirmEligible": confirm}),
            ),
        )
        .await
    }

    async fn sweep(&self) -> penfii_core::space_purge::SpaceSweep {
        penfii_core::space_purge::sweep(&self.pool, 50)
            .await
            .unwrap()
            .0
    }
}

fn code(reply: &Reply) -> String {
    reply.body["code"].as_str().unwrap_or_default().to_string()
}

// ---------------------------------------------------------------------------------------------------------------------
// Who may, and the sign-in

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_is_deleted_only_by_a_person_who_is_its_admin_and_a_workspace_admin(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let admin_only = env.person("pam", "MEMBER").await;
    let workspace_admin = env.person("walt", "ADMIN").await;
    let both = env.person("both", "ADMIN").await;
    let editor = env.person("edith", "MEMBER").await;
    env.grant(&project, &admin_only, "ADMIN").await;
    env.grant(&project, &both, "ADMIN").await;
    env.grant(&project, &editor, "EDITOR").await;

    // Not in the trash: nobody deletes it, whatever they are.
    let reply = env.purge(&env.owner, "projects", &project, "Alpha").await;
    assert_eq!(reply.status, StatusCode::CONFLICT, "{}", reply.body);
    assert_eq!(code(&reply), "project_not_trashed");
    assert_eq!(
        env.impact(&env.owner, "projects", &project).await.status,
        StatusCode::NOT_FOUND
    );

    env.command(&env.owner, "projects", &project, "trash").await;

    // A Workspace admin who does not administer the Project does not know it is there: not found, in the confirmation and in
    // the deletion alike. A person with a lower role is the same.
    for who in [&workspace_admin, &editor] {
        assert_eq!(
            env.impact(who, "projects", &project).await.status,
            StatusCode::NOT_FOUND
        );
        let reply = env.purge(who, "projects", &project, "Alpha").await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{}", reply.body);
    }

    // The Project's admin who is not a Workspace admin sees it, with the reason it is not theirs to delete.
    let impact = env.impact(&admin_only, "projects", &project).await;
    assert_eq!(impact.status, StatusCode::OK, "{}", impact.body);
    assert_eq!(impact.body["canPurge"], false);
    assert_eq!(impact.body["refusal"], "workspace_admin_required");
    let reply = env.purge(&admin_only, "projects", &project, "Alpha").await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN, "{}", reply.body);
    assert_eq!(code(&reply), "workspace_admin_required");
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        1
    );

    // Both roles: the confirmation says so, a wrong name changes nothing, the right one deletes.
    let impact = env.impact(&both, "projects", &project).await;
    assert_eq!(impact.body["canPurge"], true, "{}", impact.body);
    let wrong = env.purge(&both, "projects", &project, "alpha").await;
    assert_eq!(wrong.status, StatusCode::CONFLICT);
    assert_eq!(code(&wrong), "confirm_name_mismatch");
    let empty = env.purge(&both, "projects", &project, "  ").await;
    assert_eq!(code(&empty), "confirm_name_mismatch");
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        1
    );
    let done = env.purge(&both, "projects", &project, "Alpha").await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["name"], "Alpha");
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        0
    );

    // It is gone for everybody, including the trash list and a link.
    for who in [&env.owner, &both] {
        let state = env
            .call(
                who,
                "GET",
                &format!("/v1/projects/{project}/lifecycle"),
                None,
            )
            .await;
        assert_eq!(state.status, StatusCode::NOT_FOUND);
        let restore = env
            .command(who, "projects", &project, "restore-from-trash")
            .await;
        assert_eq!(restore.status, StatusCode::NOT_FOUND);
    }
    let trash = env
        .call(
            &both,
            "GET",
            &format!("/v1/workspaces/{}/space-trash", env.ws),
            None,
        )
        .await;
    assert!(trash.body["items"].as_array().unwrap().is_empty());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_deletion_needs_a_recent_sign_in_in_the_web_app_and_nothing_changes_without_one(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    env.ticket(&env.owner, &project, "Keep me").await;
    env.command(&env.owner, "projects", &project, "trash").await;

    env.age_session(&env.owner, 5).await;
    // The confirmation is readable, and says the sign-in is not recent.
    let impact = env.impact(&env.owner, "projects", &project).await;
    assert_eq!(impact.status, StatusCode::OK, "{}", impact.body);
    assert_eq!(impact.body["recentlyAuthenticated"], false);
    assert!(impact.body["reauthWindowSeconds"].as_i64().unwrap() > 0);
    let denied = env.purge(&env.owner, "projects", &project, "Alpha").await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.body);
    assert_eq!(code(&denied), "reauth_required");
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.tickets WHERE project_id = $1",
            &project
        )
        .await,
        1
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        1
    );

    // A request without a session is not a request.
    let anonymous = common::call(
        &env.app,
        "POST",
        &format!("/v1/projects/{project}/purge"),
        None,
        Some(json!({"confirmName": "Alpha"})),
    )
    .await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    // After proving themselves the same request goes through.
    let proof = env
        .call(
            &env.owner,
            "POST",
            "/v1/me/reauth/password",
            Some(json!({"password": common::OWNER_PASSWORD})),
        )
        .await;
    assert_eq!(proof.status, StatusCode::NO_CONTENT, "{}", proof.body);
    let impact = env.impact(&env.owner, "projects", &project).await;
    assert_eq!(impact.body["recentlyAuthenticated"], true);
    let done = env.purge(&env.owner, "projects", &project, "Alpha").await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["counts"]["tickets"], 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_generic_command_route_does_not_delete_and_a_retry_returns_the_first_answer(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    env.command(&env.owner, "projects", &project, "trash").await;
    // The ordinary command route has no `purge`: the only way is the route that asks for the sign-in.
    let reply = env.command(&env.owner, "projects", &project, "purge").await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        1
    );

    let key = Uuid::new_v4().to_string();
    let send = |key: &str| {
        common::send(
            &env.app,
            common::request(
                "POST",
                &format!("/v1/projects/{project}/purge"),
                Some(&env.owner.cookie),
                Some(key),
                Some(json!({"confirmName": "Alpha"})),
            ),
        )
    };
    let first = send(&key).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    let again = send(&key).await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    assert_eq!(again.body, first.body);
    // Another key is a new request about something that is gone.
    let other = send(&Uuid::new_v4().to_string()).await;
    assert_eq!(other.status, StatusCode::NOT_FOUND);
    // One audit entry, not two.
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'project.purged'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(audits, 1);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_channel_is_deleted_by_its_manager_who_is_a_workspace_admin(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let manager_member = env.person("mia", "MEMBER").await;
    let admin = env.person("adam", "ADMIN").await;
    env.grant(&project, &manager_member, "ADMIN").await;
    // Mia manages it, the Workspace owner does not (and is not a member).
    let channel = env
        .channel(&manager_member, "plans", "PUBLIC", Some(&project))
        .await;
    env.post(&manager_member, &channel, "hello").await;
    let other = env
        .channel(&manager_member, "keep", "PUBLIC", Some(&project))
        .await;
    env.post(&manager_member, &other, "stay").await;
    env.command(&manager_member, "channels", &channel, "trash")
        .await;

    // The manager is not a Workspace admin.
    let impact = env.impact(&manager_member, "channels", &channel).await;
    assert_eq!(impact.status, StatusCode::OK, "{}", impact.body);
    assert_eq!(impact.body["refusal"], "workspace_admin_required");
    let reply = env
        .purge(&manager_member, "channels", &channel, "plans")
        .await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN, "{}", reply.body);
    // A Workspace admin who is not the manager and not the Project's admin does not know it.
    assert_eq!(
        env.purge(&admin, "channels", &channel, "plans")
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    // The Project's admin who is a Workspace admin runs the channel but does not manage it.
    let reply = env.purge(&env.owner, "channels", &channel, "plans").await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN, "{}", reply.body);
    assert_eq!(code(&reply), "channel_manager_required");

    // Make the manager a Workspace admin: both roles.
    let promote = env
        .call(
            &env.owner,
            "PATCH",
            &format!("/v1/workspaces/{}/members/{}", env.ws, manager_member.id),
            Some(json!({"role": "ADMIN"})),
        )
        .await;
    assert!(
        promote.status.is_success(),
        "{} {}",
        promote.status,
        promote.body
    );
    let done = env
        .purge(&manager_member, "channels", &channel, "#plans")
        .await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["counts"]["messages"], 1);
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.channels WHERE id = $1",
            &channel
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.messages WHERE conversation_id = $1",
            &channel
        )
        .await,
        0
    );
    // The other channel and its message are untouched.
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.messages WHERE conversation_id = $1",
            &other
        )
        .await,
        1
    );
}

// ---------------------------------------------------------------------------------------------------------------------
// What goes and what stays

async fn insert_file(env: &Env, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.files(id, workspace_id, storage_key, filename, byte_size, state, created_by)
         VALUES ($1, $2, $3, $4, 3, 'AVAILABLE', $5)",
    )
    .bind(id)
    .bind(env.ws)
    .bind(format!("test/{id}"))
    .bind(name)
    .bind(env.owner.id)
    .execute(&env.pool)
    .await
    .unwrap();
    id
}

async fn deleted(env: &Env, file: Uuid) -> bool {
    sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM penfii.files WHERE id = $1")
        .bind(file)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_goes_with_what_is_only_its_own_and_keeps_what_is_shared_or_elsewhere(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let doomed = env.project("Doomed").await;
    let other = env.project("Other").await;
    let ws = env.ws;

    // Tickets: two in the doomed Project (one a child), one that is moved to the other Project, one native to the other.
    let parent = env.ticket(&env.owner, &doomed, "Parent").await;
    let child = {
        let reply = env
            .call(
                &env.owner,
                "POST",
                &format!("/v1/projects/{doomed}/tickets"),
                Some(json!({"title": "Child", "hierarchyKind": "SUBTASK", "parentId": parent, "fileIds": []})),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        reply.body["id"].as_str().unwrap().to_string()
    };
    let leaving = env.ticket(&env.owner, &doomed, "Leaves").await;
    let native = env.ticket(&env.owner, &other, "Native").await;
    let detail = env
        .call(&env.owner, "GET", &format!("/v1/tickets/{leaving}"), None)
        .await;
    let moved = env
        .call_keyed(
            &env.owner,
            &format!("/v1/tickets/{leaving}/commands/move-to-project"),
            json!({"targetProjectId": other, "expectedRevision": detail.body["revisionNo"]}),
        )
        .await;
    assert_eq!(moved.status, StatusCode::OK, "{}", moved.body);
    let alias_before = env
        .count(
            "SELECT count(*) FROM penfii.ticket_key_aliases WHERE ticket_id = $1",
            &leaving,
        )
        .await;
    assert_eq!(alias_before, 1);

    // Placements: a ticket of the other Project on the doomed Project's board, and a doomed ticket on the other board.
    let doomed_status: String = sqlx::query_scalar(
        "SELECT id::text FROM penfii.workflow_statuses WHERE project_id = $1 AND is_initial",
    )
    .bind(doomed.parse::<Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let other_status: String = sqlx::query_scalar(
        "SELECT id::text FROM penfii.workflow_statuses WHERE project_id = $1 AND is_initial",
    )
    .bind(other.parse::<Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    for (ticket, project, status) in [
        (&native, &doomed, &doomed_status),
        (&parent, &other, &other_status),
    ] {
        let reply = env
            .call_keyed(
                &env.owner,
                &format!("/v1/tickets/{ticket}/mirrors"),
                json!({"projectId": project, "statusId": status}),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
    }

    // Comments and files on a doomed ticket; a channel pair, one private; a Doc shared with the Project alone and a Doc shared
    // with everybody that sits under it, with a file both name.
    let comment = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/tickets/{parent}/comments"),
            Some(json!({"bodyMd": "a comment", "fileIds": []})),
        )
        .await;
    assert!(comment.status.is_success(), "{}", comment.body);
    let ticket_file = insert_file(&env, "ticket.txt").await;
    sqlx::query("INSERT INTO penfii.ticket_attachments(id, ticket_id, file_id, attached_by) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::new_v4())
        .bind(parent.parse::<Uuid>().unwrap())
        .bind(ticket_file)
        .bind(env.owner.id)
        .execute(&env.pool)
        .await
        .unwrap();
    let public = env
        .channel(&env.owner, "public-room", "PUBLIC", Some(&doomed))
        .await;
    let private = env
        .channel(&env.owner, "private-room", "PRIVATE", Some(&doomed))
        .await;
    env.post(&env.owner, &public, "one").await;
    env.post(&env.owner, &private, "two").await;
    let scoped = common_doc(&env, json!({"title": "Scoped", "visibility": "PROJECT", "scopeProjectId": doomed, "projectId": doomed, "contentMd": "x"})).await;
    let shared = common_doc(&env, json!({"title": "Shared", "visibility": "WORKSPACE", "projectId": doomed, "contentMd": "y"})).await;
    let under = common_doc(&env, json!({"title": "Under", "visibility": "PROJECT", "scopeProjectId": doomed, "projectId": doomed, "parentId": shared, "contentMd": "z"})).await;
    let below = common_doc(&env, json!({"title": "Below", "visibility": "WORKSPACE", "projectId": doomed, "parentId": under, "contentMd": "w"})).await;
    let shared_file = insert_file(&env, "shared.txt").await;
    for page in [&scoped, &shared] {
        sqlx::query("INSERT INTO penfii.doc_page_files(page_id, file_id) VALUES ($1, $2)")
            .bind(page.parse::<Uuid>().unwrap())
            .bind(shared_file)
            .execute(&env.pool)
            .await
            .unwrap();
    }

    // Personal references and a pin.
    for (kind, id) in [
        ("PROJECT", &doomed),
        ("TICKET", &parent),
        ("CHANNEL", &public),
        ("DOC", &scoped),
    ] {
        sqlx::query("INSERT INTO penfii.favorites(workspace_id, user_id, kind, target_id, position) VALUES ($1, $2, $3, $4, 1)")
            .bind(ws)
            .bind(env.owner.id)
            .bind(kind)
            .bind(id.parse::<Uuid>().unwrap())
            .execute(&env.pool)
            .await
            .unwrap();
    }
    let other_tickets_before = env
        .count(
            "SELECT count(*) FROM penfii.tickets WHERE project_id = $1",
            &other,
        )
        .await;

    env.command(&env.owner, "projects", &doomed, "trash").await;

    let impact = env.impact(&env.owner, "projects", &doomed).await;
    assert_eq!(impact.status, StatusCode::OK, "{}", impact.body);
    assert_eq!(impact.body["counts"]["tickets"], 2, "{}", impact.body);
    assert_eq!(impact.body["counts"]["channels"], 3);
    assert_eq!(impact.body["counts"]["docs"], 2);
    assert_eq!(impact.body["ticketPrefix"], env.prefix_of(&doomed).await);

    let done = env.purge(&env.owner, "projects", &doomed, "Doomed").await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    assert_eq!(done.body["counts"]["tickets"], 2);
    assert_eq!(done.body["counts"]["channels"], 3);
    assert_eq!(done.body["counts"]["messages"], 2);
    assert_eq!(done.body["counts"]["docs"], 2);

    // Gone.
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &doomed
        )
        .await,
        0
    );
    for table in [
        "tickets",
        "sprints",
        "milestones",
        "labels",
        "ticket_types",
        "workflows",
        "workflow_statuses",
        "channels",
        "ticket_mirrors",
        "project_user_grants",
    ] {
        let n = env
            .count(
                &format!("SELECT count(*) FROM penfii.{table} WHERE project_id = $1"),
                &doomed,
            )
            .await;
        assert_eq!(n, 0, "{table} still has rows of the Project");
    }
    for ticket in [&parent, &child] {
        assert_eq!(
            env.count("SELECT count(*) FROM penfii.tickets WHERE id = $1", ticket)
                .await,
            0
        );
        assert_eq!(
            env.count(
                "SELECT count(*) FROM penfii.ticket_revisions WHERE ticket_id = $1",
                ticket
            )
            .await,
            0
        );
        assert_eq!(
            env.count(
                "SELECT count(*) FROM penfii.ticket_comments WHERE ticket_id = $1",
                ticket
            )
            .await,
            0
        );
    }
    for channel in [&public, &private] {
        assert_eq!(
            env.count(
                "SELECT count(*) FROM penfii.conversations WHERE id = $1",
                channel
            )
            .await,
            0
        );
        assert_eq!(
            env.count(
                "SELECT count(*) FROM penfii.messages WHERE conversation_id = $1",
                channel
            )
            .await,
            0
        );
    }
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.doc_pages WHERE id = $1",
            &scoped
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.doc_pages WHERE id = $1",
            &under
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.favorites WHERE target_id = $1",
            &doomed
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.favorites WHERE target_id = $1",
            &parent
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.favorites WHERE target_id = $1",
            &public
        )
        .await,
        0
    );
    // The ticket's own file has nothing that names it any more: retired. The file a surviving Doc names stays.
    assert!(deleted(&env, ticket_file).await);
    assert!(!deleted(&env, shared_file).await);

    // Stays: the Doc shared with everybody (out of the Project, and its sub-page that stays moves up), the ticket that moved,
    // the other Project and its ticket, and the audit record.
    let shared_row: (Option<Uuid>, Option<Uuid>) =
        sqlx::query_as("SELECT project_id, parent_id FROM penfii.doc_pages WHERE id = $1")
            .bind(shared.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(shared_row, (None, None));
    let below_row: (Option<Uuid>, Option<Uuid>) =
        sqlx::query_as("SELECT project_id, parent_id FROM penfii.doc_pages WHERE id = $1")
            .bind(below.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        below_row,
        (None, Some(shared.parse::<Uuid>().unwrap())),
        "moves up to the nearest page that stays"
    );
    let moved_row: (Uuid, bool) =
        sqlx::query_as("SELECT project_id, purged_at IS NULL FROM penfii.tickets WHERE id = $1")
            .bind(leaving.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(moved_row, (other.parse::<Uuid>().unwrap(), true));
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.tickets WHERE id = $1", &native)
            .await,
        1
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.tickets WHERE project_id = $1",
            &other
        )
        .await,
        other_tickets_before
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id = $1",
            &native
        )
        .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.ticket_mirrors WHERE ticket_id = $1",
            &parent
        )
        .await,
        0
    );
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.projects WHERE id = $1", &other)
            .await,
        1
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.ticket_key_aliases WHERE ticket_id = $1",
            &leaving
        )
        .await,
        0
    );

    // The audit entry names the Project, the prefix and the counts and was written by the person.
    let entry: (Option<Uuid>, Value) = sqlx::query_as(
        "SELECT actor_user_id, data FROM penfii.audit_entries WHERE action_code = 'project.purged' AND target_id = $1",
    )
    .bind(doomed.parse::<Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(entry.0, Some(env.owner.id));
    assert_eq!(entry.1["name"], "Doomed");
    assert_eq!(entry.1["counts"]["tickets"], 2);
    assert_eq!(entry.1["automatic"], false);
    // The earlier audit entries of the Project are still there.
    let earlier: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'project.trashed' AND target_id = $1")
        .bind(doomed.parse::<Uuid>().unwrap())
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(earlier, 1);
}

impl Env {
    async fn prefix_of(&self, project: &str) -> String {
        sqlx::query_scalar("SELECT ticket_prefix FROM penfii.projects WHERE id = $1")
            .bind(project.parse::<Uuid>().unwrap())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

async fn common_doc(env: &Env, body: Value) -> String {
    let reply = env
        .call(
            &env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", env.ws),
            Some(body),
        )
        .await;
    assert!(reply.status.is_success(), "{} {}", reply.status, reply.body);
    reply.body["id"].as_str().unwrap().to_string()
}

/// A real installation has no co-editing tables: `admin-cli migrate` ends with `drop_legacy_columns`, which drops them on a
/// new database as on an upgraded one (the test databases keep them, as they only apply the SQL files). The deletion of a
/// Project with a Doc failed there with 500 ("relation penfii.doc_collab_updates does not exist", found on the NAS); it and
/// the deletion of a Doc from the Doc trash work on such a database.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_with_docs_is_deleted_on_a_database_without_the_old_co_editing_tables(
    pool: PgPool,
) {
    let env = setup(pool).await;
    assert_eq!(
        penfii_core::markdown_migration::drop_legacy_columns(&env.pool)
            .await
            .unwrap(),
        penfii_core::markdown_migration::Dropped::Done
    );
    let gone: bool = sqlx::query_scalar(
        "SELECT to_regclass('penfii.doc_collab_updates') IS NULL AND to_regclass('penfii.doc_collab_state') IS NULL",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(
        gone,
        "the finishing step of migrate drops the co-editing tables"
    );

    let project = env.project("Gamma").await;
    let scoped = common_doc(
        &env,
        json!({"title": "Scoped", "visibility": "PROJECT", "scopeProjectId": project, "projectId": project, "contentMd": "x"}),
    )
    .await;
    let trashed = env.command(&env.owner, "projects", &project, "trash").await;
    assert!(trashed.status.is_success(), "{}", trashed.body);
    let reply = env.purge(&env.owner, "projects", &project, "Gamma").await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    assert_eq!(reply.body["counts"]["docs"], 1, "{}", reply.body);
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.doc_pages WHERE id = $1",
            &scoped
        )
        .await,
        0
    );

    let alone = common_doc(
        &env,
        json!({"title": "Alone", "visibility": "WORKSPACE", "contentMd": "y"}),
    )
    .await;
    let deleted = env
        .call(&env.owner, "DELETE", &format!("/v1/docs/{alone}"), None)
        .await;
    assert!(deleted.status.is_success(), "{}", deleted.body);
    let erased = env
        .call(&env.owner, "POST", &format!("/v1/docs/{alone}/purge"), None)
        .await;
    assert!(
        erased.status.is_success(),
        "{} {}",
        erased.status,
        erased.body
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_deleted_projects_ticket_prefix_is_never_given_to_another_project(pool: PgPool) {
    let env = setup(pool).await;
    let first = env.project_with_prefix("First", "KEY").await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    let id = first.body["id"].as_str().unwrap().to_string();
    assert_eq!(
        env.project_with_prefix("Second", "KEY").await.status,
        StatusCode::CONFLICT
    );
    env.command(&env.owner, "projects", &id, "trash").await;
    assert_eq!(
        env.purge(&env.owner, "projects", &id, "First").await.status,
        StatusCode::OK
    );
    // The row is gone and the prefix is not free, in any spelling, however the Project is created.
    for prefix in ["KEY", "key", "Key"] {
        let reply = env.project_with_prefix("Third", prefix).await;
        assert_eq!(
            reply.status,
            StatusCode::CONFLICT,
            "{prefix}: {}",
            reply.body
        );
        assert_eq!(code(&reply), "ticket_prefix_taken");
    }
    let suggestion = env
        .call(
            &env.owner,
            "GET",
            &format!("/v1/workspaces/{}/project-prefix?name=Key", env.ws),
            None,
        )
        .await;
    assert_eq!(suggestion.status, StatusCode::OK, "{}", suggestion.body);
    assert_ne!(suggestion.body["suggestion"], "KEY", "{}", suggestion.body);
    let retired: (bool, Option<Uuid>) = sqlx::query_as(
        "SELECT automatic, retired_by FROM penfii.retired_project_prefixes WHERE workspace_id = $1 AND ticket_prefix = 'KEY'",
    )
    .bind(env.ws)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(retired, (false, Some(env.owner.id)));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_private_channels_tickets_must_be_dealt_with_before_the_channel_goes(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let private = env
        .channel(&env.owner, "secret", "PRIVATE", Some(&project))
        .await;
    let public = env
        .channel(&env.owner, "open", "PUBLIC", Some(&project))
        .await;
    let from_private = env.ticket(&env.owner, &project, "From private").await;
    let from_public = env.ticket(&env.owner, &project, "From public").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id = $2 WHERE id = $1")
        .bind(from_private.parse::<Uuid>().unwrap())
        .bind(private.parse::<Uuid>().unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.tickets SET channel_id = $2 WHERE id = $1")
        .bind(from_public.parse::<Uuid>().unwrap())
        .bind(public.parse::<Uuid>().unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    for channel in [&private, &public] {
        env.command(&env.owner, "channels", channel, "trash").await;
    }
    // The public channel's ticket stays, without the channel.
    let done = env.purge(&env.owner, "channels", &public, "open").await;
    assert_eq!(done.status, StatusCode::OK, "{}", done.body);
    let channel: Option<Uuid> =
        sqlx::query_scalar("SELECT channel_id FROM penfii.tickets WHERE id = $1")
            .bind(from_public.parse::<Uuid>().unwrap())
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(channel, None);
    // The private one would let the whole Project read its ticket: refused, and the confirmation says so.
    let impact = env.impact(&env.owner, "channels", &private).await;
    assert_eq!(impact.body["canPurge"], false, "{}", impact.body);
    assert_eq!(impact.body["refusal"], "has_bound_tickets");
    let refused = env.purge(&env.owner, "channels", &private, "secret").await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{}", refused.body);
    assert_eq!(code(&refused), "channel_has_bound_tickets");
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.channels WHERE id = $1",
            &private
        )
        .await,
        1
    );
    // Whole Project: its tickets go with it, so the private channel goes too.
    env.command(&env.owner, "channels", &private, "restore-from-trash")
        .await;
    env.command(&env.owner, "projects", &project, "trash").await;
    let impact = env.impact(&env.owner, "projects", &project).await;
    assert_eq!(impact.status, StatusCode::OK);
    assert_eq!(
        env.purge(&env.owner, "projects", &project, "Alpha")
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.channels WHERE id = $1",
            &private
        )
        .await,
        0
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_confirmation_names_content_the_person_cannot_read_by_kind_only(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let admin = env.person("both", "ADMIN").await;
    env.grant(&project, &admin, "ADMIN").await;
    // A private channel the Workspace owner is in, one the new admin is not in.
    let _mine = env
        .channel(&env.owner, "mine", "PRIVATE", Some(&project))
        .await;
    let hidden = env
        .channel(&env.owner, "hidden", "PRIVATE", Some(&project))
        .await;
    env.post(&env.owner, &hidden, "secret words").await;
    env.command(&env.owner, "projects", &project, "trash").await;
    // The Project's own public channel is readable by everybody; the two private ones only by the owner.
    let seen = env.impact(&admin, "projects", &project).await;
    assert_eq!(seen.status, StatusCode::OK, "{}", seen.body);
    assert_eq!(seen.body["restricted"], json!(["CHANNEL"]));
    let total = env
        .count(
            "SELECT count(*) FROM penfii.channels WHERE project_id = $1",
            &project,
        )
        .await;
    assert_eq!(total, 3);
    assert_eq!(seen.body["counts"]["channels"], 1, "{}", seen.body);
    assert_eq!(seen.body["counts"]["messages"], 0);
    assert!(!seen.body.to_string().contains("hidden"));
    let own = env.impact(&env.owner, "projects", &project).await;
    assert_eq!(own.body["counts"]["channels"], 3);
    assert_eq!(own.body["counts"]["messages"], 1);
    assert_eq!(own.body["restricted"], json!([]));
}

// ---------------------------------------------------------------------------------------------------------------------
// The automatic clean-up

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_cleanup_is_off_by_default_and_an_upgrade_turns_nothing_on(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Old").await;
    env.command(&env.owner, "projects", &project, "trash").await;
    env.backdate("projects", &project, 400).await;
    // No setting was ever saved: nothing in the table, defaults reported, and a pass deletes nothing however old the trash is.
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.workspace_trash_settings")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    let settings = env.settings(&env.owner).await;
    assert_eq!(settings.status, StatusCode::OK, "{}", settings.body);
    assert_eq!(settings.body["spaceCleanupEnabled"], false);
    assert_eq!(settings.body["spaceCleanupDays"], 30);
    assert_eq!(settings.body["version"], 0);
    assert_eq!(settings.body["canManage"], true);
    let swept = env.sweep().await;
    assert_eq!((swept.purged, swept.held, swept.failed), (0, 0, 0));
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1",
            &project
        )
        .await,
        1
    );
    // The ticket retention of the server is shown, and not changed here.
    assert!(settings.body["ticketRetentionDays"].as_i64().unwrap() >= 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_an_admin_saves_the_setting_and_a_stale_save_is_refused(pool: PgPool) {
    let env = setup(pool).await;
    let member = env.person("mem", "MEMBER").await;
    let admin = env.person("adm", "ADMIN").await;
    let read = env.settings(&member).await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.body["canManage"], false);
    let denied = env.save_settings(&member, true, 30, 0, true).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN, "{}", denied.body);
    for bad in [0, -1, 3651] {
        let invalid = env.save_settings(&admin, true, bad, 0, true).await;
        assert_eq!(
            invalid.status,
            StatusCode::BAD_REQUEST,
            "{bad}: {}",
            invalid.body
        );
    }
    let saved = env.save_settings(&admin, true, 30, 0, false).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert_eq!(saved.body["version"], 1);
    assert_eq!(saved.body["spaceCleanupEnabled"], true);
    assert_eq!(saved.body["updatedBy"], admin.id.to_string());
    // The same version again is stale.
    let stale = env.save_settings(&env.owner, true, 14, 0, true).await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.body);
    assert_eq!(code(&stale), "version_conflict");
    // Turning it off needs no confirmation.
    let off = env.save_settings(&env.owner, false, 30, 1, false).await;
    assert_eq!(off.status, StatusCode::OK, "{}", off.body);
    assert_eq!(off.body["spaceCleanupEnabled"], false);
    let entries: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'workspace.trash_settings_changed'")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(entries, 2);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn turning_it_on_asks_before_it_makes_old_items_due_and_the_boundary_is_the_period(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let old = env.project("Old").await;
    let young = env.project("Young").await;
    let channel = env.channel(&env.owner, "chat", "PUBLIC", None).await;
    for (table, id, days) in [("projects", &old, 31), ("projects", &young, 29)] {
        let kind = "projects";
        env.command(&env.owner, kind, id, "trash").await;
        env.backdate(table, id, days).await;
    }
    env.command(&env.owner, "channels", &channel, "trash").await;
    env.backdate("channels", &channel, 45).await;

    let ask = env.save_settings(&env.owner, true, 30, 0, false).await;
    assert_eq!(ask.status, StatusCode::CONFLICT, "{}", ask.body);
    assert_eq!(code(&ask), "cleanup_would_delete");
    assert_eq!(ask.body["projects"], 1, "{}", ask.body);
    assert_eq!(ask.body["channels"], 1);
    // Nothing was saved by the refusal.
    assert_eq!(
        env.settings(&env.owner).await.body["spaceCleanupEnabled"],
        false
    );
    let saved = env.save_settings(&env.owner, true, 30, 0, true).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);

    // The pass takes what is older than the period and nothing else.
    let swept = env.sweep().await;
    assert_eq!((swept.purged, swept.held, swept.failed), (2, 0, 0));
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.projects WHERE id = $1", &old)
            .await,
        0
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.channels WHERE id = $1",
            &channel
        )
        .await,
        0
    );
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.projects WHERE id = $1", &young)
            .await,
        1
    );
    // Run again: nothing is left to do and nothing is deleted twice.
    let again = env.sweep().await;
    assert_eq!((again.purged, again.held, again.failed), (0, 0, 0));
    // The audit entry has no actor and names the period.
    let entry: (Option<Uuid>, Value) = sqlx::query_as(
        "SELECT actor_user_id, data FROM penfii.audit_entries WHERE action_code = 'project.purged' AND target_id = $1",
    )
    .bind(old.parse::<Uuid>().unwrap())
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(entry.0, None);
    assert_eq!(entry.1["automatic"], true);
    assert_eq!(entry.1["retentionDays"], 30);
    // The last run is reported with the setting.
    let settings = env.settings(&env.owner).await;
    assert_eq!(settings.body["lastRunPurged"], 2, "{}", settings.body);
    // Shortening the period to make the young one due asks again.
    let shorter = env.save_settings(&env.owner, true, 7, 1, false).await;
    assert_eq!(code(&shorter), "cleanup_would_delete");
    assert_eq!(shorter.body["projects"], 1);
    // A longer period or turning it off does not.
    assert_eq!(
        env.save_settings(&env.owner, true, 60, 1, false)
            .await
            .status,
        StatusCode::OK
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_cleanup_leaves_alone_what_a_restore_holds_and_what_was_turned_off(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Contested").await;
    let off = env.project("Switched").await;
    for id in [&project, &off] {
        env.command(&env.owner, "projects", id, "trash").await;
        env.backdate("projects", id, 90).await;
    }
    assert_eq!(
        env.save_settings(&env.owner, true, 30, 0, true)
            .await
            .status,
        StatusCode::OK
    );

    // A restore is under way: it holds the Project's row. The pass does not wait for it and does not take the Project.
    let mut restoring = env.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id = $1 FOR UPDATE")
        .bind(project.parse::<Uuid>().unwrap())
        .fetch_one(&mut *restoring)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.projects SET trashed_at = NULL, trashed_by = NULL WHERE id = $1")
        .bind(project.parse::<Uuid>().unwrap())
        .execute(&mut *restoring)
        .await
        .unwrap();
    let swept = env.sweep().await;
    // The other Project was due and is deleted; the contested one was skipped, not waited for.
    assert_eq!(swept.purged, 1);
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.projects WHERE id = $1", &off)
            .await,
        0
    );
    restoring.commit().await.unwrap();
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.projects WHERE id = $1 AND trashed_at IS NULL",
            &project
        )
        .await,
        1
    );
    let again = env.sweep().await;
    assert_eq!(again.purged, 0);

    // Turned off between the listing and the deletion: the setting is read again under the item's own lock.
    let late = env.project("Late").await;
    env.command(&env.owner, "projects", &late, "trash").await;
    env.backdate("projects", &late, 90).await;
    assert_eq!(
        env.save_settings(&env.owner, false, 30, 1, false)
            .await
            .status,
        StatusCode::OK
    );
    let swept = env.sweep().await;
    assert_eq!((swept.purged, swept.held, swept.failed), (0, 0, 0));
    assert_eq!(
        env.count("SELECT count(*) FROM penfii.projects WHERE id = $1", &late)
            .await,
        1
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_passes_at_once_delete_an_item_once(pool: PgPool) {
    let env = setup(pool).await;
    let mut ids = Vec::new();
    for n in 0..4 {
        let id = env.project(&format!("Twice {n}")).await;
        env.ticket(&env.owner, &id, "t").await;
        env.command(&env.owner, "projects", &id, "trash").await;
        env.backdate("projects", &id, 40).await;
        ids.push(id);
    }
    assert_eq!(
        env.save_settings(&env.owner, true, 30, 0, true)
            .await
            .status,
        StatusCode::OK
    );
    let (a, b) = tokio::join!(
        penfii_core::space_purge::sweep(&env.pool, 50),
        penfii_core::space_purge::sweep(&env.pool, 50)
    );
    let (a, b) = (a.unwrap().0, b.unwrap().0);
    assert_eq!(a.purged + b.purged, 4, "{a:?} {b:?}");
    assert_eq!(a.failed + b.failed, 0);
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'project.purged'",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(audits, 4);
    let prefixes: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.retired_project_prefixes")
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(prefixes, 4);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_held_item_is_counted_and_a_failure_is_reported_in_the_audit_log(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let private = env
        .channel(&env.owner, "secret", "PRIVATE", Some(&project))
        .await;
    let ticket = env.ticket(&env.owner, &project, "Bound").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id = $2 WHERE id = $1")
        .bind(ticket.parse::<Uuid>().unwrap())
        .bind(private.parse::<Uuid>().unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    env.command(&env.owner, "channels", &private, "trash").await;
    env.backdate("channels", &private, 90).await;
    assert_eq!(
        env.save_settings(&env.owner, true, 30, 0, true)
            .await
            .status,
        StatusCode::OK
    );
    let swept = env.sweep().await;
    assert_eq!((swept.purged, swept.held, swept.failed), (0, 1, 0));
    let settings = env.settings(&env.owner).await;
    assert_eq!(settings.body["lastRunHeld"], 1, "{}", settings.body);
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.channels WHERE id = $1",
            &private
        )
        .await,
        1
    );
}

// ---------------------------------------------------------------------------------------------------------------------
// The schema

/// Every table that holds a foreign key into a Project, a channel or a conversation, directly or through another such table,
/// and what the purge does with it. A migration that adds a table to this set fails here until somebody decides, in
/// `space_purge`, what happens to its rows when a Project is deleted for good.
const BELOW_A_PROJECT: &[&str] = &[
    "activity_entries",
    "automation_approvals",
    "automation_rule_versions",
    "automation_rules",
    "automation_run_steps",
    "automation_runs",
    "automation_schedules",
    "channel_content_auditors",
    "channel_group_grants",
    "channel_members",
    "channel_mutes",
    "channels",
    "conversation_changes",
    "conversation_reads",
    "conversations",
    "dependency_waiver_history",
    "dm_members",
    "doc_collab_state",
    "doc_collab_updates",
    "doc_comment_files",
    "doc_comments",
    "doc_page_files",
    "doc_page_participants",
    "doc_page_targets",
    "doc_pages",
    "doc_record_files",
    "doc_records",
    "doc_version_files",
    "doc_versions",
    "label_groups",
    "labels",
    "message_attachments",
    "message_mentions",
    "message_reactions",
    "message_version_files",
    "message_versions",
    "messages",
    "milestones",
    "project_calendars",
    "project_group_grants",
    "project_pins",
    "project_teams",
    "project_ticket_changes",
    "project_ticket_order",
    "project_user_grants",
    "project_views",
    "projects",
    "sprint_archive_schedules",
    "sprint_assignments",
    "sprint_baseline_tickets",
    "sprint_baselines",
    "sprints",
    "thread_reads",
    "ticket_attachments",
    "ticket_comments",
    "ticket_copies",
    "ticket_dependencies",
    "ticket_key_aliases",
    "ticket_labels",
    "ticket_milestones",
    "ticket_mirrors",
    "ticket_origins",
    "ticket_revisions",
    "ticket_schedules",
    "ticket_templates",
    "ticket_types",
    "tickets",
    "webhook_post_windows",
    "webhooks",
    "workflow_drafts",
    "workflow_status_history",
    "workflow_statuses",
    "workflow_transitions",
    "workflows",
];

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_table_below_a_project_is_handled_by_the_purge(pool: PgPool) {
    let _env = setup(pool.clone()).await;
    let found: Vec<String> = sqlx::query_scalar(
        "WITH RECURSIVE edges AS (
             SELECT confrelid::regclass::text AS parent, conrelid::regclass::text AS child
             FROM pg_constraint WHERE contype = 'f' AND connamespace = 'penfii'::regnamespace AND conrelid <> confrelid
         ), walk(t) AS (
             VALUES ('projects'), ('channels'), ('conversations')
             UNION SELECT e.child FROM walk w JOIN edges e ON e.parent = w.t
         )
         SELECT regexp_replace(t, '^penfii\\.', '') FROM walk ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let unhandled: Vec<&String> = found
        .iter()
        .filter(|table| !BELOW_A_PROJECT.contains(&table.as_str()))
        .collect();
    let stale: Vec<&&str> = BELOW_A_PROJECT
        .iter()
        .filter(|table| !found.iter().any(|f| f == **table))
        .collect();
    assert!(
        unhandled.is_empty() && stale.is_empty(),
        "tables below a Project the purge has not decided about: {unhandled:?}; listed here but not below one: {stale:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_purge_can_write_only_into_the_project_it_names(pool: PgPool) {
    let env = setup(pool).await;
    let mine = env.project("Mine").await;
    let theirs = env.project("Theirs").await;
    env.ticket(&env.owner, &theirs, "Theirs").await;
    for id in [&mine, &theirs] {
        env.command(&env.owner, "projects", id, "trash").await;
    }
    // Outside a purge the guard of a trashed Project still refuses every write.
    let refused = sqlx::query("DELETE FROM penfii.tickets WHERE project_id = $1")
        .bind(theirs.parse::<Uuid>().unwrap())
        .execute(&env.pool)
        .await;
    assert!(
        refused.is_err(),
        "the guard must still refuse a write to a trashed Project"
    );
    // Inside a transaction that names one Project, another Project is still guarded.
    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('penfii.purging_project', $1, true)")
        .bind(&mine)
        .execute(&mut *tx)
        .await
        .unwrap();
    let other = sqlx::query("DELETE FROM penfii.tickets WHERE project_id = $1")
        .bind(theirs.parse::<Uuid>().unwrap())
        .execute(&mut *tx)
        .await;
    assert!(other.is_err());
    drop(tx);
    // The setting does not outlive its transaction.
    let setting: Option<String> =
        sqlx::query_scalar("SELECT current_setting('penfii.purging_project', true)")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(setting.is_none() || setting.as_deref() == Some(""));
    assert_eq!(
        env.purge(&env.owner, "projects", &mine, "Mine")
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        env.count(
            "SELECT count(*) FROM penfii.tickets WHERE project_id = $1",
            &theirs
        )
        .await,
        1
    );
    let _ = StatusCode::OK;
}

// ---------------------------------------------------------------------------------------------------------------------
// The Workspace lists of the archive and the trash (PFI-194)

impl Env {
    async fn list(&self, who: &Person, what: &str, query: &str) -> Reply {
        self.call(
            who,
            "GET",
            &format!("/v1/workspaces/{}/{what}{query}", self.ws),
            None,
        )
        .await
    }
}

fn names(reply: &Reply) -> Vec<String> {
    names_of(reply, "name")
}

fn names_of(reply: &Reply, field: &str) -> Vec<String> {
    reply.body["items"]
        .as_array()
        .unwrap_or_else(|| panic!("no items in {}", reply.body))
        .iter()
        .map(|item| item[field].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_trash_row_says_when_the_cleanup_takes_it_only_while_it_is_on_and_why_a_deletion_is_not_theirs(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let pam = env.person("pam", "MEMBER").await;
    let walt = env.person("walt", "ADMIN").await;
    env.grant(&project, &pam, "ADMIN").await;
    let channel = env
        .channel(&env.owner, "chatter", "PUBLIC", Some(&project))
        .await;
    env.command(&env.owner, "projects", &project, "trash").await;
    let loose = env.channel(&env.owner, "loose", "PUBLIC", None).await;
    env.command(&env.owner, "channels", &loose, "trash").await;
    let _ = channel;

    // Off: no date is promised.
    let owner = env.list(&env.owner, "space-trash", "").await;
    assert_eq!(owner.status, StatusCode::OK, "{}", owner.body);
    for item in owner.body["items"].as_array().unwrap() {
        assert!(item["purgeAt"].is_null(), "{item}");
        assert!(item["purgeRefusal"].is_null(), "{item}");
    }

    // On: trashedAt plus the period, computed by the server.
    let saved = env.save_settings(&env.owner, true, 14, 0, true).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    let owner = env.list(&env.owner, "space-trash", "").await;
    for item in owner.body["items"].as_array().unwrap() {
        let trashed =
            chrono::DateTime::parse_from_rfc3339(item["trashedAt"].as_str().unwrap()).unwrap();
        let at = chrono::DateTime::parse_from_rfc3339(item["purgeAt"].as_str().unwrap()).unwrap();
        assert_eq!((at - trashed).num_days(), 14, "{item}");
    }

    // The Project's admin who is no Workspace admin sees the row, with the reason before any dialog opens.
    let pam_list = env.list(&pam, "space-trash", "").await;
    let row = &pam_list.body["items"][0];
    assert_eq!(row["name"], "Alpha");
    assert_eq!(row["purgeRefusal"], "workspace_admin_required");
    // A Workspace admin who runs nothing sees nothing, and learns nothing from the list.
    assert_eq!(
        env.list(&walt, "space-trash", "").await.body["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["name"] == "Alpha")
            .count(),
        0
    );
    // The reason of the list is the reason of the deletion.
    let refused = env.purge(&pam, "projects", &project, "Alpha").await;
    assert_eq!(code(&refused), "workspace_admin_required");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_private_channel_with_tickets_is_marked_held_in_the_trash_list(pool: PgPool) {
    let env = setup(pool).await;
    let project = env.project("Alpha").await;
    let private = env
        .channel(&env.owner, "secret", "PRIVATE", Some(&project))
        .await;
    let ticket = env.ticket(&env.owner, &project, "Made in private").await;
    sqlx::query("UPDATE penfii.tickets SET channel_id = $2 WHERE id = $1")
        .bind(ticket.parse::<Uuid>().unwrap())
        .bind(private.parse::<Uuid>().unwrap())
        .execute(&env.pool)
        .await
        .unwrap();
    env.command(&env.owner, "channels", &private, "trash").await;
    let list = env.list(&env.owner, "space-trash", "").await;
    let row = &list.body["items"][0];
    assert_eq!(row["name"], "secret");
    assert_eq!(row["purgeBlocked"], "has_bound_tickets", "{row}");
    assert!(row["purgeRefusal"].is_null());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_archive_lists_what_the_person_runs_and_nothing_in_the_trash(pool: PgPool) {
    let env = setup(pool).await;
    let kept = env.project("Kept").await;
    let hidden = env.project("Hidden").await;
    let trashed = env.project("Trashed").await;
    let pam = env.person("pam", "MEMBER").await;
    env.grant(&kept, &pam, "ADMIN").await;
    env.ticket(&env.owner, &kept, "One").await;
    env.ticket(&env.owner, &kept, "Two").await;
    let archived_channel = env
        .channel(&env.owner, "old-news", "PUBLIC", Some(&kept))
        .await;
    let global = env.channel(&env.owner, "all-hands", "PUBLIC", None).await;
    for project in [&kept, &hidden, &trashed] {
        assert!(
            env.command(&env.owner, "projects", project, "archive")
                .await
                .status
                .is_success()
        );
    }
    env.command(&env.owner, "projects", &trashed, "trash").await;
    for channel in [&archived_channel, &global] {
        assert!(
            env.command(&env.owner, "channels", channel, "archive")
                .await
                .status
                .is_success()
        );
    }

    let owner = env.list(&env.owner, "space-archive", "").await;
    assert_eq!(owner.status, StatusCode::OK, "{}", owner.body);
    let mut got = names(&owner);
    got.sort();
    assert_eq!(got, ["Hidden", "Kept", "all-hands", "old-news"]);
    let kept_row = owner.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "Kept")
        .unwrap();
    assert_eq!(kept_row["kind"], "PROJECT");
    assert_eq!(kept_row["ticketCount"], 2);
    assert!(kept_row["archivedByName"].as_str().is_some());
    let channel_row = owner.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "old-news")
        .unwrap();
    assert_eq!(channel_row["projectName"], "Kept");
    assert_eq!(channel_row["projectArchived"], true);

    // Pam administers only `Kept`: its channel is hers through the Project, the global channel and the other Projects are not.
    let mut got = names(&env.list(&pam, "space-archive", "").await);
    got.sort();
    assert_eq!(got, ["Kept", "old-news"]);

    // Unarchiving from the list's own command takes the row out.
    assert!(
        env.command(&pam, "projects", &kept, "unarchive")
            .await
            .status
            .is_success()
    );
    assert_eq!(
        names(&env.list(&pam, "space-archive", "").await),
        ["old-news"]
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_ticket_lists_of_the_workspace_span_the_projects_the_person_administers(pool: PgPool) {
    let env = setup(pool).await;
    let alpha = env.project("Alpha").await;
    let beta = env.project("Beta").await;
    let gone = env.project("Gone").await;
    let pam = env.person("pam", "MEMBER").await;
    env.grant(&alpha, &pam, "ADMIN").await;
    env.grant(&beta, &pam, "EDITOR").await;
    let a1 = env.ticket(&env.owner, &alpha, "Alpha one").await;
    let a2 = env.ticket(&env.owner, &alpha, "Alpha two").await;
    let b1 = env.ticket(&env.owner, &beta, "Beta one").await;
    let g1 = env.ticket(&env.owner, &gone, "Gone one").await;
    for id in [&a1, &b1, &g1] {
        let reply = env.command(&env.owner, "tickets", id, "trash").await;
        assert!(reply.status.is_success(), "{}", reply.body);
    }
    let reply = env.command(&env.owner, "tickets", &a2, "archive").await;
    assert!(reply.status.is_success(), "{}", reply.body);
    env.command(&env.owner, "projects", &gone, "trash").await;

    // The owner administers all three Projects; the one in the trash is not read (its Tickets return with it).
    let trash = env.list(&env.owner, "ticket-trash", "").await;
    assert_eq!(trash.status, StatusCode::OK, "{}", trash.body);
    let mut keys: Vec<String> = trash.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap().to_string())
        .collect();
    keys.sort();
    assert_eq!(keys, ["Alpha one", "Beta one"]);
    assert_eq!(trash.body["total"], 2);
    let row = &trash.body["items"][0];
    assert!(
        row["projectId"].is_string() && row["projectName"].is_string(),
        "{row}"
    );

    // Pam administers Alpha only: Beta (an editor's role) is not hers.
    let hers = env.list(&pam, "ticket-trash", "").await;
    assert_eq!(hers.body["total"], 1, "{}", hers.body);
    assert_eq!(hers.body["items"][0]["projectName"], "Alpha");

    // The filters and the sort work across Projects, with the cursor of the Project lists.
    let found = env.list(&env.owner, "ticket-trash", "?q=beta").await;
    assert_eq!(
        (found.body["matched"].as_i64(), found.body["total"].as_i64()),
        (Some(1), Some(2))
    );
    let first = env
        .list(&env.owner, "ticket-trash", "?limit=1&sort=key")
        .await;
    assert_eq!(first.body["items"].as_array().unwrap().len(), 1);
    let cursor = first.body["nextCursor"].as_str().unwrap().to_string();
    let second = env
        .list(
            &env.owner,
            "ticket-trash",
            &format!("?limit=1&sort=key&cursor={cursor}"),
        )
        .await;
    assert_eq!(second.body["items"].as_array().unwrap().len(), 1);
    assert_ne!(first.body["items"][0]["id"], second.body["items"][0]["id"]);
    assert!(second.body["nextCursor"].is_null());
    let wrong = env
        .list(
            &env.owner,
            "ticket-trash",
            &format!("?sort=recent&cursor={cursor}"),
        )
        .await;
    assert_eq!(wrong.status, StatusCode::BAD_REQUEST, "{}", wrong.body);

    // One Project of them, by id; a Project the person does not administer reads nothing.
    let only = env
        .list(&env.owner, "ticket-trash", &format!("?projectId={beta}"))
        .await;
    assert_eq!(names_of(&only, "title"), ["Beta one"], "{}", only.body);
    let not_hers = env
        .list(&pam, "ticket-trash", &format!("?projectId={beta}"))
        .await;
    assert_eq!(not_hers.body["total"], 0, "{}", not_hers.body);

    // The archive list is the same across Projects.
    let archive = env.list(&env.owner, "ticket-archive", "").await;
    assert_eq!(archive.status, StatusCode::OK, "{}", archive.body);
    assert_eq!(archive.body["total"], 1);
    assert_eq!(archive.body["items"][0]["title"], "Alpha two");
    assert_eq!(archive.body["items"][0]["projectName"], "Alpha");
    assert_eq!(env.list(&pam, "ticket-archive", "").await.body["total"], 1);

    // An archived Project holds the purge of its trashed Tickets, as in the Project's own list.
    env.command(&env.owner, "projects", &alpha, "archive").await;
    let held = env.list(&env.owner, "ticket-trash", "?q=alpha").await;
    assert_eq!(held.body["items"][0]["purgeBlocked"], "project_archived");

    // A non-member gets nothing.
    let outsider = env.list(&env.outsider().await, "ticket-trash", "").await;
    assert_eq!(outsider.status, StatusCode::NOT_FOUND);
}
