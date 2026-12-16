//! Fields and behaviors the web API had and MCP lacked (PFI-015), each checked against what the web route shows
//! and against the rights and errors of the web route.

use base64::Engine;
use serde_json::{Value, json};
use sqlx::PgPool;

use penfii_core::files::ObjectStore;

use crate::mcp_oauth::{rest, setup, setup_with, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    conversation:read conversation:write doc:read doc:write file:read file:write team:write admin:read";

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async fn upload(env: &crate::mcp_oauth::Env, token: &str) -> String {
    let file = mcp_ok(
        env,
        token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id.to_string(), "filename": "a.png",
               "contentBase64": base64::engine::general_purpose::STANDARD.encode(base64::engine::general_purpose::STANDARD.decode(PNG).unwrap())}),
    )
    .await;
    file["id"].as_str().unwrap().to_string()
}

async fn read_doc(env: &crate::mcp_oauth::Env, id: &str) -> Value {
    rest(
        env,
        "GET",
        &format!("/v1/docs/{id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await
    .body
}

async fn project(env: &crate::mcp_oauth::Env, token: &str, name: &str) -> String {
    let made = mcp_ok(
        env,
        token,
        "project_create",
        json!({"workspaceId": env.workspace_id.to_string(), "name": name}),
    )
    .await;
    made["id"].as_str().unwrap().to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_layout_of_a_doc_changes_without_touching_its_revision(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id.to_string(), "title": "Wide", "visibility": "WORKSPACE",
               "content": {"format": "plain", "value": "x"}}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_string();
    let before = read_doc(&env, &id).await;
    assert_eq!(before["fullWidth"], false);
    let versions_before = mcp_ok(&env, &token, "doc_version_list", json!({"docId": id})).await;

    mcp_ok(
        &env,
        &token,
        "doc_update",
        json!({"docId": id, "fullWidth": true}),
    )
    .await;
    let after = read_doc(&env, &id).await;
    assert_eq!(after["fullWidth"], true);
    assert_eq!(after["revisionNo"], before["revisionNo"]);
    assert_eq!(after["updatedAt"], before["updatedAt"]);
    assert_eq!(
        mcp_ok(&env, &token, "doc_version_list", json!({"docId": id})).await,
        versions_before,
        "a layout change writes no version"
    );
    // A value that is not a switch is named, and a stranger does not learn the page exists.
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_update",
            json!({"docId": id, "fullWidth": "yes"})
        )
        .await,
        "invalid_arguments"
    );
    let stranger = token_for(&env, &env.outsider_cookie, SCOPES).await;
    assert_eq!(
        mcp_err(
            &env,
            &stranger,
            "doc_update",
            json!({"docId": id, "fullWidth": false})
        )
        .await,
        "not_found"
    );
    assert_eq!(read_doc(&env, &id).await["fullWidth"], true);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn comments_take_files_of_the_connected_person_only(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let project_id = project(&env, &token, "Files").await;
    let ticket = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project_id, "title": "t"}),
    )
    .await;
    let page = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": env.workspace_id.to_string(), "title": "d", "visibility": "WORKSPACE",
               "content": {"format": "plain", "value": "x"}}),
    )
    .await;

    let (on_ticket, on_doc) = (upload(&env, &token).await, upload(&env, &token).await);
    let comment = mcp_ok(
        &env,
        &token,
        "ticket_comment",
        json!({"ticketId": ticket["id"], "body": {"format": "plain", "value": "see file"}, "fileIds": [on_ticket]}),
    )
    .await;
    let listed = mcp_ok(
        &env,
        &token,
        "ticket_comments_list",
        json!({"ticketId": ticket["id"]}),
    )
    .await;
    let found = listed["comments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == comment["id"])
        .unwrap()
        .clone();
    assert!(found.to_string().contains(&on_ticket), "{found}");
    let doc_comment = mcp_ok(
        &env,
        &token,
        "doc_comment_create",
        json!({"docId": page["id"], "body": {"format": "plain", "value": "see file"}, "fileIds": [on_doc]}),
    )
    .await;
    let comments = mcp_ok(
        &env,
        &token,
        "doc_comment_list",
        json!({"docId": page["id"]}),
    )
    .await;
    assert!(comments.to_string().contains(&on_doc), "{comments}");

    // A file that is already attached and a malformed id are refused; nothing is written.
    let before = mcp_ok(
        &env,
        &token,
        "ticket_comments_list",
        json!({"ticketId": ticket["id"]}),
    )
    .await["comments"]
        .as_array()
        .unwrap()
        .len();
    for bad in [json!([on_ticket]), json!(["not-a-uuid"])] {
        let err = mcp_err(
            &env,
            &token,
            "ticket_comment",
            json!({"ticketId": ticket["id"], "body": {"format": "plain", "value": "again"}, "fileIds": bad}),
        )
        .await;
        assert!(
            ["invalid_arguments", "file_attached"].contains(&err.as_str()),
            "{err}"
        );
    }
    let after = mcp_ok(
        &env,
        &token,
        "ticket_comments_list",
        json!({"ticketId": ticket["id"]}),
    )
    .await["comments"]
        .as_array()
        .unwrap()
        .len();
    assert_eq!(before, after, "a refused comment writes nothing");

    // An edit adds an upload of the connected person, as the web route does, and refuses one already attached.
    let added = upload(&env, &token).await;
    let edited = mcp_ok(
        &env,
        &token,
        "ticket_comment_edit",
        json!({"ticketId": ticket["id"], "commentId": comment["id"], "expectedVersion": comment["version"],
               "body": {"format": "markdown", "value": format!("see file ![a](penfii:file/{added})")}, "fileIds": [added]}),
    )
    .await;
    assert!(edited.to_string().contains(&added), "{edited}");
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "ticket_comment_edit",
            json!({"ticketId": ticket["id"], "commentId": comment["id"],
                   "body": {"format": "plain", "value": "again"}, "fileIds": [on_doc]}),
        )
        .await,
        "file_attached"
    );
    // A Doc comment's edit does the same (area 4 item 2): it keeps its file, adds an upload, refuses one held elsewhere.
    let doc_added = upload(&env, &token).await;
    let doc_edited = mcp_ok(
        &env,
        &token,
        "doc_comment_edit",
        json!({"docId": page["id"], "commentId": doc_comment["id"],
               "body": {"format": "markdown", "value": format!("see both ![b](penfii:file/{doc_added})")}, "fileIds": [doc_added]}),
    )
    .await;
    let text = doc_edited.to_string();
    assert!(
        text.contains(&doc_added) && text.contains(&on_doc),
        "{doc_edited}"
    );
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_comment_edit",
            json!({"docId": page["id"], "commentId": doc_comment["id"],
                   "body": {"format": "plain", "value": "again"}, "fileIds": [on_ticket]}),
        )
        .await,
        "file_attached"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_made_from_a_message_links_back_only_when_the_message_is_readable(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let project_id = project(&env, &token, "Origins").await;
    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({"workspaceId": ws, "name": "talk", "visibility": "PUBLIC"}),
    )
    .await;
    let message = mcp_ok(&env, &token, "message_send", json!({"conversationId": channel["id"], "body": {"format": "plain", "value": "make a ticket"}})).await;

    let made = mcp_ok(
        &env,
        &token,
        "ticket_create",
        json!({"projectId": project_id, "title": "From chat", "originMessageId": message["id"]}),
    )
    .await;
    let web = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{}", made["id"].as_str().unwrap()),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(
        web.body
            .to_string()
            .contains(message["id"].as_str().unwrap()),
        "{}",
        web.body
    );

    // A message that does not exist is refused.
    let missing = mcp_err(&env, &token, "ticket_create", json!({"projectId": project_id, "title": "x", "originMessageId": "00000000-0000-4000-8000-000000000000"})).await;
    assert_eq!(missing, "invalid_arguments");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_project_takes_teams_and_the_archive_and_trash_are_filtered(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let team = mcp_ok(&env, &token, "team_create", json!({"workspaceId": ws, "name": "Core", "members": [{"userId": env.owner_id, "role": "MANAGER"}]})).await;
    let made = mcp_ok(
        &env,
        &token,
        "project_create",
        json!({"workspaceId": ws, "name": "With team", "teamIds": [team["id"]]}),
    )
    .await;
    let teams = rest(
        &env,
        "GET",
        &format!(
            "/v1/projects/{}/teams/{}/members",
            made["id"].as_str().unwrap(),
            team["id"].as_str().unwrap()
        ),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert!(
        teams.body.to_string().contains(&env.owner_id.to_string()),
        "{}",
        teams.body
    );
    assert_eq!(
        mcp_err(&env, &token, "project_create", json!({"workspaceId": ws, "name": "Bad team", "teamIds": ["00000000-0000-4000-8000-000000000000"]})).await,
        "not_found"
    );

    let project_id = made["id"].as_str().unwrap().to_string();
    let mut ids = Vec::new();
    for (title, kind) in [
        ("Alpha story", "TASK"),
        ("Beta saga", "EPIC"),
        ("Gamma chore", "TASK"),
    ] {
        let t = mcp_ok(
            &env,
            &token,
            "ticket_create",
            json!({"projectId": project_id, "title": title, "hierarchyKind": kind}),
        )
        .await;
        ids.push(t["id"].as_str().unwrap().to_string());
    }
    for id in &ids {
        mcp_ok(&env, &token, "ticket_archive", json!({"ticketId": id})).await;
    }
    let titles = |page: &Value| -> Vec<String> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["title"].as_str().unwrap().to_string())
            .collect()
    };
    let all = mcp_ok(
        &env,
        &token,
        "archive_list",
        json!({"projectId": project_id}),
    )
    .await;
    assert_eq!(all["total"], 3);
    let epics = mcp_ok(
        &env,
        &token,
        "archive_list",
        json!({"projectId": project_id, "kind": "EPIC"}),
    )
    .await;
    assert_eq!(titles(&epics), ["Beta saga"]);
    let text = mcp_ok(
        &env,
        &token,
        "archive_list",
        json!({"projectId": project_id, "text": "gamma"}),
    )
    .await;
    assert_eq!(titles(&text), ["Gamma chore"]);
    let by_key = mcp_ok(
        &env,
        &token,
        "archive_list",
        json!({"projectId": project_id, "sort": "key"}),
    )
    .await;
    assert_eq!(titles(&by_key), ["Alpha story", "Beta saga", "Gamma chore"]);
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "archive_list",
            json!({"projectId": project_id, "kind": "BOGUS"})
        )
        .await,
        "invalid_arguments"
    );

    mcp_ok(&env, &token, "ticket_trash", json!({"ticketId": ids[0]})).await;
    mcp_ok(
        &env,
        &token,
        "ticket_unarchive",
        json!({"ticketId": ids[1]}),
    )
    .await;
    mcp_ok(&env, &token, "ticket_trash", json!({"ticketId": ids[1]})).await;
    let trashed = mcp_ok(&env, &token, "trash_list", json!({"projectId": project_id})).await;
    assert_eq!(trashed["total"], 2);
    let from_archive = mcp_ok(
        &env,
        &token,
        "trash_list",
        json!({"projectId": project_id, "archived": true}),
    )
    .await;
    assert_eq!(titles(&from_archive), ["Alpha story"]);
    let plain = mcp_ok(
        &env,
        &token,
        "trash_list",
        json!({"projectId": project_id, "archived": false, "text": "beta"}),
    )
    .await;
    assert_eq!(titles(&plain), ["Beta saga"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn messages_page_in_both_directions_without_changing_the_default(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let channel = mcp_ok(
        &env,
        &token,
        "channel_create",
        json!({"workspaceId": ws, "name": "pages", "visibility": "PUBLIC"}),
    )
    .await;
    let cid = channel["id"].as_str().unwrap().to_string();
    let mut first = Value::Null;
    for n in 0..5 {
        let m = mcp_ok(
            &env,
            &token,
            "message_send",
            json!({"conversationId": cid, "body": {"format": "plain", "value": format!("m{n}")}}),
        )
        .await;
        if n == 0 {
            first = m;
        }
    }
    let seqs = |page: &Value| -> Vec<i64> {
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["streamSeq"].as_i64().unwrap())
            .collect()
    };

    // The default: newest first, paged back with nextBeforeSeq, and no nextAfterSeq.
    let newest = mcp_ok(
        &env,
        &token,
        "message_list",
        json!({"conversationId": cid, "limit": 2}),
    )
    .await;
    assert!(newest.get("nextAfterSeq").is_none());
    let s = seqs(&newest);
    assert!(s[0] > s[1]);
    let older = mcp_ok(
        &env,
        &token,
        "message_list",
        json!({"conversationId": cid, "limit": 2, "beforeSeq": newest["nextBeforeSeq"]}),
    )
    .await;
    assert!(seqs(&older).iter().all(|x| *x < s[1]));

    // Forward from the oldest known message: the same newest-first page order, continued with nextAfterSeq.
    let from = first["streamSeq"].as_i64().unwrap();
    let forward = mcp_ok(
        &env,
        &token,
        "message_list",
        json!({"conversationId": cid, "limit": 2, "afterSeq": from}),
    )
    .await;
    let f = seqs(&forward);
    assert_eq!(f.len(), 2);
    assert!(f.iter().all(|x| *x > from) && f[0] > f[1]);
    assert_eq!(forward["nextAfterSeq"], f[0]);
    let onward = mcp_ok(
        &env,
        &token,
        "message_list",
        json!({"conversationId": cid, "limit": 2, "afterSeq": forward["nextAfterSeq"]}),
    )
    .await;
    assert!(seqs(&onward).iter().all(|x| *x > f[0]));
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "message_list",
            json!({"conversationId": cid, "beforeSeq": 100, "afterSeq": 1})
        )
        .await,
        "invalid_arguments"
    );

    // A thread pages back from its newest reply as well as forward.
    let root = mcp_ok(
        &env,
        &token,
        "message_send",
        json!({"conversationId": cid, "body": {"format": "plain", "value": "root"}}),
    )
    .await;
    for n in 0..4 {
        mcp_ok(&env, &token, "message_send", json!({"conversationId": cid, "threadRootId": root["id"], "body": {"format": "plain", "value": format!("r{n}")}})).await;
    }
    let forward = mcp_ok(
        &env,
        &token,
        "thread_messages_list",
        json!({"messageId": root["id"], "limit": 3}),
    )
    .await;
    assert_eq!(seqs(&forward).len(), 3);
    assert!(forward.get("nextBeforeSeq").is_none());
    let top = mcp_ok(
        &env,
        &token,
        "thread_messages_list",
        json!({"messageId": root["id"], "limit": 2, "beforeSeq": i64::MAX / 2}),
    )
    .await;
    let t = seqs(&top);
    assert!(t[0] < t[1], "oldest first inside the page");
    let back = mcp_ok(
        &env,
        &token,
        "thread_messages_list",
        json!({"messageId": root["id"], "limit": 2, "beforeSeq": top["nextBeforeSeq"]}),
    )
    .await;
    assert!(seqs(&back).iter().all(|x| *x < t[0]));
}

