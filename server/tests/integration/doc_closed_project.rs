//! PFI-209: every write to a Doc of an archived or trashed Project, over REST and MCP, with the answer it gets.
//! `doc_pages` has no database guard (`NOT_GUARDED` in `space_lifecycle.rs`), so this table is what holds the
//! application checks. A page is shared with the Project's people (`Kind::Scoped`) or with the Workspace and only
//! filed under the Project (`Kind::Linked`). The person here made the pages and manages them, so every refusal is one
//! that holds for somebody with every right on the page.

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common;
use crate::mcp_oauth::{Env, error_code, modern_call, rest, setup, token_for};
use crate::mcp_support::set_policy;

const SCOPES: &str = "workspace:read doc:read doc:write doc:delete";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Scoped,
    Linked,
}

/// What a write is answered with.
#[derive(Clone, Copy)]
enum Answer {
    /// The person may not edit or manage the page (REST 403, MCP `forbidden`).
    Forbidden,
    /// The Project is archived (REST 409, MCP `project_archived`).
    Archived,
    /// The Project is in the trash (REST 409, MCP `project_trashed`).
    Trashed,
    /// The page named as the parent cannot take pages (REST 422, MCP `doc_parent_invalid`).
    Parent,
    /// A trashed Project named as a page's Project is unknown (REST 400 `validation`, MCP `invalid_arguments`).
    Unknown,
    /// Nothing there for this person (REST 404, MCP `not_found`).
    NotFound,
}

impl Answer {
    fn rest(self) -> (StatusCode, &'static str) {
        match self {
            Answer::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            Answer::Archived => (StatusCode::CONFLICT, "project_archived"),
            Answer::Trashed => (StatusCode::CONFLICT, "project_trashed"),
            Answer::Parent => (StatusCode::UNPROCESSABLE_ENTITY, "doc_parent_invalid"),
            Answer::Unknown => (StatusCode::BAD_REQUEST, "validation"),
            Answer::NotFound => (StatusCode::NOT_FOUND, "not_found"),
        }
    }

    fn mcp(self) -> &'static str {
        match self {
            Answer::Forbidden => "forbidden",
            Answer::Archived => "project_archived",
            Answer::Trashed => "project_trashed",
            Answer::Parent => "doc_parent_invalid",
            Answer::Unknown => "invalid_arguments",
            Answer::NotFound => "not_found",
        }
    }
}

struct Write {
    name: &'static str,
    method: &'static str,
    path: String,
    body: Option<Value>,
    /// `None`: the web app only.
    tool: Option<(&'static str, Value)>,
    answer: Answer,
}

struct Pages {
    project: String,
    /// The page of the closed Project, with a Version and a comment.
    page: String,
    comment: String,
    revision: i64,
    /// A page shared with the Workspace that is in no Project.
    other: String,
    /// A page of the Project that was in the trash before the Project closed.
    trashed: String,
}

struct World {
    env: Env,
    token: String,
}

impl World {
    async fn ok(&self, method: &str, path: &str, body: Option<Value>) -> Value {
        let key = Uuid::new_v4().to_string();
        let cookie = &self.env.owner_cookie;
        let reply = rest(&self.env, method, path, cookie, Some(&key), body).await;
        assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
        reply.body
    }

    async fn doc(&self, title: &str, project: Option<&str>, kind: Kind) -> String {
        let mut body = json!({"title": title, "visibility": "WORKSPACE", "contentMd": "zebra"});
        if let Some(project) = project {
            match kind {
                Kind::Scoped => {
                    body["visibility"] = json!("PROJECT");
                    body["scopeProjectId"] = json!(project);
                }
                Kind::Linked => body["projectId"] = json!(project),
            }
        }
        let path = format!("/v1/workspaces/{}/docs", self.env.workspace_id);
        let made = self.ok("POST", &path, Some(body)).await;
        made["id"].as_str().unwrap().to_string()
    }

