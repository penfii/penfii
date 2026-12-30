//! The data step of the Markdown release (PFI-097): batched, repeatable, nothing lost, nothing emitted.

use super::docs::{api, page_content};
use super::{World, channel, send, workspace};
use axum::http::StatusCode;
use penfii_core::markdown_migration::{self as mm, Context, Converted, LegacyConverter, Value};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

async fn create_markdown_doc(world: &World, ws: Uuid, title: &str) -> Value {
    let (status, doc) = api(
        world,
        "POST",
        &world.owner_cookie,
        &format!("/v1/workspaces/{ws}/docs"),
        Some(json!({
            "title": title, "visibility":"WORKSPACE", "contentMd": title
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{doc}");
    doc
}

/// Marks what it converted; refuses anything containing `FAIL`.
struct Fake;

impl LegacyConverter for Fake {
    fn doc(&self, content: &Value, context: Context) -> Result<Converted, String> {
        let text = content.to_string();
        if text.contains("FAIL") {
            return Err("cannot convert".into());
        }
        Ok(Converted {
            markdown: format!("doc/{context:?}/{text}"),
            losses: vec![("underline".into(), 2)],
        })
    }
    fn richtext(&self, body: &Value, context: Context) -> Result<Converted, String> {
        let text = body.to_string();
        if text.contains("FAIL") {
            return Err("cannot convert".into());
        }
        Ok(Converted {
            markdown: format!("rt/{context:?}/{text}"),
            losses: vec![],
        })
    }
}

async fn count(pool: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn rows_are_converted_in_batches_once_and_failures_are_listed(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("md-{}", Uuid::new_v4())).await;
    let mut ids = Vec::new();
    for title in ["one", "two", "three", "FAIL"] {
        let v = create_markdown_doc(world, ws, title).await;
        sqlx::query("UPDATE penfii.doc_pages SET content_md=NULL, content=$2, content_schema_version=1 WHERE id=$1")
            .bind(Uuid::parse_str(v["id"].as_str().unwrap()).unwrap())
            .bind(page_content(title)).execute(&pool).await.unwrap();
        ids.push(v["id"].as_str().unwrap().to_owned());
    }
    let conversation = channel(world, ws, "general", "PUBLIC").await;
    let (status, sent) = send(
        world,
        &world.owner_cookie,
        conversation,
        "hello",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    sqlx::query("UPDATE penfii.messages SET body_md=NULL, body_schema_version=1, body=$2 WHERE id=$1")
        .bind(Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap())
        .bind(json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hello"}]}]}))
        .execute(&pool).await.unwrap();
    let before: (i64, String, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT revision_no::bigint, content_hash, updated_at FROM penfii.doc_pages WHERE id = $1::uuid",
    )
    .bind(&ids[0])
    .fetch_one(&pool)
    .await
    .unwrap();
    let events_before = count(&pool, "SELECT count(*) FROM penfii.domain_events").await;

    assert!(
        mm::unconverted(&pool)
            .await
            .unwrap()
            .iter()
            .any(|(t, _)| *t == "doc_pages")
    );
    // A batch of 1 forces several rounds per table.
    let report = mm::run(&pool, &Fake, 1).await.unwrap();
    assert_eq!(report.converted["doc_pages"], 3);
    assert_eq!(report.failures.len(), 1, "{:?}", report.failures);
    assert_eq!(report.failures[0].table, "doc_pages");
    assert_eq!(report.failures[0].key, ids[3]);
    assert!(report.losses["underline"] >= 6);
    assert!(!report.is_clean());

    // The converted page keeps its revision, its update time and its source; the hash is that of the text.
    let after: (i64, String, Option<String>, serde_json::Value, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT revision_no::bigint, content_hash, content_md, content, updated_at FROM penfii.doc_pages WHERE id = $1::uuid",
    )
    .bind(&ids[0])
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(after.0, before.0);
    assert_eq!(after.4, before.2);
    let text = after.2.unwrap();
    assert!(text.starts_with("doc/Document/"));
    assert_eq!(after.1, mm::sha256_hex(&text));
    assert_ne!(after.1, before.1);
    assert_eq!(after.3["schema"], "penfii.doc");
    // The failed row is untouched and still reported by the startup check.
    let failed: Option<String> =
        sqlx::query_scalar("SELECT content_md FROM penfii.doc_pages WHERE id = $1::uuid")
            .bind(&ids[3])
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(failed.is_none());
    assert_eq!(
        mm::unconverted(&pool).await.unwrap(),
        vec![("doc_pages", 1)]
    );
    // Versions came along, with their numbers; the message uses the conversation context.
    assert_eq!(
        count(&pool, "SELECT count(*) FROM penfii.doc_versions WHERE content_md IS NULL AND content::text NOT LIKE '%FAIL%'").await,
        0
    );
    let message: String = sqlx::query_scalar(
        "SELECT body_md FROM penfii.messages WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(message.starts_with("rt/Conversation/"));
    // No event, no notification, nothing else changed.
    assert_eq!(
        count(&pool, "SELECT count(*) FROM penfii.domain_events").await,
        events_before
    );

    // A second run has nothing left but the failed row, and changes nothing else.
    let again = mm::run(&pool, &Fake, 500).await.unwrap();
    assert!(again.converted.is_empty());
    assert_eq!(again.failures.len(), 1);
    // Repair the source: the same step converts it.
    sqlx::query("UPDATE penfii.doc_pages SET content = jsonb_set(content, '{blocks,0,content,0,text}', '\"fixed\"') WHERE id = $1::uuid")
        .bind(&ids[3])
        .execute(&pool)
        .await
        .unwrap();
    let fixed = mm::run(&pool, &Fake, 500).await.unwrap();
    assert!(fixed.is_clean(), "{:?}", fixed.failures);
    assert!(mm::unconverted(&pool).await.unwrap().is_empty());
}

/// The schema of v0.5.4 with one Doc page, a person and a Workspace, made with plain SQL.
async fn v0_5_4_page(pool: &PgPool) -> Uuid {
    penfii_core::apply_migrations_through(pool, 7)
        .await
        .unwrap();
    let (user, workspace, page) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::query("INSERT INTO penfii.users(id,email,email_key,display_name) VALUES($1,'a@x.test','a@x.test','A')")
        .bind(user).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.workspaces(id,name,time_zone) VALUES($1,'w','UTC')")
        .bind(workspace)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO penfii.doc_pages(id,workspace_id,title,visibility,content,content_schema_version,content_hash,created_by) VALUES($1,$2,'t','WORKSPACE','{}'::jsonb,1,'h',$3)")
        .bind(page).bind(workspace).bind(user).execute(pool).await.unwrap();
    page
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn unsaved_co_editing_changes_stop_the_step_and_nothing_is_dropped(pool: PgPool) {
    let page = v0_5_4_page(&pool).await;
    sqlx::query(
        "INSERT INTO penfii.doc_collab_state (page_id, epoch, snapshot, last_seq, materialized_seq) VALUES ($1, $2, '\\x00', 5, 3)",
    )
    .bind(page)
    .bind(Uuid::new_v4())
    .execute(&pool)
    .await
    .unwrap();
    penfii_core::apply_migrations(&pool).await.unwrap();
    let report = mm::run(&pool, &Fake, 100).await.unwrap();
    assert_eq!(report.unmaterialised_pages, vec![page.to_string()]);
    assert!(report.converted.is_empty() && !report.is_clean());
    // Even a complete conversion would not drop anything while the edits are unsaved.
    sqlx::query("UPDATE penfii.doc_pages SET content_md = 'x'")
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        mm::drop_legacy_columns(&pool).await.unwrap(),
        mm::Dropped::Refused(_)
    ));
    assert!(mm::legacy_columns_present(&pool).await.unwrap());
    // Once the page has saved what it held, the step goes through and the Yjs tables go with the old columns.
    sqlx::query("UPDATE penfii.doc_collab_state SET materialized_seq = last_seq")
        .execute(&pool)
        .await
        .unwrap();
    assert!(mm::run(&pool, &Fake, 100).await.unwrap().is_clean());
    assert_eq!(
        mm::drop_legacy_columns(&pool).await.unwrap(),
        mm::Dropped::Done
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM pg_tables WHERE schemaname='penfii' AND tablename LIKE 'doc_collab%'").await,
        0
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_old_columns_are_dropped_only_after_a_complete_conversion(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("md-{}", Uuid::new_v4())).await;
    let ok = create_markdown_doc(world, ws, "kept").await;
    let old = create_markdown_doc(world, ws, "old").await;
    let old_id = Uuid::parse_str(old["id"].as_str().unwrap()).unwrap();
    sqlx::query("UPDATE penfii.doc_pages SET content_md=NULL, content=$2, content_schema_version=1 WHERE id=$1")
        .bind(old_id)
        .bind(page_content("old"))
        .execute(&pool)
        .await
        .unwrap();

    // A row without its Markdown refuses the drop and changes nothing.
    let refused = mm::drop_legacy_columns(&pool).await.unwrap();
    assert_eq!(refused, mm::Dropped::Refused(vec![("doc_pages", 1)]));
    assert!(mm::legacy_columns_present(&pool).await.unwrap());
    assert_eq!(
        count(&pool, "SELECT count(*) FROM information_schema.columns WHERE table_schema='penfii' AND table_name='doc_pages' AND column_name='content'").await,
        1
    );
    let (status, still) = api(
        world,
        "GET",
        &world.owner_cookie,
        &format!("/v1/docs/{}", ok["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{still}");

    // Converted, the drop goes through: no old column is left, the Markdown columns cannot be empty any more.
    let report = mm::run(&pool, &Fake, 100).await.unwrap();
    assert!(report.is_clean(), "{:?}", report.failures);
    assert!(
        penfii_core::docs::backrefs::rebuild_all(&pool)
            .await
            .unwrap()
            >= 2
    );
    assert_eq!(
        mm::drop_legacy_columns(&pool).await.unwrap(),
        mm::Dropped::Done
    );
    assert!(!mm::legacy_columns_present(&pool).await.unwrap());
    assert_eq!(
        count(&pool, "SELECT count(*) FROM information_schema.columns WHERE table_schema='penfii' AND ((table_name='doc_pages' AND column_name IN ('content','content_schema_version')) OR (table_name='messages' AND column_name IN ('body','body_schema_version')) OR (table_name='tickets' AND column_name IN ('description','description_schema_version')) OR (table_name IN ('doc_comments','ticket_comments','message_versions') AND column_name IN ('body','body_schema_version')) OR (table_name IN ('doc_versions','doc_templates') AND column_name IN ('content','content_schema_version')))").await,
        0
    );
    // Of a deleted automatic record only the row is left (a CHECK holds that), so its text may be empty.
    let may_be_empty: Vec<String> = sqlx::query_scalar(
        "SELECT table_name || '.' || column_name FROM information_schema.columns JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE table_schema='penfii' AND t.table_type='BASE TABLE' AND column_name IN ('content_md','body_md','description_md') AND is_nullable='YES'
          ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(may_be_empty, ["doc_records.content_md"]);
    // A second run has nothing to do, and the service goes on reading and writing.
    assert_eq!(
        mm::drop_legacy_columns(&pool).await.unwrap(),
        mm::Dropped::AlreadyDone
    );
    assert!(
        mm::run(&pool, &Fake, 100)
            .await
            .unwrap()
            .converted
            .is_empty()
    );
    assert!(mm::unconverted(&pool).await.unwrap().is_empty());
    let created = create_markdown_doc(world, ws, "after the drop").await;
    let (status, read) = api(
        world,
        "GET",
        &world.owner_cookie,
        &format!("/v1/docs/{}", created["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert_eq!(read["contentMd"], "after the drop");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_convert_is_authenticated_bounded_and_storage_free(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let payload = json!({
        "from":"richtext_v1",
        "value":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"literal *name*"}]}]}
    });
    let path = "/v1/markdown/convert";
    let (status, _, _) =
        super::call(&world.app, "POST", path, None, None, Some(payload.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, result) = api(
        world,
        "POST",
        &world.owner_cookie,
        path,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(
        result,
        json!({"markdown":"literal \\*name\\*", "losses":[]})
    );
    let mut large = payload;
    large["value"]["content"][0]["content"][0]["text"] = json!("a".repeat(1024 * 1024));
    let (status, _) = api(world, "POST", &world.owner_cookie, path, Some(large)).await;
    assert!(status.is_client_error(), "{status}");
    assert_eq!(
        count(&pool, "SELECT count(*) FROM penfii.doc_pages").await,
        0
    );
    assert_eq!(count(&pool, "SELECT count(*) FROM penfii.drafts").await, 0);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn markdown_migration_rewrites_drafts_conflicts_and_revision_snapshots(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = world.workspace_id;
    let (project, _) = super::new_project(world, ws, "Draft and history migration").await;
    let (status, ticket) = super::make_ticket(
        world,
        &project,
        "migration-snapshot",
        json!({
            "title":"Test ticket", "descriptionMd":"New text"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket_id = Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
    let revision_before: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
        "UPDATE penfii.ticket_revisions SET snapshot_schema_version=1,
         snapshot=jsonb_set(snapshot,'{description}',$2) WHERE ticket_id=$1 RETURNING recorded_at",
    )
    .bind(ticket_id)
    .bind(page_content("Prior *literal*"))
    .fetch_one(&pool)
    .await
    .unwrap();

    let channel_id = channel(world, ws, "qa-migration-draft", "PUBLIC").await;
    let draft = Uuid::new_v4();
    let conflict = Uuid::new_v4();
    let generation = Uuid::new_v4();
    let body = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a *draft*"}]}]});
    sqlx::query("INSERT INTO penfii.drafts(id,user_id,workspace_id,context_kind,context_id,generation,version,payload_schema_version,payload)
                 VALUES($1,$2,$3,'CHANNEL_COMPOSE',$4,$5,7,1,$6)")
        .bind(draft).bind(world.owner_id).bind(ws).bind(channel_id).bind(generation).bind(&body)
        .execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.draft_conflicts(id,draft_id,generation,base_version,payload_schema_version,payload)
                 VALUES($1,$2,$3,6,1,$4)")
        .bind(conflict).bind(draft).bind(generation).bind(json!({"body":body,"fileIds":["file-metadata"]}))
        .execute(&pool).await.unwrap();

    let report = mm::run(&pool, &mm::Legacy, 1).await.unwrap();
    assert!(report.is_clean(), "{:?}", report.failures);
    for table in ["drafts", "draft_conflicts", "ticket_revisions"] {
        assert_eq!(report.converted[table], 1);
    }
    assert!(mm::unconverted(&pool).await.unwrap().is_empty());
    assert!(
        mm::run(&pool, &mm::Legacy, 1)
            .await
            .unwrap()
            .converted
            .is_empty()
    );

    let (status, stored) = api(
        world,
        "GET",
        &world.owner_cookie,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{stored}");
    assert_eq!(stored["generation"], generation.to_string());
    assert_eq!(stored["version"], 7);
    assert_eq!(
        stored["payload"],
        json!({"schemaVersion":2, "body":"a \\*draft\\*"})
    );
    let payload: Value = sqlx::query_scalar(
        "SELECT payload FROM penfii.draft_conflicts WHERE id=$1 AND payload_schema_version=2",
    )
    .bind(conflict)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        payload,
        json!({"body":"a \\*draft\\*","fileIds":["file-metadata"]})
    );
    let (snapshot, recorded_at): (Value, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        "SELECT snapshot,recorded_at FROM penfii.ticket_revisions WHERE ticket_id=$1 AND snapshot_schema_version=2",
    ).bind(ticket_id).fetch_one(&pool).await.unwrap();
    assert_eq!(recorded_at, revision_before);
    assert_eq!(snapshot["description"], "Prior \\*literal\\*");
    assert_eq!(snapshot["title"], "Test ticket");
    let (status, history) = api(
        world,
        "GET",
        &world.owner_cookie,
        &format!("/v1/tickets/{ticket_id}/revisions/1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert!(
        history["changesToCurrent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|change| {
                change["field"] == "description"
                    && change["from"] == "Prior *literal*"
                    && change["to"] == "New text"
            }),
        "{history}"
    );
}
