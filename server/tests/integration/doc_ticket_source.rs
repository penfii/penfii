//! A Ticket made from a Doc line or a Doc comment (PFI-105): the server decides whether the Project may receive text
//! taken from the Doc, in the read-only check and again inside Ticket creation, and says nothing about a Doc the caller
//! cannot read. Back-references count only real, readable Doc links.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::common::{self, Person};

struct Fixture {
    env: common::Env,
    /// Reads the Doc and the Project, and is the one who makes the Ticket.
    author: Person,
    /// Reads the Project only.
    project_only: Person,
    /// The Project's id and the Doc (RESTRICTED to the owner and the author) with a comment.
    doc: String,
    comment: String,
}

impl Fixture {
    async fn send(
        &self,
        who: &Person,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let reply = common::call(&self.env.app, method, path, Some(&who.cookie), body).await;
        (reply.status, reply.body)
    }

    async fn ok(&self, who: &Person, method: &str, path: &str, body: Option<Value>) -> Value {
        let (status, value) = self.send(who, method, path, body).await;
        assert!(status.is_success(), "{method} {path}: {status} {value}");
        value
    }

    async fn new_project(&self, name: &str, members: &[&Person]) -> String {
        let value = self
            .ok(
                &self.env.owner,
                "POST",
                &format!("/v1/workspaces/{}/projects", self.env.ws),
                Some(json!({"name": name, "teamIds": []})),
            )
            .await;
        let id = value["id"].as_str().unwrap().to_owned();
        for person in members {
            self.ok(
                &self.env.owner,
                "PUT",
                &format!("/v1/projects/{id}/grants/{}", person.id),
                Some(json!({"role": "EDITOR"})),
            )
            .await;
        }
        id
    }

    async fn check(
        &self,
        who: &Person,
        doc: &str,
        project: &str,
        comment: Option<&str>,
    ) -> (StatusCode, Value) {
        let comment = comment
            .map(|id| format!("&commentId={id}"))
            .unwrap_or_default();
        self.send(
            who,
            "GET",
            &format!("/v1/docs/{doc}/ticket-source?projectId={project}{comment}"),
            None,
        )
        .await
    }

    async fn create(&self, who: &Person, project: &str, derived: Value) -> (StatusCode, Value) {
        let reply = common::call(
            &self.env.app,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(&who.cookie),
            Some(json!({"title": "From a Doc", "hierarchyKind": "TASK", "descriptionMd": "> quoted", "derivedFrom": derived})),
        )
        .await;
        (reply.status, reply.body)
    }
}