    async fn pages(&self, kind: Kind) -> Pages {
        let ws = self.env.workspace_id;
        let project = self
            .ok(
                "POST",
                &format!("/v1/workspaces/{ws}/projects"),
                Some(json!({"name": format!("{kind:?} {}", Uuid::new_v4()), "teamIds": []})),
            )
            .await["id"]
            .as_str()
            .unwrap()
            .to_string();
        let page = self.doc("A page", Some(&project), kind).await;
        self.ok(
            "POST",
            &format!("/v1/docs/{page}/versions"),
            Some(json!({"expectedRevisionNo": 1})),
        )
        .await;
        self.ok(
            "PUT",
            &format!("/v1/docs/{page}/content"),
            Some(json!({"expectedRevisionNo": 1, "title": "A page", "contentMd": "later"})),
        )
        .await;
        let comment = self
            .ok(
                "POST",
                &format!("/v1/docs/{page}/comments"),
                Some(json!({"bodyMd": "first", "fileIds": []})),
            )
            .await["id"]
            .as_str()
            .unwrap()
            .to_string();
        let trashed = self.doc("A thrown page", Some(&project), kind).await;
        self.ok("DELETE", &format!("/v1/docs/{trashed}"), None)
            .await;
        let other = self.doc("Elsewhere", None, kind).await;
        Pages {
            project,
            page,
            comment,
            revision: 2,
            other,
            trashed,
        }
    }

    async fn close(&self, project: &str, command: &str) {
        let path = format!("/v1/projects/{project}/commands/{command}");
        self.ok("POST", &path, None).await;
    }