/// The fields the web API takes for the same work, as `(tool, field)`. Dropping one from the catalog fails here:
/// an omission must be a decision with a reason in `INTENDED_DIFFERENCES`, not an accident.
const WEB_FIELDS_IN_MCP: &[(&str, &str)] = &[
    ("doc_create", "content"),
    ("doc_save", "content"),
    ("doc_save", "expectedRevision"),
    ("doc_update", "fullWidth"),
    ("doc_comment_create", "fileIds"),
    ("doc_comment_edit", "expectedVersion"),
    ("ticket_comment", "fileIds"),
    ("ticket_comment_edit", "fileIds"),
    ("ticket_copy", "statusId"),
    ("ticket_create", "originMessageId"),
    ("ticket_create", "derivedFrom"),
    ("search", "timeZone"),
    ("ticket_create", "fileIds"),
    ("project_create", "teamIds"),
    ("archive_list", "text"),
    ("archive_list", "kind"),
    ("archive_list", "sort"),
    ("trash_list", "text"),
    ("trash_list", "archived"),
    ("trash_list", "sort"),
    ("message_list", "beforeSeq"),
    ("message_list", "afterSeq"),
    ("thread_messages_list", "beforeSeq"),
    ("thread_messages_list", "afterSeq"),
    ("file_upload_start", "filename"),
];

