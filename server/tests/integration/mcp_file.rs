//! MCP file operations against the router. Helpers: `crate::mcp_oauth`.

use axum::{body::Body, http::Request};
use base64::Engine;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, error_code, modern_call, modern_call_body, modern_list, rest, setup,
    setup_with, structured, token_for, tool_names,
};
use crate::mcp_support::set_policy;

const SCOPES: &str = "workspace:read file:read file:write ticket:read ticket:write";

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

async fn project_and_ticket(env: &Env, token: &str) -> (String, String) {
    let project = rest(
        env,
        "POST",
        &format!("/v1/workspaces/{}/projects", env.workspace_id),
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"name": "Files", "teamIds": []})),
    )
    .await;
    let project_id = project.body["id"].as_str().unwrap().to_string();
    let ticket = modern_call(
        &env.app,
        token,
        "ticket_create",
        json!({"projectId": project_id, "title": "Has a file"}),
    )
    .await;
    assert_eq!(ticket.body["result"]["isError"], false, "{:?}", ticket.body);
    (
        project_id,
        structured(&ticket)["id"].as_str().unwrap().to_string(),
    )
}

fn ok(reply: &crate::common::Reply) -> &Value {
    assert_eq!(reply.body["result"]["isError"], false, "{:?}", reply.body);
    structured(reply)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn small_upload_attach_download_round_trip_matches_the_web(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (_project, ticket) = project_and_ticket(&env, &token).await;
    let content = b"hello from an MCP client\n";

    let up = modern_call(
        &env.app,
        &token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "note.txt", "contentBase64": b64(content)}),
    )
    .await;
    let file = ok(&up).clone();
    assert_eq!(file["state"], "AVAILABLE", "{file}");
    assert_eq!(file["byteSize"], content.len());
    let text = file.to_string();
    assert!(
        !text.contains("storage") && !text.contains("workspaces/") && !text.contains("http"),
        "no storage key or URL: {text}"
    );
    let file_id = file["id"].as_str().unwrap().to_string();

    let attach = modern_call(
        &env.app,
        &token,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": file_id}),
    )
    .await;
    let attached = ok(&attach).clone();
    let attachment_id = attached["id"].as_str().unwrap().to_string();
    // A retry is the same attachment, not a second one.
    let again = modern_call(
        &env.app,
        &token,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": file_id}),
    )
    .await;
    assert_eq!(ok(&again)["id"], attachment_id.as_str());

    // The list is what the web route lists.
    let listed = modern_call(
        &env.app,
        &token,
        "ticket_attachment_list",
        json!({"ticketId": ticket}),
    )
    .await;
    let web = rest(
        &env,
        "GET",
        &format!("/v1/tickets/{ticket}/attachments"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(ok(&listed)["attachments"], web.body);
    assert_eq!(web.body.as_array().unwrap().len(), 1);

    // Download through MCP returns the bytes the web download returns.
    let read = modern_call(
        &env.app,
        &token,
        "attachment_download",
        json!({"attachmentId": attachment_id}),
    )
    .await;
    let got = ok(&read);
    assert_eq!(got["filename"], "note.txt");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(got["contentBase64"].as_str().unwrap())
        .unwrap();
    assert_eq!(bytes, content);
    assert!(!got.to_string().contains("workspaces/"), "no storage key");

    // The audit rows carry the Workspace although the calls name a Ticket / attachment.
    let logged: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT operation, workspace_id FROM penfii.mcp_call_log
         WHERE operation IN ('ticket_attachment.list','ticket_attachment.add','attachment.download','file.create_small')",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert!(logged.len() >= 4);
    assert!(
        logged.iter().all(|(_, ws)| *ws == Some(env.workspace_id)),
        "{logged:?}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn size_encoding_and_storage_limits_are_enforced(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let call = |args: Value| modern_call(&env.app, &token, "file_create_small", args);

    let too_big = vec![7u8; 256 * 1024 + 1];
    let reply = call(json!({"workspaceId": env.workspace_id, "filename": "big.bin", "contentBase64": b64(&too_big)})).await;
    assert_eq!(
        error_code(&reply),
        "file_too_large",
        "{:?} {}",
        reply.body,
        reply.status
    );
    // Far beyond the cap the request is refused before it is even parsed (HTTP 413) or by the tool.
    let huge = "A".repeat(2_000_000);
    let reply = call(
        json!({"workspaceId": env.workspace_id, "filename": "big.bin", "contentBase64": huge}),
    )
    .await;
    assert!(
        reply.status.as_u16() == 413 || error_code(&reply) == "file_too_large",
        "{:?} {}",
        reply.body,
        reply.status
    );
    let near = "A".repeat(400_000);
    let reply = call(
        json!({"workspaceId": env.workspace_id, "filename": "big.bin", "contentBase64": near}),
    )
    .await;
    assert_eq!(
        error_code(&reply),
        "file_too_large",
        "{:?} {}",
        reply.body,
        reply.status
    );
    let reply =
        call(json!({"workspaceId": env.workspace_id, "filename": "x.txt", "contentBase64": "***"}))
            .await;
    assert_eq!(error_code(&reply), "invalid_arguments");
    let reply =
        call(json!({"workspaceId": env.workspace_id, "filename": "x.txt", "contentBase64": ""}))
            .await;
    assert_eq!(error_code(&reply), "invalid_arguments");
    let exact = vec![b'a'; 256 * 1024];
    let reply = call(json!({"workspaceId": env.workspace_id, "filename": "exact.txt", "contentBase64": b64(&exact)})).await;
    ok(&reply);
    // Nothing half-made is left from the refused ones.
    let stuck: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.files WHERE state = 'UPLOADING'")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(stuck, 0);

    // A file over a larger limit than MCP carries is read back with a pointer to the web app.
    let big_id = {
        let created = rest(
            &env,
            "POST",
            &format!("/v1/workspaces/{}/files", env.workspace_id),
            &env.owner_cookie,
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"filename": "x.txt", "byteSize": 5})),
        )
        .await;
        created.body["id"].as_str().unwrap().to_string()
    };
    // A pending upload is not readable content.
    let pending = modern_call(&env.app, &token, "file_download", json!({"fileId": big_id})).await;
    assert_eq!(error_code(&pending), "not_found");
}