    /// The writes and what they are answered with while the Project is closed. The pages are the owner's, so they stay
    /// readable for them in the trash too: only what names the Project itself is answered differently there.
    fn writes(&self, p: &Pages, kind: Kind, trashed_project: bool) -> Vec<Write> {
        use Answer::{Archived, Forbidden, NotFound, Parent, Trashed, Unknown};
        let filed = if trashed_project { Unknown } else { Archived };
        let shared = if trashed_project { NotFound } else { Archived };
        // A comment, and a restore or an erase of a page in the trash, is refused with the reason that holds (PFI-299).
        let closed = if trashed_project { Trashed } else { Archived };
        let Pages {
            project,
            page,
            comment,
            revision,
            other,
            trashed,
        } = p;
        let ws = self.env.workspace_id;
        let me = self.env.owner_id;
        let doc = format!("/v1/docs/{page}");
        let file = Uuid::new_v4();
        let mut child = json!({"title": "Below", "visibility": "WORKSPACE", "parentId": page});
        let mut new = json!({"title": "New", "visibility": "WORKSPACE"});
        match kind {
            Kind::Scoped => {
                new["visibility"] = json!("PROJECT");
                new["scopeProjectId"] = json!(project);
                child["visibility"] = json!("PROJECT");
                child["scopeProjectId"] = json!(project);
            }
            Kind::Linked => new["projectId"] = json!(project),
        }
        let with_ws = |mut args: Value| {
            args["workspaceId"] = json!(ws);
            args
        };
        let participants = json!([{"userId": me, "role": "MANAGER"}]);
        let markdown = |value: &str| json!({"format": "markdown", "value": value});
        let w = |name, method, path: String, body: Option<Value>, tool, answer| Write {
            name,
            method,
            path,
            body,
            tool,
            answer,
        };
        let into = json!({"visibility": "PROJECT", "scopeProjectId": project});
        let mut share = into.clone();
        share["docId"] = json!(other);
        vec![
            w(
                "save the text",
                "PUT",
                format!("{doc}/content"),
                Some(json!({"expectedRevisionNo": revision, "title": "A page", "contentMd": "x"})),
                Some((
                    "doc_save",
                    json!({"docId": page, "expectedRevision": revision, "content": markdown("x")}),
                )),
                Forbidden,
            ),
            w(
                "edit part of the text",
                "PUT",
                format!("{doc}/content"),
                Some(json!({"expectedRevisionNo": revision, "title": "A page", "contentMd": "y"})),
                Some((
                    "doc_text_edit",
                    json!({"docId": page, "expectedRevision": revision,
                           "edits": [{"find": "later", "replace": "y"}]}),
                )),
                Forbidden,
            ),
            w(
                "rename",
                "PATCH",
                doc.clone(),
                Some(json!({"title": "Renamed"})),
                Some(("doc_update", json!({"docId": page, "title": "Renamed"}))),
                Forbidden,
            ),
            w(
                "change the layout",
                "PATCH",
                doc.clone(),
                Some(json!({"fullWidth": true})),
                Some(("doc_update", json!({"docId": page, "fullWidth": true}))),
                Forbidden,
            ),
            w(
                "take out of the Project",
                "PATCH",
                doc.clone(),
                Some(json!({"projectId": null})),
                Some(("doc_update", json!({"docId": page, "projectId": null}))),
                Forbidden,
            ),
            w(
                "move",
                "POST",
                format!("{doc}/move"),
                Some(json!({"parentId": other, "beforeId": null})),
                Some(("doc_move", json!({"docId": page, "parentId": other}))),
                Forbidden,
            ),
            w(
                "freeze a Version",
                "POST",
                format!("{doc}/versions"),
                Some(json!({"expectedRevisionNo": revision})),
                Some((
                    "doc_version_create",
                    json!({"docId": page, "expectedRevision": revision}),
                )),
                Forbidden,
            ),
            w(
                "restore a Version",
                "POST",
                format!("{doc}/versions/1/restore"),
                Some(json!({"expectedRevisionNo": revision})),
                Some((
                    "doc_version_restore",
                    json!({"docId": page, "versionNo": 1, "expectedRevision": revision}),
                )),
                Forbidden,
            ),
            w(
                "comment",
                "POST",
                format!("{doc}/comments"),
                Some(json!({"bodyMd": "late", "fileIds": []})),
                Some((
                    "doc_comment_create",
                    json!({"docId": page, "body": markdown("late")}),
                )),
                closed,
            ),
            w(
                "edit a comment",
                "PATCH",
                format!("{doc}/comments/{comment}"),
                Some(json!({"bodyMd": "edited", "fileIds": []})),
                Some((
                    "doc_comment_edit",
                    json!({"docId": page, "commentId": comment, "body": markdown("edited")}),
                )),
                closed,
            ),
            w(
                "delete a comment",
                "DELETE",
                format!("{doc}/comments/{comment}"),
                None,
                Some((
                    "doc_comment_delete",
                    json!({"docId": page, "commentId": comment}),
                )),
                closed,
            ),
            w(
                "attach a file",
                "POST",
                format!("{doc}/files"),
                Some(json!({"fileId": file})),
                Some(("doc_file_attach", json!({"docId": page, "fileId": file}))),
                Forbidden,
            ),
            w(
                "change who sees it",
                "PUT",
                format!("{doc}/visibility"),
                Some(json!({"visibility": "WORKSPACE"})),
                Some((
                    "doc_set_visibility",
                    json!({"docId": page, "visibility": "WORKSPACE"}),
                )),
                Forbidden,
            ),
            w(
                "change the participants",
                "PUT",
                format!("{doc}/participants"),
                Some(json!({"participants": participants})),
                Some((
                    "doc_set_participants",
                    json!({"docId": page, "participants": participants}),
                )),
                Forbidden,
            ),
            w(
                "move to the trash",
                "DELETE",
                doc.clone(),
                None,
                Some(("doc_delete", json!({"docId": page}))),
                Forbidden,
            ),
            w(
                "make a page in the Project",
                "POST",
                format!("/v1/workspaces/{ws}/docs"),
                Some(new.clone()),
                Some(("doc_create", with_ws(new))),
                match kind {
                    Kind::Scoped => shared,
                    Kind::Linked => filed,
                },
            ),
            w(
                "make a page below it",
                "POST",
                format!("/v1/workspaces/{ws}/docs"),
                Some(child.clone()),
                Some(("doc_create", with_ws(child))),
                Parent,
            ),
            w(
                "move a page below it",
                "POST",
                format!("/v1/docs/{other}/move"),
                Some(json!({"parentId": page, "beforeId": null})),
                Some(("doc_move", json!({"docId": other, "parentId": page}))),
                Parent,
            ),
            w(
                "file another page in the Project",
                "PATCH",
                format!("/v1/docs/{other}"),
                Some(json!({"projectId": project})),
                Some(("doc_update", json!({"docId": other, "projectId": project}))),
                filed,
            ),
            w(
                "share another page with the Project",
                "PUT",
                format!("/v1/docs/{other}/visibility"),
                Some(into),
                Some(("doc_set_visibility", share)),
                shared,
            ),
            w(
                "restore from the trash",
                "POST",
                format!("/v1/docs/{trashed}/restore"),
                None,
                Some(("doc_restore", json!({"docId": trashed}))),
                closed,
            ),
            w(
                "preview the erase",
                "GET",
                format!("/v1/docs/{trashed}/purge-preview"),
                None,
                None,
                closed,
            ),
            w(
                "erase for good",
                "POST",
                format!("/v1/docs/{trashed}/purge"),
                None,
                None,
                closed,
            ),
        ]
    }