/// Differences that are meant, with the reason. A new one needs the owner's approval.
const INTENDED_DIFFERENCES: &[(&str, &str, &str)] = &[
    (
        "conversation_changes_list",
        "beforeSeq",
        "a change feed is consumed forward from the last seen changeSeq; reading it backwards has no use",
    ),
    (
        "invitation_create",
        "role=OWNER/ADMIN",
        "inviting a privileged role stays web-only (security boundary, PFI-003)",
    ),
];

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_listed_web_field_is_an_argument_of_its_tool_and_every_difference_has_a_reason(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let listed = crate::mcp_oauth::modern_list(&env.app, &token).await;
    let tools = listed.body["result"]["tools"].as_array().unwrap();
    for (tool, field) in WEB_FIELDS_IN_MCP {
        let found = tools
            .iter()
            .find(|t| t["name"] == *tool)
            .unwrap_or_else(|| panic!("{tool} is not in the catalog"));
        assert!(
            found["inputSchema"]["properties"].get(*field).is_some(),
            "{tool} lost its {field} argument"
        );
    }
    for (tool, field, reason) in INTENDED_DIFFERENCES {
        assert!(reason.len() > 20, "{tool}.{field} needs a real reason");
        if let Some(found) = tools.iter().find(|t| t["name"] == *tool)
            && !field.contains('=')
        {
            assert!(
                found["inputSchema"]["properties"].get(*field).is_none(),
                "{tool}.{field} is now supported: remove it from the exceptions"
            );
        }
    }
}