async fn fixture(pool: PgPool) -> Fixture {
    let env = common::Env::new(pool).await;
    let author = env.person("author", "MEMBER").await;
    let project_only = env.person("projonly", "MEMBER").await;
    let mut f = Fixture {
        env,
        author,
        project_only,
        doc: String::new(),
        comment: String::new(),
    };
    // The Doc is private to the owner and the author.
    let doc = f
        .ok(
            &f.env.owner,
            "POST",
            &format!("/v1/workspaces/{}/docs", f.env.ws),
            Some(json!({"title": "Minutes", "visibility": "RESTRICTED", "contentMd": "# Minutes\n\nBuy milk", "participants": [{"userId": f.author.id, "role": "EDITOR"}]})),
        )
        .await;
    f.doc = doc["id"].as_str().unwrap().to_owned();
    let comment = f
        .ok(
            &f.author,
            "POST",
            &format!("/v1/docs/{}/comments", f.doc),
            Some(json!({"bodyMd": "do this"})),
        )
        .await;
    f.comment = comment["id"].as_str().unwrap().to_owned();
    f
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_target_may_be_no_wider_than_the_doc(pool: PgPool) {
    let f = fixture(pool).await;
    let (author, project_only) = (f.author.clone(), f.project_only.clone());
    // Equal: only the owner and the author read the Project, and both read the Doc.
    let equal = f.new_project("Equal", &[&author]).await;
    // Narrower: the owner alone.
    let narrower = f.new_project("Narrower", &[]).await;
    // Wider: another member reads the Project and not the Doc.
    let wider = f.new_project("Wider", &[&author, &project_only]).await;
    // The caller must read the Project: the owner reads all of them.
    let owner = f.env.owner.clone();
    for (project, safe) in [(&equal, true), (&narrower, true), (&wider, false)] {
        let (status, body) = f.check(&owner, &f.doc, project, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["safe"], json!(safe), "{project}");
        let (status, body) = f.check(&owner, &f.doc, project, Some(&f.comment)).await;
        assert_eq!(
            (status, body["safe"].clone()),
            (StatusCode::OK, json!(safe)),
            "comment {project}"
        );
    }
    // The same rule inside creation: wider is refused with its own code and makes no Ticket; the others are made.
    let (status, body) = f.create(&f.author, &wider, json!({"docId": f.doc})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["code"], "audience_wider");
    let (status, body) = f
        .create(
            &f.author,
            &wider,
            json!({"docId": f.doc, "commentId": f.comment}),
        )
        .await;
    assert_eq!(
        (status, body["code"].clone()),
        (StatusCode::UNPROCESSABLE_ENTITY, json!("audience_wider"))
    );
    let tickets = f
        .ok(
            &f.env.owner,
            "GET",
            &format!("/v1/projects/{wider}/tickets"),
            None,
        )
        .await;
    assert!(!tickets.to_string().contains("From a Doc"), "{tickets}");
    for project in [&equal] {
        let (status, body) = f
            .create(
                &f.author,
                project,
                json!({"docId": f.doc, "commentId": f.comment}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn access_revoked_or_never_had_is_not_found_and_leaks_nothing(pool: PgPool) {
    let f = fixture(pool).await;
    let author = f.author.clone();
    let project = f
        .new_project("Mine", &[&author, &f.project_only.clone()])
        .await;
    // A person who cannot read the Doc: the check and the creation answer as for a Doc that does not exist.
    let (status, body) = f.check(&f.project_only, &f.doc, &project, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let missing = uuid::Uuid::new_v4().to_string();
    let (absent, absent_body) = f.check(&f.project_only, &missing, &project, None).await;
    assert_eq!((absent, &absent_body), (status, &body));
    let (status, body) = f
        .create(&f.project_only, &project, json!({"docId": f.doc}))
        .await;
    let (absent, absent_body) = f
        .create(&f.project_only, &project, json!({"docId": missing}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!((absent, absent_body), (status, body));
    // A comment id that is not on this Doc, and a deleted comment, are not found.
    let (status, _) = f
        .check(
            &f.author,
            &f.doc,
            &project,
            Some(&uuid::Uuid::new_v4().to_string()),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    f.ok(
        &f.author,
        "DELETE",
        &format!("/v1/docs/{}/comments/{}", f.doc, f.comment),
        None,
    )
    .await;
    let (status, _) = f.check(&f.author, &f.doc, &project, Some(&f.comment)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a deleted comment");
    let (status, _) = f
        .create(
            &f.author,
            &project,
            json!({"docId": f.doc, "commentId": f.comment}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // Access revoked between the form and the write: the author is taken off the Doc.
    f.ok(
        &f.env.owner,
        "PUT",
        &format!("/v1/docs/{}/participants", f.doc),
        Some(json!({"participants": [{"userId": f.env.owner.id, "role": "MANAGER"}]})),
    )
    .await;
    let (status, _) = f.create(&f.author, &project, json!({"docId": f.doc})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "revoked");
    let (status, _) = f.check(&f.author, &f.doc, &project, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "revoked");
    // A Project the caller does not read says nothing either.
    let other = f.new_project("Elsewhere", &[]).await;
    let (status, _) = f.check(&f.author, &f.doc, &other, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_that_links_the_doc_is_counted_only_for_those_who_read_it(pool: PgPool) {
    let f = fixture(pool).await;
    let author = f.author.clone();
    let project = f.new_project("Counted", &[&author]).await;
    let ws = f.env.ws;
    for description in [
        format!("> quoted\n\n[Minutes](penfii:doc/{})", f.doc),
        format!(
            "> quoted\n\n[Minutes](/w/{ws}/docs?doc={}&comment={})",
            f.doc, f.comment
        ),
    ] {
        let reply = common::call(
            &f.env.app,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(&f.author.cookie),
            Some(json!({"title": "Backref", "hierarchyKind": "TASK", "descriptionMd": description, "derivedFrom": {"docId": f.doc}})),
        )
        .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
    }
    let as_reader = f
        .ok(
            &f.author,
            "GET",
            &format!("/v1/docs/{}/references?kind=TICKET", f.doc),
            None,
        )
        .await;
    assert_eq!(
        as_reader["items"].as_array().unwrap().len(),
        2,
        "{as_reader}"
    );
    // The Doc keeps no mark of the Ticket, and a person who cannot read the Doc is not even told it exists.
    let (status, _) = f
        .send(
            &f.project_only,
            "GET",
            &format!("/v1/docs/{}/references?kind=TICKET", f.doc),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let page = f
        .ok(&f.author, "GET", &format!("/v1/docs/{}", f.doc), None)
        .await;
    assert!(!page.to_string().contains("Backref"), "{page}");
}

/// The audience rule is one set-based query. It must answer as `project_role` + `visibility::docs` do person by person,
/// for every way of reading a Project (direct role, Team, group, none, a Team with no role) and of reading a Doc
/// (Workspace, Project scope, private with participants, private with none).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_set_rule_agrees_with_project_role_and_visibility_docs(pool: PgPool) {
    use penfii_core::docs::ticket_source::{
        project_reader_lacks_doc, project_reader_lacks_doc_by_asking_each,
    };
    use uuid::Uuid;
    let f = fixture(pool).await;
    let ws = f.env.ws;
    let direct = f.env.person("direct", "MEMBER").await;
    let by_team = f.env.person("byteam", "MEMBER").await;
    let by_group = f.env.person("bygroup", "MEMBER").await;
    let team_no_role = f.env.person("quiet", "MEMBER").await;
    let invited = f.env.person("invited", "MEMBER").await;
    let _none = f.env.person("nobody", "MEMBER").await;
    let pool = f.env.pool.clone();
    let (team, quiet, group) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    for (id, name) in [(team, "set-team"), (quiet, "set-quiet")] {
        sqlx::query("INSERT INTO penfii.teams(id,workspace_id,name) VALUES($1,$2,$3)")
            .bind(id)
            .bind(ws)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
    }
    for (t, u) in [(team, by_team.id), (quiet, team_no_role.id)] {
        sqlx::query("INSERT INTO penfii.team_members(team_id,user_id,role) VALUES($1,$2,'MEMBER')")
            .bind(t)
            .bind(u)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("INSERT INTO penfii.groups(id,workspace_id,name) VALUES($1,$2,'set-group')")
        .bind(group)
        .bind(ws)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO penfii.group_members(group_id,user_id) VALUES($1,$2)")
        .bind(group)
        .bind(by_group.id)
        .execute(&pool)
        .await
        .unwrap();
    // Projects: each way of reading alone, then all together.
    let alone = f.new_project("set-owner-only", &[]).await;
    let by_direct = f.new_project("set-direct", &[&direct]).await;
    let by_team_project = f.new_project("set-team", &[]).await;
    let by_group_project = f.new_project("set-group", &[]).await;
    let quiet_project = f.new_project("set-quiet", &[]).await;
    let everyone = f.new_project("set-all", &[&direct]).await;
    for project in [&by_team_project, &everyone] {
        sqlx::query("INSERT INTO penfii.project_teams(project_id,team_id,access_role) VALUES($1,$2,'VIEWER')")
            .bind(project.parse::<Uuid>().unwrap())
            .bind(team)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query(
        "INSERT INTO penfii.project_teams(project_id,team_id,access_role) VALUES($1,$2,NULL)",
    )
    .bind(quiet_project.parse::<Uuid>().unwrap())
    .bind(quiet)
    .execute(&pool)
    .await
    .unwrap();
    for project in [&by_group_project, &everyone] {
        sqlx::query("INSERT INTO penfii.project_group_grants(project_id,group_id,role) VALUES($1,$2,'VIEWER')")
            .bind(project.parse::<Uuid>().unwrap())
            .bind(group)
            .execute(&pool)
            .await
            .unwrap();
    }
    // Docs: Workspace-wide, scoped to a Project, private with a participant, private with none, and a trashed Doc's
    // neighbour is not needed (a Doc that is gone is refused before the rule).
    let make = |body: Value| {
        let f = &f;
        async move {
            f.ok(
                &f.env.owner,
                "POST",
                &format!("/v1/workspaces/{ws}/docs"),
                Some(body),
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };
    let docs = vec![
        make(json!({"title": "Open", "visibility": "WORKSPACE", "contentMd": "x"})).await,
        make(json!({"title": "Scoped", "visibility": "PROJECT", "scopeProjectId": by_direct, "projectId": by_direct, "contentMd": "x"})).await,
        make(json!({"title": "Scoped all", "visibility": "PROJECT", "scopeProjectId": everyone, "projectId": everyone, "contentMd": "x"})).await,
        make(json!({"title": "Invited", "visibility": "RESTRICTED", "contentMd": "x", "participants": [{"userId": invited.id, "role": "VIEWER"}, {"userId": direct.id, "role": "EDITOR"}]})).await,
        make(json!({"title": "Private", "visibility": "RESTRICTED", "contentMd": "x"})).await,
    ];
    let (mut lacking, mut fine) = (0, 0);
    for project in [
        &alone,
        &by_direct,
        &by_team_project,
        &by_group_project,
        &quiet_project,
        &everyone,
    ] {
        let project_id: Uuid = project.parse().unwrap();
        for doc in &docs {
            let doc_id: Uuid = doc.parse().unwrap();
            let mut conn = pool.acquire().await.unwrap();
            let expected = project_reader_lacks_doc_by_asking_each(&mut conn, doc_id, project_id)
                .await
                .unwrap();
            let got = project_reader_lacks_doc(&mut conn, doc_id, project_id)
                .await
                .unwrap();
            assert_eq!(got, expected, "project {project} doc {doc}");
            if expected { lacking += 1 } else { fine += 1 }
        }
    }
    assert!(lacking > 5 && fine > 5, "lacking {lacking}, fine {fine}");
}
