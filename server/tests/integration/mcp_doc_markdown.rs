//! Markdown tables and pictures of the server's own files become native blocks when a Doc is written through
//! MCP, the same way in `doc_create`, `doc_save` and `doc_blocks_edit`; a picture that cannot be used fails the
//! whole write.

use base64::Engine;
use penfii_core::files::ObjectStore;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{add_member, rest, setup_with, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};

const SCOPES: &str = "workspace:read member:read doc:read doc:write file:read file:write";
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TABLE: &str =
    "| Name | Role |\n|:-----|-----:|\n| **Kim** | dev |\n| Lee | [site](https://example.com) |\n";

fn types(page: &Value) -> Vec<String> {
    page["content"]["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["type"].as_str().unwrap().to_string())
        .collect()
}

/// The page's blocks without their ids, to compare what two paths made from the same Markdown.
fn shape(blocks: &Value) -> Value {
    match blocks {
        Value::Array(items) => Value::Array(items.iter().map(shape).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, _)| key.as_str() != "id")
                .map(|(key, value)| (key.clone(), shape(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

async fn upload(env: &crate::mcp_oauth::Env, token: &str) -> String {
    let file = mcp_ok(
        env,
        token,
        "file_create_small",
        json!({"workspaceId": env.workspace_id, "filename": "shot.png",
               "contentBase64": base64::engine::general_purpose::STANDARD.decode(PNG).map(|b| base64::engine::general_purpose::STANDARD.encode(b)).unwrap()}),
    )
    .await;
    assert_eq!(file["state"], "AVAILABLE", "{file}");
    file["id"].as_str().unwrap().to_string()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_gfm_table_is_a_table_block_in_create_save_and_block_edit_alike(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();

    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Tables", "visibility": "WORKSPACE",
               "content": {"format": "markdown", "value": format!("# Team\n\n{TABLE}\nafter")}}),
    )
    .await;
    assert_eq!(types(&created), ["heading", "table", "paragraph"]);
    let id = created["id"].as_str().unwrap().to_string();
    let rows = created["content"]["blocks"][1]["content"]["rows"]
        .as_array()
        .unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[1]["cells"][0][0]["styles"]["bold"], true);
    assert_eq!(rows[2]["cells"][1][0]["type"], "link");

    // The web shows the same blocks, and the Markdown reading is a table again.
    let web = rest(
        &env,
        "GET",
        &format!("/v1/docs/{id}"),
        &env.owner_cookie,
        None,
        None,
    )
    .await;
    assert_eq!(web.body["content"], created["content"]);
    let md = mcp_ok(
        &env,
        &token,
        "doc_get",
        json!({"docId": id, "representation": "markdown"}),
    )
    .await;
    assert!(
        md["markdown"]
            .as_str()
            .unwrap()
            .contains("| Name | Role |\n| --- | --- |\n| **Kim** | dev |"),
        "{md}"
    );

    // doc_save and doc_blocks_edit make the same table from the same Markdown.
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": id, "expectedRevision": created["revisionNo"], "response": "full",
               "content": {"format": "markdown", "value": TABLE}}),
    )
    .await;
    assert_eq!(types(&saved), ["table"]);
    let edited = mcp_ok(
        &env,
        &token,
        "doc_blocks_edit",
        json!({"docId": id, "expectedRevision": saved["revisionNo"], "response": "full",
               "operations": [{"op": "insert", "at": "end", "content": {"format": "markdown", "value": TABLE}}]}),
    )
    .await;
    assert_eq!(types(&edited), ["table", "table"]);
    assert_eq!(
        shape(&edited["content"]["blocks"][0]),
        shape(&edited["content"]["blocks"][1]),
        "the same Markdown is the same table whichever tool wrote it"
    );

    // A table in a Ticket description (the legacy conversion) is unchanged: it stays text.
    let project = rest(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        &env.owner_cookie,
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"name": "Table project", "teamIds": []})),
    )
    .await
    .body["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ticket_token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read ticket:read ticket:write project:read project:write",
    )
    .await;
    let ticket = mcp_ok(
        &env,
        &ticket_token,
        "ticket_create",
        json!({"projectId": project, "title": "t",
        "description": {"format": "markdown", "value": TABLE}}),
    )
    .await;
    assert!(
        !ticket.to_string().contains("\"type\":\"table\""),
        "{ticket}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_picture_of_a_file_becomes_an_image_block_and_one_that_cannot_be_used_fails_the_write(
    pool: PgPool,
) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let file = upload(&env, &token).await;
    let picture = format!("![the screen](/v1/files/{file}/content)");

    // create: a file the person can read is a picture.
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Pictures", "visibility": "WORKSPACE",
               "content": {"format": "markdown", "value": format!("before\n\n{picture}\n\nafter")}}),
    )
    .await;
    assert_eq!(types(&created), ["paragraph", "image", "paragraph"]);
    let image = &created["content"]["blocks"][1];
    assert_eq!(image["props"]["url"], format!("/v1/files/{file}/content"));
    assert_eq!(image["props"]["caption"], "the screen");
    let id = created["id"].as_str().unwrap().to_string();

    // A file that does not exist, or that the person cannot read, fails the whole create the same way.
    let ghost = Uuid::new_v4();
    for name in ["Ghost", "Ghost 2"] {
        assert_eq!(
            mcp_err(&env, &token, "doc_create", json!({"workspaceId": ws, "title": name, "visibility": "WORKSPACE",
                "content": {"format": "markdown", "value": format!("![x](/v1/files/{ghost}/content)")}})).await,
            "doc_file_unusable"
        );
    }
    let titled: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.doc_pages WHERE title LIKE 'Ghost%'")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(titled, 0, "a failed create makes no page");
    // Somebody else's upload that is attached to nothing is not theirs to use (the file of the page above is
    // readable by anyone who can read that page, which is the rule for every file of a page).
    let loose = upload(&env, &token).await;
    let other_cookie = add_member(&env, "other@penfii.test", "MEMBER").await;
    let other = token_for(&env, &other_cookie, SCOPES).await;
    assert_eq!(
        mcp_err(
            &env,
            &other,
            "doc_create",
            json!({"workspaceId": ws, "title": "Mine now", "visibility": "WORKSPACE",
            "content": {"format": "markdown", "value": format!("![x](/v1/files/{loose}/content)")}})
        )
        .await,
        "doc_file_unusable",
        "an upload of somebody else is not usable, and the answer does not say whether it exists"
    );

    // save and block edit: the file must be attached to the page; until then nothing is saved.
    let fresh = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "Empty", "visibility": "WORKSPACE"}),
    )
    .await;
    let fresh_id = fresh["id"].as_str().unwrap().to_string();
    let unchanged = |page: &Value| page["revisionNo"].clone();
    assert_eq!(
        mcp_err(
            &env,
            &token,
            "doc_save",
            json!({"docId": fresh_id, "expectedRevision": fresh["revisionNo"],
            "content": {"format": "markdown", "value": picture.clone()}})
        )
        .await,
        "doc_file_unusable"
    );
    assert_eq!(
        mcp_err(&env, &token, "doc_blocks_edit", json!({"docId": fresh_id, "expectedRevision": fresh["revisionNo"],
            "operations": [{"op": "insert", "at": "end", "content": {"format": "markdown", "value": picture.clone()}}]})).await,
        "doc_file_unusable"
    );
    let still = mcp_ok(&env, &token, "doc_get", json!({"docId": fresh_id})).await;
    assert_eq!(unchanged(&still), unchanged(&fresh));
    mcp_ok(
        &env,
        &token,
        "doc_file_attach",
        json!({"docId": fresh_id, "fileId": file}),
    )
    .await;
    let attached = mcp_ok(&env, &token, "doc_get", json!({"docId": fresh_id})).await;
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({"docId": fresh_id, "expectedRevision": attached["revisionNo"], "response": "full",
        "content": {"format": "markdown", "value": picture.clone()}}),
    )
    .await;
    assert_eq!(types(&saved), ["image"]);
    let edited = mcp_ok(&env, &token, "doc_blocks_edit", json!({"docId": fresh_id, "expectedRevision": saved["revisionNo"], "response": "full",
        "operations": [{"op": "insert", "at": "start", "content": {"format": "markdown", "value": picture}}]})).await;
    assert_eq!(types(&edited), ["image", "image"]);
    assert_eq!(id.len(), 36);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_external_image_stays_text_with_a_warning_and_html_is_kept_as_before(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let ws = env.workspace_id.to_string();
    let created = mcp_ok(
        &env,
        &token,
        "doc_create",
        json!({"workspaceId": ws, "title": "External", "visibility": "WORKSPACE", "response": "summary",
               "content": {"format": "markdown", "value": "![logo](https://example.com/a.png)\n\n<div>raw</div>\n"}}),
    )
    .await;
    let codes: Vec<&str> = created["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["code"].as_str().unwrap())
        .collect();
    assert!(codes.contains(&"external_image"), "{created}");
    let read = mcp_ok(&env, &token, "doc_get", json!({"docId": created["id"]})).await;
    assert!(
        types(&read).iter().all(|t| t == "paragraph"),
        "nothing was fetched or rendered as an image"
    );
    let text = read["content"].to_string();
    assert!(
        text.contains("https://example.com/a.png") && text.contains("raw"),
        "{text}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn doc_creation_receipt_replays_even_when_its_original_image_is_gone(pool: PgPool) {
    let env = setup_with(pool, |c| c.objects = Some(ObjectStore::in_memory())).await;
    let token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let file = upload(&env, &token).await;
    let args = json!({"workspaceId": env.workspace_id, "title": "Picture receipt",
        "idempotencyKey": "picture-receipt", "content": {"format": "markdown",
        "value": format!("![x](/v1/files/{file}/content)")}});
    let created = mcp_ok(&env, &token, "doc_create", args.clone()).await;
    let saved = mcp_ok(
        &env,
        &token,
        "doc_save",
        json!({
            "docId": created["id"], "expectedRevision": created["revisionNo"],
            "content": {"format": "plain", "value": "The picture was removed."}
        }),
    )
    .await;
    // Simulate the retired file after the new document revision stopped referencing it.
    sqlx::query("UPDATE penfii.files SET deleted_at = now() WHERE id = $1")
        .bind(Uuid::parse_str(&file).unwrap())
        .execute(&env.pool)
        .await
        .unwrap();

    let replayed = mcp_ok(&env, &token, "doc_create", args.clone()).await;
    assert_eq!(replayed["id"], created["id"]);
    assert_eq!(replayed["createdRevisionNo"], created["revisionNo"]);
    assert_eq!(replayed["revisionNo"], saved["revisionNo"]);

    let mut fresh = args;
    fresh["idempotencyKey"] = json!("unused-picture-receipt");
    assert_eq!(
        mcp_err(&env, &token, "doc_create", fresh).await,
        "doc_file_unusable"
    );
}
