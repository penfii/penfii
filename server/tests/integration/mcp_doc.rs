//! MCP doc operations against the router. Helpers: `crate::mcp_oauth` (`setup`, `setup_with`, `token_for`,
//! `modern_call`, `structured`, `error_code`, `rest`, `add_member`).

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, modern_list, rest, setup, structured, token_for,
    tool_names,
};

const DOC_SCOPES: &str = "workspace:read member:read search:read ticket:read doc:read doc:write";

fn ok(reply: &crate::common::Reply) -> bool {
    reply.body["result"]["isError"] == false
}

async fn call(env: &Env, token: &str, tool: &str, args: Value) -> crate::common::Reply {
    modern_call(&env.app, token, tool, args).await
}

async fn user_id(env: &Env, email: &str) -> Uuid {
    sqlx::query_scalar("SELECT id FROM penfii.users WHERE email_key = $1")
        .bind(email)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

fn markdown(text: &str) -> Value {
    json!({"format": "markdown", "value": text})
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_tools_are_ports_of_the_routes(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, DOC_SCOPES).await;
    let ws = env.workspace_id.to_string();

    // The MCP create and the HTTP read expose the same Markdown.
    let created = call(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": ws, "title": "Plan", "visibility": "WORKSPACE",
               "content": markdown("# Goal\n\n- one\n- two\n\nplain | table | row")}),
    )
    .await;
    assert!(ok(&created), "{:?}", created.body);
    let doc_id = structured(&created)["id"].as_str().unwrap().to_string();
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{doc_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.status, StatusCode::OK);
    assert_eq!(
        web.body["contentMd"],
        "# Goal\n\n- one\n- two\n\nplain | table | row"
    );

    // Reads are the routes' answers and change nothing.
    let got = call(&env, &owner, "doc_get", json!({"docId": doc_id})).await;
    assert!(ok(&got), "{:?}", got.body);
    let revision = structured(&got)["revisionNo"].as_i64().unwrap();
    assert_eq!(structured(&got)["content"], web.body["contentMd"]);
    let again = call(&env, &owner, "doc_get", json!({"docId": doc_id})).await;
    assert_eq!(structured(&again)["revisionNo"], revision);
    let tree_web = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{ws}/docs/tree"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    let tree = call(&env, &owner, "doc_tree", json!({"workspaceId": ws})).await;
    assert_eq!(structured(&tree), &tree_web.body);

    // Save needs the current revision; a stale one names currentRevision and writes nothing.
    let saved = call(
        &env,
        &owner,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": revision, "title": "Plan v2", "content": markdown("second")}),
    )
    .await;
    assert!(ok(&saved), "{:?}", saved.body);
    let new_revision = structured(&saved)["revisionNo"].as_i64().unwrap();
    assert!(new_revision > revision);
    let stale = call(
        &env,
        &owner,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": revision, "content": markdown("lost")}),
    )
    .await;
    assert_eq!(error_code(&stale), "version_conflict");
    assert_eq!(
        structured(&stale)["error"]["details"]["currentRevision"],
        new_revision
    );
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{doc_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["title"], "Plan v2");
    assert!(web.body["contentMd"].to_string().contains("second"));
    // content that is not a document is refused, nothing is written.
    let bad = call(
        &env,
        &owner,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": new_revision, "content": {"blocks": []}}),
    )
    .await;
    assert!(!ok(&bad));

    // Versions are frozen; restore saves an old Version as a new revision.
    let v1 = call(
        &env,
        &owner,
        "doc_version_create",
        json!({"docId": doc_id, "expectedRevision": new_revision}),
    )
    .await;
    assert!(ok(&v1), "{:?}", v1.body);
    let dup = call(
        &env,
        &owner,
        "doc_version_create",
        json!({"docId": doc_id, "expectedRevision": new_revision}),
    )
    .await;
    assert!(!ok(&dup), "a duplicate Version is refused");
    let list = call(&env, &owner, "doc_version_list", json!({"docId": doc_id})).await;
    assert_eq!(structured(&list)["items"].as_array().unwrap().len(), 1);
    let version = call(
        &env,
        &owner,
        "doc_version_get",
        json!({"docId": doc_id, "versionNo": 1}),
    )
    .await;
    assert!(
        structured(&version)["content"]
            .to_string()
            .contains("second")
    );
    let third = call(
        &env,
        &owner,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": new_revision, "content": markdown("third")}),
    )
    .await;
    let third_revision = structured(&third)["revisionNo"].as_i64().unwrap();
    let restored = call(
        &env,
        &owner,
        "doc_version_restore",
        json!({"docId": doc_id, "versionNo": 1, "expectedRevision": third_revision}),
    )
    .await;
    assert!(ok(&restored), "{:?}", restored.body);
    assert!(
        structured(&restored)["content"]
            .to_string()
            .contains("second")
    );
    assert!(structured(&restored)["revisionNo"].as_i64().unwrap() > third_revision);
    let version = call(
        &env,
        &owner,
        "doc_version_get",
        json!({"docId": doc_id, "versionNo": 1}),
    )
    .await;
    assert!(
        structured(&version)["content"]
            .to_string()
            .contains("second"),
        "history is untouched"
    );
    let stale = call(
        &env,
        &owner,
        "doc_version_restore",
        json!({"docId": doc_id, "versionNo": 1, "expectedRevision": third_revision}),
    )
    .await;
    assert_eq!(error_code(&stale), "version_conflict");

    // Comments.
    let comment_args =
        json!({"docId": doc_id, "body": markdown("looks good"), "idempotencyKey": "doc-comment"});
    let comment = call(&env, &owner, "doc_comment_create", comment_args.clone()).await;
    assert!(ok(&comment), "{:?}", comment.body);
    let comment_id = structured(&comment)["id"].as_str().unwrap().to_string();
    let comments = call(&env, &owner, "doc_comment_list", json!({"docId": doc_id})).await;
    assert_eq!(structured(&comments)["items"].as_array().unwrap().len(), 1);
    let edited = call(
        &env,
        &owner,
        "doc_comment_edit",
        json!({"docId": doc_id, "commentId": comment_id, "body": markdown("better")}),
    )
    .await;
    assert!(ok(&edited), "{:?}", edited.body);
    // The comment and its files are gone for good: Destructive, off under the standard policy.
    let refused = call(
        &env,
        &owner,
        "doc_comment_delete",
        json!({"docId": doc_id, "commentId": comment_id}),
    )
    .await;
    assert_eq!(error_code(&refused), "policy_denied", "{:?}", refused.body);
    let allow = rest(&env, "PUT", &format!("/v1/workspaces/{}/mcp-policy", env.workspace_id), &env.owner_cookie, None,
        Some(json!({"mcpEnabled": true, "allowWrite": true, "allowDestructive": true, "allowAdministrative": false}))).await;
    assert!(allow.status.is_success(), "{:?}", allow.body);
    let deleted = call(
        &env,
        &owner,
        "doc_comment_delete",
        json!({"docId": doc_id, "commentId": comment_id}),
    )
    .await;
    assert!(ok(&deleted), "{:?}", deleted.body);
    let comments = call(&env, &owner, "doc_comment_list", json!({"docId": doc_id})).await;
    assert!(
        structured(&comments)["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let retry = call(&env, &owner, "doc_comment_create", comment_args).await;
    assert_eq!(error_code(&retry), "not_found");

    // Templates, rename, move.
    let template = call(
        &env,
        &owner,
        "doc_template_create",
        json!({"workspaceId": ws, "name": "Weekly", "fromDocId": doc_id}),
    )
    .await;
    assert!(ok(&template), "{:?}", template.body);
    let template_id = structured(&template)["id"].as_str().unwrap().to_string();
    let from_template = call(&env, &owner, "doc_create", json!({"workspaceId": ws, "title": "From template", "visibility": "WORKSPACE", "templateId": template_id})).await;
    assert!(ok(&from_template), "{:?}", from_template.body);
    assert_eq!(structured(&from_template)["content"], "second");
    let child_id = structured(&from_template)["id"]
        .as_str()
        .unwrap()
        .to_string();
    let templates = call(
        &env,
        &owner,
        "doc_template_list",
        json!({"workspaceId": ws}),
    )
    .await;
    assert_eq!(
        structured(&templates)["items"].as_array().map(Vec::len),
        Some(1),
        "{:?}",
        structured(&templates)
    );
    // M33: the template is edited from the version the list gave; an edit from an older version is refused.
    assert_eq!(structured(&templates)["items"][0]["version"], 1);
    let edited = call(&env, &owner, "doc_template_update", json!({"workspaceId": ws, "templateId": template_id, "expectedVersion": 1, "name": "Weekly sync", "content": markdown("# Agenda")})).await;
    assert!(ok(&edited), "{:?}", edited.body);
    assert_eq!(structured(&edited)["name"], "Weekly sync");
    assert_eq!(structured(&edited)["content"], "# Agenda");
    assert_eq!(structured(&edited)["version"], 2);
    let stale = call(
        &env,
        &owner,
        "doc_template_update",
        json!({"workspaceId": ws, "templateId": template_id, "expectedVersion": 1, "name": "Late"}),
    )
    .await;
    assert!(!ok(&stale), "an edit from an older version is refused");
    let both = call(&env, &owner, "doc_create", json!({"workspaceId": ws, "title": "x", "visibility": "WORKSPACE", "templateId": template_id, "content": markdown("a")})).await;
    assert!(!ok(&both), "template and markdown together are refused");
    let renamed = call(
        &env,
        &owner,
        "doc_update",
        json!({"docId": child_id, "title": "Renamed"}),
    )
    .await;
    assert!(ok(&renamed), "{:?}", renamed.body);
    assert_eq!(structured(&renamed)["content"], "second");
    let moved = call(
        &env,
        &owner,
        "doc_move",
        json!({"docId": child_id, "parentId": doc_id}),
    )
    .await;
    assert!(ok(&moved), "{:?}", moved.body);
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{child_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["parentId"], doc_id.as_str());
    assert_eq!(web.body["title"], "Renamed");
    let removed = call(
        &env,
        &owner,
        "doc_template_delete",
        json!({"workspaceId": ws, "templateId": template_id}),
    )
    .await;
    assert!(ok(&removed), "{:?}", removed.body);
    let references = call(&env, &owner, "doc_references", json!({"docId": doc_id})).await;
    assert!(ok(&references), "{:?}", references.body);
    let resolved = call(
        &env,
        &owner,
        "doc_resolve_references",
        json!({"workspaceId": ws, "items": [{"kind": "DOC", "id": doc_id}]}),
    )
    .await;
    assert!(ok(&resolved), "{:?}", resolved.body);

    // An unfinished file cannot be attached; nothing leaks about it.
    let file = call(
        &env,
        &owner,
        "doc_file_attach",
        json!({"docId": doc_id, "fileId": Uuid::new_v4()}),
    )
    .await;
    assert!(!ok(&file));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn restricted_docs_follow_core_visibility_and_roles(pool: PgPool) {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member_id = user_id(&env, "member@penfii.test").await;
    let owner = token_for(&env, &env.owner_cookie, DOC_SCOPES).await;
    let member = token_for(&env, &member_cookie, DOC_SCOPES).await;
    let outsider = token_for(&env, &env.outsider_cookie, DOC_SCOPES).await;
    let ws = env.workspace_id.to_string();

    let created = call(&env, &owner, "doc_create", json!({"workspaceId": ws, "title": "Secret", "visibility": "RESTRICTED", "content": markdown("hidden text")})).await;
    assert!(ok(&created), "{:?}", created.body);
    let doc_id = structured(&created)["id"].as_str().unwrap().to_string();

    // The member cannot see it, over the web or through MCP; the answers agree.
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{doc_id}"),
        &member_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.status, StatusCode::NOT_FOUND);
    for tool in [
        "doc_get",
        "doc_comment_list",
        "doc_version_list",
        "doc_participants",
    ] {
        let reply = call(&env, &member, tool, json!({"docId": doc_id})).await;
        assert_eq!(error_code(&reply), "not_found", "{tool}");
    }
    let write = call(
        &env,
        &member,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": 1, "content": markdown("x")}),
    )
    .await;
    assert_eq!(error_code(&write), "not_found");
    let tree = call(&env, &member, "doc_tree", json!({"workspaceId": ws})).await;
    assert!(!structured(&tree).to_string().contains("Secret"));
    // Another Workspace's person gets the same answer as for any resource that is not theirs.
    let reply = call(&env, &outsider, "doc_get", json!({"docId": doc_id})).await;
    assert_eq!(error_code(&reply), "not_found");

    // Sharing: the member becomes a VIEWER; reads work, writes do not.
    let shared = call(&env, &owner, "doc_set_participants", json!({"docId": doc_id, "participants": [{"userId": env.owner_id, "role": "MANAGER"}, {"userId": member_id, "role": "VIEWER"}], "expectedParticipants": [{"userId": env.owner_id, "role": "MANAGER"}]})).await;
    assert!(ok(&shared), "{:?}", shared.body);
    let reply = call(&env, &member, "doc_get", json!({"docId": doc_id})).await;
    assert!(ok(&reply), "{:?}", reply.body);
    let revision = structured(&reply)["revisionNo"].as_i64().unwrap();
    let write = call(
        &env,
        &member,
        "doc_save",
        json!({"docId": doc_id, "expectedRevision": revision, "content": markdown("x")}),
    )
    .await;
    assert_eq!(error_code(&write), "forbidden");
    let visibility = call(
        &env,
        &member,
        "doc_set_visibility",
        json!({"docId": doc_id, "visibility": "WORKSPACE"}),
    )
    .await;
    assert_eq!(error_code(&visibility), "forbidden");

    // Opening it to the Workspace and closing it again.
    let open = call(
        &env,
        &owner,
        "doc_set_visibility",
        json!({"docId": doc_id, "visibility": "WORKSPACE", "expected": {"visibility": "RESTRICTED"}}),
    )
    .await;
    assert!(ok(&open), "{:?}", open.body);
    let closed = call(
        &env,
        &owner,
        "doc_set_visibility",
        json!({"docId": doc_id, "visibility": "RESTRICTED"}),
    )
    .await;
    assert!(ok(&closed), "{:?}", closed.body);

    // A member removed from the Workspace loses the tools at once.
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/workspaces/{ws}/members/{member_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{:?}", removed.body);
    let reply = call(&env, &member, "doc_get", json!({"docId": doc_id})).await;
    assert_eq!(error_code(&reply), "not_found");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn scopes_policy_and_audit_cover_doc_tools(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id.to_string();
    // A new consent of the same person and client replaces the grant, so tokens are used in turn.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read doc:read").await;

    // tools/list shows what the standard policy allows, whatever scopes the grant has; the call is
    // where the scope is checked.
    let listed = modern_list(&env.app, &reader).await;
    assert!(
        listed.body["result"]["tools"].is_array(),
        "{:?}",
        listed.body
    );
    let names = tool_names(&listed);
    assert!(names.contains(&"doc_get".to_string()));
    assert!(names.contains(&"doc_create".to_string()));
    assert!(!names.contains(&"doc_delete".to_string()), "policy");
    let denied = call(
        &env,
        &reader,
        "doc_create",
        json!({"workspaceId": ws, "title": "x", "visibility": "WORKSPACE"}),
    )
    .await;
    assert_eq!(error_code(&denied), "insufficient_scope");
    let writer = token_for(&env, &env.owner_cookie, DOC_SCOPES).await;
    let names = tool_names(&modern_list(&env.app, &writer).await);
    assert!(
        names.contains(&"doc_create".to_string()) && !names.contains(&"doc_delete".to_string())
    );

    // Calls re-check: no scope, then no policy.
    let created = call(
        &env,
        &writer,
        "doc_create",
        json!({"workspaceId": ws, "title": "Doomed", "visibility": "WORKSPACE", "content": markdown("bye")}),
    )
    .await;
    let doc_id = structured(&created)["id"].as_str().unwrap().to_string();
    let denied = call(&env, &writer, "doc_delete", json!({"docId": doc_id})).await;
    assert_eq!(error_code(&denied), "insufficient_scope");
    let deleter = token_for(&env, &env.owner_cookie, &format!("{DOC_SCOPES} doc:delete")).await;
    let names = tool_names(&modern_list(&env.app, &deleter).await);
    assert!(
        !names.contains(&"doc_delete".to_string()),
        "destructive is off in the standard policy"
    );
    let denied = call(&env, &deleter, "doc_delete", json!({"docId": doc_id})).await;
    assert_eq!(error_code(&denied), "policy_denied");
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{doc_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.status, StatusCode::OK, "nothing was deleted");

    // An administrator allows destructive actions; the delete then works like the route and is audited.
    let policy = rest(&env, "PUT", &format!("/v1/workspaces/{ws}/mcp-policy"), &env.owner_cookie, None,
        Some(json!({"mcpEnabled": true, "allowWrite": true, "allowDestructive": true, "allowAdministrative": false}))).await;
    assert!(policy.status.is_success(), "{:?}", policy.body);
    let names = tool_names(&modern_list(&env.app, &deleter).await);
    assert!(names.contains(&"doc_delete".to_string()));
    let deleted = call(&env, &deleter, "doc_delete", json!({"docId": doc_id})).await;
    assert!(ok(&deleted), "{:?}", deleted.body);
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{doc_id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    // The page is in the trash: still readable, read-only, with its trash block.
    assert_eq!(web.status, StatusCode::OK, "{:?}", web.body);
    assert_eq!(web.body["rights"]["edit"], false);
    assert!(web.body["trash"].is_object(), "{:?}", web.body);
    // The Audit entry and the call log carry the Workspace resolved from the Doc, not only an argument.
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE action_code = 'mcp.doc_delete' AND workspace_id = $1 AND outcome_code = 'OK'",
    )
    .bind(env.workspace_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(audited, 1);
    let logged: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.mcp_call_log WHERE tool = 'doc_save' OR tool = 'doc_create' AND workspace_id IS NULL",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(logged, 0, "calls on a Doc are logged with their Workspace");
}

/// The trash over MCP: a deleted Doc is listed, read, and restored by the tools; erasing it for good is not a tool at
/// all, however wide the grant and the policy are.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_trash_is_listed_and_restored_by_tools_and_never_erased_by_one(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id.to_string();
    let policy = rest(
        &env,
        "PUT",
        &format!("/v1/workspaces/{ws}/mcp-policy"),
        &env.owner_cookie,
        None,
        Some(json!({"mcpEnabled": true, "allowWrite": true, "allowDestructive": true, "allowAdministrative": true})),
    )
    .await;
    assert!(policy.status.is_success(), "{:?}", policy.body);
    let everything = penfii_core::oauth::scopes::all().join(" ");
    let owner = token_for(&env, &env.owner_cookie, &everything).await;
    let names = tool_names(&modern_list(&env.app, &owner).await);
    for tool in [
        "doc_delete",
        "doc_trash_list",
        "doc_restore_places",
        "doc_restore",
    ] {
        assert!(names.contains(&tool.to_string()), "{tool}");
    }
    assert!(
        names.iter().all(|name| !name.contains("purge")),
        "nothing erases a Doc for good over MCP: {names:?}"
    );
    let unknown = call(
        &env,
        &owner,
        "doc_purge",
        json!({"docId": Uuid::new_v4().to_string()}),
    )
    .await;
    assert!(!ok(&unknown), "{:?}", unknown.body);

    let parent = call(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": ws, "title": "Parent", "visibility": "WORKSPACE", "content": markdown("p")}),
    )
    .await;
    let parent_id = structured(&parent)["id"].as_str().unwrap().to_string();
    let created = call(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": ws, "title": "Leaf", "parentId": parent_id, "visibility": "WORKSPACE", "content": markdown("leaf")}),
    )
    .await;
    let leaf = structured(&created)["id"].as_str().unwrap().to_string();

    let deleted = call(&env, &owner, "doc_delete", json!({"docId": leaf})).await;
    assert!(ok(&deleted), "{:?}", deleted.body);
    // The page reads as it does over HTTP: read-only, with its trash block.
    let read = call(&env, &owner, "doc_get", json!({"docId": leaf})).await;
    assert!(ok(&read), "{:?}", read.body);
    assert_eq!(structured(&read)["rights"]["edit"], false);
    assert!(structured(&read)["trash"].is_object(), "{:?}", read.body);
    // A save is refused with the reason, not as a missing page.
    let saved = call(
        &env,
        &owner,
        "doc_save",
        json!({"docId": leaf, "expectedRevision": structured(&read)["revisionNo"], "title": "Leaf", "content": markdown("changed")}),
    )
    .await;
    assert!(!ok(&saved), "{:?}", saved.body);
    assert_eq!(error_code(&saved), "doc_in_trash", "{:?}", saved.body);

    let listed = call(&env, &owner, "doc_trash_list", json!({"workspaceId": ws})).await;
    assert!(ok(&listed), "{:?}", listed.body);
    let items = structured(&listed)["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 1, "{:?}", listed.body);
    assert_eq!(items[0]["id"], leaf.as_str());
    assert_eq!(items[0]["canRestore"], true);
    let http = rest(
        &env,
        "GET",
        &format!("/v1/workspaces/{ws}/docs/trash"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(
        http.body["items"],
        structured(&listed)["items"],
        "the tool and the route say the same"
    );

    // The parent goes too: the leaf needs a place, and the places are named by the tool.
    let gone = call(&env, &owner, "doc_delete", json!({"docId": parent_id})).await;
    assert!(ok(&gone), "{:?}", gone.body);
    let refused = call(&env, &owner, "doc_restore", json!({"docId": leaf})).await;
    assert!(!ok(&refused), "{:?}", refused.body);
    assert_eq!(error_code(&refused), "restore_place_required");
    let places = call(&env, &owner, "doc_restore_places", json!({"docId": leaf})).await;
    assert!(ok(&places), "{:?}", places.body);
    assert_eq!(structured(&places)["top"], true);
    let restored = call(
        &env,
        &owner,
        "doc_restore",
        json!({"docId": leaf, "parentId": null}),
    )
    .await;
    assert!(ok(&restored), "{:?}", restored.body);
    assert_eq!(structured(&restored)["id"], leaf.as_str());
    assert!(structured(&restored).get("trash").is_none());
    assert_eq!(structured(&restored)["rights"]["edit"], true);
    assert_eq!(structured(&restored)["restore"]["pages"], 1);
    // The parent comes back to where it was.
    let restored = call(&env, &owner, "doc_restore", json!({"docId": parent_id})).await;
    assert!(ok(&restored), "{:?}", restored.body);

    // A token without the write scope may list but not restore; a person who may not manage the page is refused.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read doc:read").await;
    let again = call(&env, &reader, "doc_restore", json!({"docId": leaf})).await;
    assert_eq!(error_code(&again), "insufficient_scope");
}

/// The same rule over MCP: the refusal names what to read and where to send it, and nothing changes.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_sharing_change_that_gives_access_needs_what_was_read(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, "workspace:read doc:read doc:write").await;
    let created = call(
        &env,
        &owner,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Shared", "content": markdown("x")}),
    )
    .await;
    let doc_id = structured(&created)["id"].clone();
    let me = json!({"userId": env.owner_id, "role": "MANAGER"});
    let closed = call(
        &env,
        &owner,
        "doc_set_visibility",
        json!({"docId": doc_id, "visibility": "RESTRICTED"}),
    )
    .await;
    assert!(ok(&closed), "narrowing needs no read: {:?}", closed.body);

    let stale = json!({"visibility": "WORKSPACE"});
    for args in [
        json!({"docId": doc_id, "visibility": "WORKSPACE"}),
        json!({"docId": doc_id, "visibility": "WORKSPACE", "expected": stale}),
    ] {
        let reply = call(&env, &owner, "doc_set_visibility", args).await;
        assert_eq!(error_code(&reply), "version_conflict", "{:?}", reply.body);
    }
    add_member(&env, "newcomer@penfii.test", "MEMBER").await;
    let newcomer_id = user_id(&env, "newcomer@penfii.test").await;
    let list = json!([me, {"userId": newcomer_id, "role": "EDITOR"}]);
    let refused = call(
        &env,
        &owner,
        "doc_set_participants",
        json!({"docId": doc_id, "participants": list}),
    )
    .await;
    assert_eq!(error_code(&refused), "version_conflict");
    assert!(
        refused.body.to_string().contains("expectedParticipants"),
        "{:?}",
        refused.body
    );
    let reply = call(&env, &owner, "doc_get", json!({"docId": doc_id})).await;
    assert_eq!(structured(&reply)["visibility"], "RESTRICTED");
    let reply = call(&env, &owner, "doc_participants", json!({"docId": doc_id})).await;
    assert!(
        !structured(&reply)
            .to_string()
            .contains(&newcomer_id.to_string())
    );

    let added = call(
        &env,
        &owner,
        "doc_set_participants",
        json!({"docId": doc_id, "participants": list, "expectedParticipants": [me]}),
    )
    .await;
    assert!(ok(&added), "{:?}", added.body);

    // A list read before somebody was taken off does not put them back, as a viewer or as a manager.
    for role in ["VIEWER", "MANAGER"] {
        let newcomer = json!({"userId": newcomer_id, "role": role});
        let set = |participants: Value, expected: Option<Value>| {
            let mut args = json!({"docId": doc_id, "participants": participants});
            if let Some(expected) = expected {
                args["expectedParticipants"] = expected;
            }
            call(&env, &owner, "doc_set_participants", args)
        };
        let reply = call(&env, &owner, "doc_participants", json!({"docId": doc_id})).await;
        let now: Vec<Value> = structured(&reply)["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| json!({"userId": p["userId"], "role": p["role"]}))
            .collect();
        let old = json!([me, newcomer]);
        let given = set(old.clone(), Some(json!(now))).await;
        assert!(ok(&given), "{:?}", given.body);
        let taken = set(json!([me]), None).await;
        assert!(ok(&taken), "taking off needs no read: {:?}", taken.body);
        for expected in [None, Some(old.clone())] {
            let reply = set(old.clone(), expected).await;
            assert_eq!(error_code(&reply), "version_conflict", "{:?}", reply.body);
        }
        let reply = call(&env, &owner, "doc_participants", json!({"docId": doc_id})).await;
        assert!(
            !structured(&reply)
                .to_string()
                .contains(&newcomer_id.to_string())
        );
    }
}

/// Removing a member keeps the participant row of whoever made the page; closing that page still needs no read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn closing_a_page_whose_creator_has_left_needs_no_read(pool: PgPool) {
    let env = setup(pool).await;
    let cookie = add_member(&env, "maker@penfii.test", "MEMBER").await;
    let maker_id = user_id(&env, "maker@penfii.test").await;
    let maker = token_for(&env, &cookie, "workspace:read doc:read doc:write").await;
    let owner = token_for(&env, &env.owner_cookie, "workspace:read doc:read doc:write").await;
    let created = call(
        &env,
        &maker,
        "doc_create",
        json!({"workspaceId": env.workspace_id, "title": "Theirs", "content": markdown("x"), "visibility": "WORKSPACE",
               "participants": [{"userId": maker_id, "role": "MANAGER"}, {"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    assert!(ok(&created), "{:?}", created.body);
    let doc_id = structured(&created)["id"].clone();
    let removed = rest(
        &env,
        "DELETE",
        &format!("/v1/workspaces/{}/members/{maker_id}", env.workspace_id),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(removed.status.is_success(), "{:?}", removed.body);

    let closed = call(
        &env,
        &owner,
        "doc_set_visibility",
        json!({"docId": doc_id, "visibility": "RESTRICTED"}),
    )
    .await;
    assert!(ok(&closed), "{:?}", closed.body);
}