    async fn rest_answer(&self, write: &Write) -> (StatusCode, String) {
        let reply = common::send(
            &self.env.app,
            common::request(
                write.method,
                &write.path,
                Some(&self.env.owner_cookie),
                Some(&Uuid::new_v4().to_string()),
                write.body.clone(),
            ),
        )
        .await;
        let code = reply.body["code"].as_str().unwrap_or_default().to_string();
        (reply.status, code)
    }

    async fn mcp_answer(&self, tool: &str, args: &Value) -> String {
        let reply = modern_call(&self.env.app, &self.token, tool, args.clone()).await;
        match error_code(&reply) {
            "" if reply.body["result"]["isError"] == json!(false) => "ok".to_string(),
            "" => reply.body.to_string(),
            code => code.to_string(),
        }
    }

    /// The page, its comments, its Versions and its pages in the trash, to show that nothing was written.
    async fn state(&self, p: &Pages) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT concat_ws('|', title, revision_no, visibility, project_id, scope_project_id, parent_id,
                              full_width, deleted_at, purged_at, content_md,
                              (SELECT count(*) FROM penfii.doc_versions v WHERE v.page_id = p.id),
                              (SELECT string_agg(c.body_md || ':' || (c.deleted_at IS NULL), ',' ORDER BY c.id)
                                 FROM penfii.doc_comments c WHERE c.page_id = p.id),
                              (SELECT string_agg(pp.user_id || pp.access_role, ',' ORDER BY pp.user_id)
                                 FROM penfii.doc_page_participants pp WHERE pp.page_id = p.id),
                              (SELECT count(*) FROM penfii.doc_pages c WHERE c.parent_id = p.id))
             FROM penfii.doc_pages p WHERE id::text = ANY($1) ORDER BY id",
        )
        .bind(vec![p.page.clone(), p.trashed.clone(), p.other.clone()])
        .fetch_all(&self.env.pool)
        .await
        .unwrap()
    }
}

async fn world(pool: PgPool) -> World {
    let env = setup(pool).await;
    set_policy(&env, true, true, false).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    World { env, token }
}

/// Every write of the table is answered as it says, nothing is written, and afterwards the Project opens again.
async fn closed_project_table(pool: PgPool, command: &str, reopen: &str) {
    let world = world(pool).await;
    for kind in [Kind::Scoped, Kind::Linked] {
        let pages = world.pages(kind).await;
        world.close(&pages.project, command).await;
        let before = world.state(&pages).await;
        let mut wrong = Vec::new();
        for write in world.writes(&pages, kind, command == "trash") {
            let expected = write.answer.rest();
            let (status, code) = world.rest_answer(&write).await;
            if (status, code.as_str()) != expected {
                wrong.push(format!("{kind:?} REST {}: {status} {code}", write.name));
            }
            if let Some((tool, args)) = &write.tool {
                let answer = world.mcp_answer(tool, args).await;
                if answer != write.answer.mcp() {
                    wrong.push(format!("{kind:?} MCP {} ({tool}): {answer}", write.name));
                }
            }
        }
        assert!(wrong.is_empty(), "{command}:\n{}", wrong.join("\n"));
        assert_eq!(world.state(&pages).await, before, "{command} {kind:?}");
        // The page in the trash offers neither restore nor erase while its Project is closed.
        let thrown = format!("/v1/docs/{}", pages.trashed);
        let thrown = world.ok("GET", &thrown, None).await;
        assert_eq!(
            (&thrown["trash"]["canRestore"], &thrown["trash"]["canPurge"]),
            (&json!(false), &json!(false)),
            "{command} {kind:?}: {thrown}"
        );
        world.close(&pages.project, reopen).await;
        let restore = format!("/v1/docs/{}/restore", pages.trashed);
        world.ok("POST", &restore, None).await;
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_of_an_archived_project_takes_no_write(pool: PgPool) {
    closed_project_table(pool, "archive", "unarchive").await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_of_a_trashed_project_takes_no_write(pool: PgPool) {
    closed_project_table(pool, "trash", "restore-from-trash").await;
}