async fn check_inline_boundaries(pool: PgPool, custom: Option<usize>, limit: usize) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory());
        config.limits.mcp_small_file_max_bytes = custom;
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (_project, ticket) = project_and_ticket(&env, &token).await;
    let catalog = modern_list(&env.app, &token).await;
    let advertised = catalog.body["result"]["tools"].as_array().unwrap();
    let limit_text = limit.to_string();
    for name in ["file_create_small", "file_download", "attachment_download"] {
        let tool = advertised.iter().find(|tool| tool["name"] == name).unwrap();
        assert!(tool["description"].as_str().unwrap().contains(&limit_text));
        assert!(tool["inputSchema"].to_string().contains(&limit_text));
        if name == "file_create_small" {
            assert_eq!(
                tool["inputSchema"]["properties"]["contentBase64"]["maxLength"],
                limit.div_ceil(3) * 4 + 4
            );
        }
    }

    let filename = format!("{}.txt", "😀".repeat(49));
    let exact = vec![b'a'; limit];
    let too_big = vec![b'b'; limit + 1];
    let upload_args = |bytes: &[u8]| json!({"workspaceId": env.workspace_id, "filename": filename, "contentBase64": b64(bytes)});
    let tool = "file_create_small";
    let request_bytes = modern_call_body(tool, upload_args(&exact))
        .to_string()
        .len();
    assert!(request_bytes < 1024 * 1024, "{request_bytes}");
    let created = modern_call(&env.app, &token, tool, upload_args(&exact)).await;
    let small_id = ok(&created)["id"].as_str().unwrap();
    let refused = modern_call(&env.app, &token, tool, upload_args(&too_big)).await;
    assert_eq!(error_code(&refused), "file_too_large");
    let guidance = structured(&refused)["error"]["message"].as_str().unwrap();
    for part in [
        &limit_text,
        "file_upload_start",
        "PUT",
        "file_status",
        "AVAILABLE",
        "attach",
        "web app",
    ] {
        assert!(guidance.contains(part), "{guidance}");
    }

    // The web upload accepts limit+1. It supplies a completed file to both inline download tools.
    let pending = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{}/files", env.workspace_id),
        &env.owner_cookie,
        None,
        Some(json!({"filename": filename, "byteSize": too_big.len()})),
    )
    .await;
    let big_id = pending.body["id"].as_str().unwrap();
    let upload = Request::builder()
        .method("PUT")
        .uri(format!("/v1/files/{big_id}/content"))
        .header("cookie", &env.owner_cookie)
        .header("x-penfii-client", "1")
        .header("content-length", too_big.len())
        .body(Body::from(too_big))
        .unwrap();
    let completed = crate::common::send(&env.app, upload).await;
    assert_eq!(completed.body["state"], "AVAILABLE", "{}", completed.body);

    let exact_base64 = b64(&exact);
    for (file_id, oversized) in [(small_id, false), (big_id, true)] {
        let read = modern_call(
            &env.app,
            &token,
            "file_download",
            json!({"fileId": file_id}),
        )
        .await;
        let attachment = modern_call(
            &env.app,
            &token,
            "ticket_attachment_add",
            json!({"ticketId": ticket, "fileId": file_id}),
        )
        .await;
        let attached_read = modern_call(
            &env.app,
            &token,
            "attachment_download",
            json!({"attachmentId": ok(&attachment)["id"]}),
        )
        .await;
        for reply in [&read, &attached_read] {
            if oversized {
                assert_eq!(error_code(reply), "file_too_large");
                let guidance = structured(reply)["error"]["message"].as_str().unwrap();
                for part in [&limit_text, "file_download_link", "GET", "web app"] {
                    assert!(guidance.contains(part), "{guidance}");
                }
            } else {
                assert_eq!(ok(reply)["byteSize"], limit);
                assert!(ok(reply)["contentBase64"].as_str() == Some(exact_base64.as_str()));
                assert!(reply.bytes.len() < 1024 * 1024);
            }
        }
        if !oversized {
            eprintln!(
                "inline limit={limit} request={request_bytes} upload_response={} file_response={} attachment_response={}",
                created.bytes.len(),
                read.bytes.len(),
                attached_read.bytes.len()
            );
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn default_inline_file_boundaries(pool: PgPool) {
    check_inline_boundaries(pool, None, 262_144).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn maximum_inline_file_boundaries(pool: PgPool) {
    check_inline_boundaries(pool, Some(524_288), 524_288).await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_unset_inline_limit_keeps_the_smaller_core_file_limit(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory());
        config.limits.file_max_bytes = Some(2048);
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let upload = |size| {
        modern_call(
            &env.app,
            &token,
            "file_create_small",
            json!({"workspaceId": env.workspace_id, "filename": "core.txt", "contentBase64": b64(&vec![b'a'; size])}),
        )
    };
    assert_eq!(ok(&upload(2048).await)["byteSize"], 2048);
    let refused = upload(2049).await;
    assert_eq!(error_code(&refused), "invalid_arguments");
    assert!(
        structured(&refused)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("2048 bytes")
    );
    let listed = modern_list(&env.app, &token).await;
    assert!(
        listed.body["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| {
                tool["name"] == "attachment_download"
                    && tool["description"].as_str().unwrap().contains("2048 bytes")
            })
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn without_object_storage_the_tool_says_so(pool: PgPool) {
    let env = setup(pool).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let reply = modern_call(
        &env.app,
        &token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "a.txt", "contentBase64": b64(b"abc")}),
    )
    .await;
    assert_eq!(
        error_code(&reply),
        "storage_unconfigured",
        "{:?}",
        reply.body
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deleting_and_detaching_are_destructive_and_follow_the_core_rules(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (_project, ticket) = project_and_ticket(&env, &token).await;
    let upload = |name: &'static str| {
        let (app, token, ws) = (env.app.clone(), token.clone(), env.workspace_id);
        async move {
            let reply = modern_call(
                &app,
                &token,
                "file_create_small",
                json!({"workspaceId": ws, "filename": name, "contentBase64": b64(b"data")}),
            )
            .await;
            structured(&reply)["id"].as_str().unwrap().to_string()
        }
    };
    let attached_file = upload("kept.txt").await;
    let loose_file = upload("loose.txt").await;
    let attach = modern_call(
        &env.app,
        &token,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": attached_file}),
    )
    .await;
    let attachment_id = ok(&attach)["id"].as_str().unwrap().to_string();

    // Destructive is off by default in a Workspace: refused, and hidden from tools/list.
    let denied = modern_call(
        &env.app,
        &token,
        "file_delete",
        json!({"fileId": loose_file}),
    )
    .await;
    assert_eq!(error_code(&denied), "policy_denied");
    let list = modern_list(&env.app, &token).await;
    let names = tool_names(&list);
    assert!(names.contains(&"file_create_small".to_string()));
    assert!(!names.contains(&"file_delete".to_string()));
    assert!(!names.contains(&"ticket_attachment_remove".to_string()));

    set_policy(&env, true, true, false).await;
    let list = modern_list(&env.app, &token).await;
    assert!(tool_names(&list).contains(&"file_delete".to_string()));
    assert!(crate::mcp_oauth::tool_destructive(&list, "file_delete"));

    let attached_delete = modern_call(
        &env.app,
        &token,
        "file_delete",
        json!({"fileId": attached_file}),
    )
    .await;
    assert_eq!(error_code(&attached_delete), "file_attached");
    let deleted = modern_call(
        &env.app,
        &token,
        "file_delete",
        json!({"fileId": loose_file}),
    )
    .await;
    assert_eq!(ok(&deleted)["deleted"], true);
    // Deleting again is harmless.
    let gone = modern_call(
        &env.app,
        &token,
        "file_delete",
        json!({"fileId": loose_file}),
    )
    .await;
    assert_eq!(gone.body["result"]["isError"], false, "{:?}", gone.body);

    let removed = modern_call(
        &env.app,
        &token,
        "ticket_attachment_remove",
        json!({"ticketId": ticket, "attachmentId": attachment_id}),
    )
    .await;
    assert_eq!(ok(&removed)["removed"], true);
    let listed = modern_call(
        &env.app,
        &token,
        "ticket_attachment_list",
        json!({"ticketId": ticket}),
    )
    .await;
    assert!(ok(&listed)["attachments"].as_array().unwrap().is_empty());
    // Destructive calls are also in the Workspace audit.
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.audit_entries WHERE workspace_id = $1 AND action_code LIKE 'mcp.file_delete'",
    )
    .bind(env.workspace_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(audited >= 2, "{audited}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn scopes_policy_membership_and_other_peoples_files_are_checked(pool: PgPool) {
    let env = setup_with(pool, |config| {
        config.objects = Some(ObjectStore::in_memory())
    })
    .await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (_project, ticket) = project_and_ticket(&env, &owner).await;
    let created = modern_call(
        &env.app,
        &owner,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "mine.txt", "contentBase64": b64(b"private")}),
    )
    .await;
    let file_id = ok(&created)["id"].as_str().unwrap().to_string();

    // A read-only grant also lists the write tools, and is refused with the scope it lacks.
    let reader = token_for(&env, &env.owner_cookie, "workspace:read file:read").await;
    let names = tool_names(&modern_list(&env.app, &reader).await);
    assert!(names.contains(&"file_download".to_string()));
    assert!(names.contains(&"file_create_small".to_string()));
    let refused = modern_call(
        &env.app,
        &reader,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "a.txt", "contentBase64": b64(b"abc")}),
    )
    .await;
    assert_eq!(error_code(&refused), "insufficient_scope");
    assert_eq!(refused.status.as_u16(), 403);

    // Another person's pending upload is not readable, whoever asks.
    let member_cookie = add_member(&env, "member@penfii.test", "MEMBER").await;
    let member = token_for(&env, &member_cookie, SCOPES).await;
    let peek = modern_call(
        &env.app,
        &member,
        "file_download",
        json!({"fileId": file_id}),
    )
    .await;
    assert_eq!(error_code(&peek), "not_found");
    let drop_it = modern_call(&env.app, &member, "file_delete", json!({"fileId": file_id})).await;
    assert!(matches!(
        error_code(&drop_it),
        "not_found" | "policy_denied"
    ));
    // The member's own upload works, but the owner's private project's Ticket is not theirs.
    let own = modern_call(
        &env.app,
        &member,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "m.txt", "contentBase64": b64(b"m")}),
    )
    .await;
    let own_id = ok(&own)["id"].as_str().unwrap().to_string();
    let listed = modern_call(
        &env.app,
        &member,
        "ticket_attachment_list",
        json!({"ticketId": ticket}),
    )
    .await;
    assert_eq!(error_code(&listed), "not_found");
    let attach = modern_call(
        &env.app,
        &member,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": own_id}),
    )
    .await;
    assert_eq!(error_code(&attach), "not_found");

    // An outsider of this Workspace gets nothing, and creates nothing.
    let outsider = token_for(&env, &env.outsider_cookie, SCOPES).await;
    let out = modern_call(
        &env.app,
        &outsider,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "o.txt", "contentBase64": b64(b"o")}),
    )
    .await;
    assert_eq!(out.body["result"]["isError"], true);
    let out = modern_call(
        &env.app,
        &outsider,
        "ticket_attachment_list",
        json!({"ticketId": ticket}),
    )
    .await;
    assert_eq!(out.body["result"]["isError"], true);

    // A member removed from the Workspace loses the tools at once.
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE workspace_id = $1 AND role = 'MEMBER'")
        .bind(env.workspace_id)
        .execute(&env.pool)
        .await
        .unwrap();
    let after = modern_call(
        &env.app,
        &member,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "late.txt", "contentBase64": b64(b"x")}),
    )
    .await;
    assert_eq!(after.body["result"]["isError"], true, "{:?}", after.body);

    // Write access turned off by the Workspace: refused and hidden. (A new consent replaced the
    // owner's grant when the read-only token was made, so the owner connects again.)
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    set_policy(&env, false, false, false).await;
    let blocked = modern_call(
        &env.app,
        &owner,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "p.txt", "contentBase64": b64(b"p")}),
    )
    .await;
    assert_eq!(
        error_code(&blocked),
        "policy_denied",
        "{:?} {}",
        blocked.body,
        blocked.status
    );
    // Reads stay available under a no-write policy.
    let still = modern_call(
        &env.app,
        &owner,
        "file_download",
        json!({"fileId": file_id}),
    )
    .await;
    assert_eq!(still.body["result"]["isError"], false, "{:?}", still.body);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_download_during_a_storage_outage_says_try_again_and_works_after_it(pool: PgPool) {
    let store = ObjectStore::in_memory();
    let objects = store.clone();
    let env = setup_with(pool, move |config| config.objects = Some(objects)).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (_project, ticket) = project_and_ticket(&env, &token).await;
    let up = modern_call(
        &env.app,
        &token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "note.txt", "contentBase64": b64(b"kept")}),
    )
    .await;
    let file_id = ok(&up)["id"].as_str().unwrap().to_string();
    let attach = modern_call(
        &env.app,
        &token,
        "ticket_attachment_add",
        json!({"ticketId": ticket, "fileId": file_id}),
    )
    .await;
    let attachment_id = ok(&attach)["id"].as_str().unwrap().to_string();
    // A file of one's own that is not attached anywhere is read with file_download.
    let loose = modern_call(
        &env.app,
        &token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "loose.txt", "contentBase64": b64(b"loose")}),
    )
    .await;
    let loose_id = ok(&loose)["id"].as_str().unwrap().to_string();

    store.simulate_outage(true);
    for (tool, args) in [
        ("file_download", json!({"fileId": loose_id})),
        (
            "attachment_download",
            json!({"attachmentId": attachment_id}),
        ),
    ] {
        let reply = modern_call(&env.app, &token, tool, args).await;
        assert_eq!(
            error_code(&reply),
            "storage_unavailable",
            "{tool}: {:?}",
            reply.body
        );
        assert!(
            !reply.body.to_string().contains("workspaces/"),
            "no storage key"
        );
    }
    // Somebody who may not read it still learns nothing, outage or not.
    let other = modern_call(
        &env.app,
        &token,
        "attachment_download",
        json!({"attachmentId": Uuid::new_v4()}),
    )
    .await;
    assert_eq!(error_code(&other), "not_found", "{:?}", other.body);

    store.simulate_outage(false);
    let read = modern_call(
        &env.app,
        &token,
        "attachment_download",
        json!({"attachmentId": attachment_id}),
    )
    .await;
    assert_eq!(ok(&read)["contentBase64"], b64(b"kept"));
}
