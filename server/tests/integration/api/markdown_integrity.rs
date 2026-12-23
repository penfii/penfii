//! The Markdown write contract where it meets notifications, history, drafts and retries (PFI-097):
//! which surfaces notify a person mentioned in them (`CONTRACT.md` 5.4, M12), the stored shape of Ticket revision
//! snapshots and drafts (M13, 7.1), and what a retried request answers after the caller lost access (security
//! review F7).

use super::docs::{api, make_doc};
use super::inbox::{attention_now, inbox, kinds, member};
use super::{
    World, call, channel, get_as, grant, invite_member, make_ticket, new_project, workspace,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn mention(user: Uuid) -> String {
    format!("[@](penfii:user/{user})")
}

async fn mentions_of(world: &World, cookie: &str, ws: Uuid) -> Vec<String> {
    attention_now(ws, world).await;
    kinds(&inbox(world, cookie, ws, "?filter=mentions").await)
}

/// CONTRACT 5.4 (M12): a person newly mentioned in a Ticket description, a Ticket comment, a Doc body, a draft or a
/// restored Ticket revision is not notified, although they can read each of them; a Doc comment and a message do
/// notify, on create and when an edit adds them, once. The surfaces that do notify run last, so their notice also
/// shows that the Inbox consumer ran for the ones before.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn only_messages_and_comments_notify_a_newly_mentioned_person(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("qa-mention-surfaces-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (reader_id, reader) = member(world, ws, "qa-mentioned").await;
    let (other_id, other) = member(world, ws, "qa-mentioned-later").await;
    let (project, _) = new_project(world, ws, "Mention surfaces").await;
    grant(world, &project, reader_id, "VIEWER").await;
    grant(world, &project, other_id, "VIEWER").await;

    // Ticket description: on create and when an edit adds the person.
    let (status, ticket) = make_ticket(
        world,
        &project,
        "qa-mention-ticket",
        json!({"title": "Mentions", "hierarchyKind": "TASK",
               "descriptionMd": format!("{} first", mention(reader_id))}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket_id = ticket["id"].as_str().unwrap().to_owned();
    let (status, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{ticket_id}"),
        Some(&owner),
        Some("qa-mention-ticket-edit"),
        Some(json!({"expectedRevision": 1,
                    "descriptionMd": format!("{} {} second", mention(reader_id), mention(other_id))})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    // Ticket comments: create and an edit that adds a person.
    let (status, comment, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{ticket_id}/comments"),
        Some(&owner),
        Some("qa-mention-ticket-comment"),
        Some(json!({"bodyMd": format!("{} look", mention(reader_id))})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{comment}");
    let (status, comment_edit, _) = call(
        &world.app,
        "PATCH",
        &format!(
            "/v1/tickets/{ticket_id}/comments/{}",
            comment["id"].as_str().unwrap()
        ),
        Some(&owner),
        Some("qa-mention-ticket-comment-edit"),
        Some(json!({"expectedVersion": comment["version"],
                    "bodyMd": format!("{} {} look", mention(reader_id), mention(other_id))})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{comment_edit}");
    // A restored revision brings the first description back: it names nobody new to anyone.
    let (status, restored, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{ticket_id}/commands/restore"),
        Some(&owner),
        Some("qa-mention-ticket-restore"),
        Some(json!({"expectedRevision": 2, "sourceRevision": 1, "fields": ["description"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    // A Doc body, created and saved with the people in it.
    let page = make_doc(
        world,
        &owner,
        ws,
        "Mentions page",
        json!({"contentMd": format!("{} page", mention(reader_id))}),
    )
    .await;
    let page_id = page["id"].as_str().unwrap().to_owned();
    let (status, saved) = api(
        world,
        "PUT",
        &owner,
        &format!("/v1/docs/{page_id}/content"),
        Some(
            json!({"expectedRevisionNo": page["revisionNo"], "title": "Mentions page",
                    "contentMd": format!("{} {} page", mention(reader_id), mention(other_id))}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    // A draft of a message.
    let room = channel(world, ws, "qa-mention-room", "PUBLIC").await;
    let (status, draft, _) = call(
        &world.app,
        "PUT",
        "/v1/drafts",
        Some(&owner),
        None,
        Some(json!({"contextKind": "CHANNEL_COMPOSE", "contextId": room, "generation": Uuid::new_v4(),
                    "payload": {"schemaVersion": 2, "body": format!("{} draft", mention(reader_id))}})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{draft}");

    // A Doc comment notifies the person it names; an edit notifies only the one it adds, once.
    let comments = format!("/v1/docs/{page_id}/comments");
    let (status, doc_comment) = api(
        world,
        "POST",
        &owner,
        &comments,
        Some(json!({"bodyMd": format!("{} comment", mention(reader_id))})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{doc_comment}");
    // The Ticket comment and the Doc comment; no description, page body or draft.
    assert_eq!(
        mentions_of(world, &reader, ws).await,
        vec!["mention.user"; 2],
        "the two comments only"
    );
    // The person the Ticket comment's edit added.
    assert_eq!(mentions_of(world, &other, ws).await, vec!["mention.user"]);
    let edit = format!("{comments}/{}", doc_comment["id"].as_str().unwrap());
    for text in ["comment", "comment again"] {
        let (status, value) = api(
            world,
            "PATCH",
            &owner,
            &edit,
            Some(json!({"bodyMd": format!("{} {} {text}", mention(reader_id), mention(other_id))})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
    }
    assert_eq!(
        mentions_of(world, &other, ws).await,
        vec!["mention.user"; 2]
    );
    assert_eq!(
        mentions_of(world, &reader, ws).await,
        vec!["mention.user"; 2],
        "an edit does not notify again who was already named"
    );

    // A message notifies; the logical keys are the ones of 5.4.
    let (status, sent, _) = call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{room}/messages"),
        Some(&owner),
        Some("qa-mention-message"),
        Some(json!({"bodyMd": format!("{} message", mention(other_id))})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sent}");
    assert_eq!(
        mentions_of(world, &other, ws).await,
        vec!["mention.user"; 3]
    );
    let mut keys: Vec<String> = sqlx::query_scalar(
        "SELECT logical_key FROM penfii.inbox_items WHERE recipient_id = $1 ORDER BY logical_key",
    )
    .bind(other_id)
    .fetch_all(&pool)
    .await
    .unwrap();
    keys.retain(|key| key.contains("mention"));
    assert_eq!(
        keys,
        vec![
            format!(
                "comment-mention:{}:{other_id}",
                comment["id"].as_str().unwrap()
            ),
            format!(
                "doc-mention:{}:{other_id}",
                doc_comment["id"].as_str().unwrap()
            ),
            format!("mention:{}:{other_id}", sent["id"].as_str().unwrap()),
        ]
    );
}

/// M13 / CONTRACT 7.1: every new Ticket revision keeps the description as the exact stored Markdown (schema 2), and a
/// restore puts those bytes back.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_revisions_keep_the_exact_markdown_and_a_restore_puts_it_back(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let (project, _) = new_project(world, world.workspace_id, "Revision snapshots").await;
    let upper = world.owner_id.to_string().to_uppercase();
    let sent = format!("line one\r\nline two  \n\n[Somebody](penfii:user/{upper}) *x*\n");
    let stored = format!(
        "line one\r\nline two  \n\n[@](penfii:user/{}) *x*\n",
        world.owner_id
    );
    let (status, ticket) = make_ticket(
        world,
        &project,
        "qa-snapshot-create",
        json!({"title": "Snapshots", "hierarchyKind": "TASK", "descriptionMd": sent}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    assert_eq!(ticket["descriptionMd"], stored);
    let id = Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap();
    let (status, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{id}"),
        Some(&world.owner_cookie),
        Some("qa-snapshot-edit"),
        Some(json!({"expectedRevision": 1, "descriptionMd": "changed"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    let (status, restored, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{id}/commands/restore"),
        Some(&world.owner_cookie),
        Some("qa-snapshot-restore"),
        Some(json!({"expectedRevision": 2, "sourceRevision": 1, "fields": ["description"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(restored["revisionNo"], 3);
    assert_eq!(restored["descriptionMd"], stored);

    let rows: Vec<(i64, i16, Value)> = sqlx::query_as(
        "SELECT revision_no::bigint, snapshot_schema_version, snapshot FROM penfii.ticket_revisions
         WHERE ticket_id = $1 ORDER BY revision_no",
    )
    .bind(id)
    .fetch_all(&pool)
    .await
    .unwrap();
    let described: Vec<(i64, i16, &str)> = rows
        .iter()
        .map(|(no, schema, snapshot)| (*no, *schema, snapshot["description"].as_str().unwrap()))
        .collect();
    assert_eq!(
        described,
        vec![
            (1, 2, stored.as_str()),
            (2, 2, "changed"),
            (3, 2, stored.as_str())
        ]
    );
    let current: String =
        sqlx::query_scalar("SELECT description_md FROM penfii.tickets WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(current.as_bytes(), stored.as_bytes());
}

/// CONTRACT 7.1 / 10.2: a server draft is stored as payload schema 2 holding the exact Markdown text (only references
/// normalised), read back the same, and no other shape is accepted.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn drafts_store_and_return_payload_v2_markdown_exactly(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let room = channel(world, world.workspace_id, "qa-draft-v2", "PUBLIC").await;
    let generation = Uuid::new_v4();
    let upper = world.owner_id.to_string().to_uppercase();
    let sent = format!("  half\r\nwritten  \n[Me](penfii:user/{upper}) `[x](penfii:user/{upper})`");
    let stored = format!(
        "  half\r\nwritten  \n[@](penfii:user/{}) `[x](penfii:user/{upper})`",
        world.owner_id
    );
    let put = |body: Value| {
        let app = world.app.clone();
        let cookie = world.owner_cookie.clone();
        async move { call(&app, "PUT", "/v1/drafts", Some(&cookie), None, Some(body)).await }
    };
    let (status, saved, _) = put(json!({"contextKind": "CHANNEL_COMPOSE", "contextId": room,
        "generation": generation, "payload": {"schemaVersion": 2, "body": sent}}))
    .await;
    assert_eq!(status, StatusCode::CREATED, "{saved}");
    assert_eq!(
        saved["payload"],
        json!({"schemaVersion": 2, "body": stored})
    );
    let (schema, text): (i16, Option<String>) = sqlx::query_as(
        "SELECT payload_schema_version, COALESCE(payload #>> '{}', payload ->> 'body') FROM penfii.drafts WHERE id = $1::uuid",
    )
    .bind(saved["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(schema, 2);
    assert_eq!(text.as_deref(), Some(stored.as_str()));

    // The old shapes are refused and change nothing.
    let legacy = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "old"}]}]});
    for payload in [
        json!({"schemaVersion": 1, "body": "old"}),
        json!({"schemaVersion": 2, "body": legacy}),
        json!({"schemaVersion": 2, "bodyMd": "old"}),
    ] {
        let (status, refused, _) = put(json!({"contextKind": "CHANNEL_COMPOSE", "contextId": room,
            "generation": generation, "expectedVersion": 1, "payload": payload}))
        .await;
        assert!(status.is_client_error(), "{payload}: {status} {refused}");
    }
    let (status, loaded, _) = call(
        &world.app,
        "GET",
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={room}"),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{loaded}");
    assert_eq!(loaded["version"], 1);
    assert_eq!(
        loaded["payload"],
        json!({"schemaVersion": 2, "body": stored})
    );
}

/// Security review F7: a request retried with its idempotency key after the caller lost access is checked again. It
/// is refused when the caller can no longer reach the place, and its answer never carries the id of something the
/// caller can no longer read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_retried_write_after_access_was_revoked_shows_nothing_it_may_no_longer_see(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("qa-replay-revoke-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (member_id, member_cookie) = member(world, ws, "qa-replay").await;
    let secret = make_doc(world, &owner, ws, "Soon secret", json!({})).await;
    let secret_id = secret["id"].as_str().unwrap().to_owned();
    let reference = format!("see [doc](penfii:doc/{secret_id})");

    // Writes the member makes while they can read the page and reach each place.
    let room = channel(world, ws, "qa-replay-room", "PRIVATE").await;
    let (status, added, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/channels/{room}/members/{member_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert!(status.is_success(), "{status} {added}");
    let (project, _) = new_project(world, ws, "Replay after revoke").await;
    grant(world, &project, member_id, "EDITOR").await;
    let page = make_doc(world, &owner, ws, "Commented", json!({})).await;
    let page_id = page["id"].as_str().unwrap().to_owned();

    let message = (
        format!("/v1/conversations/{room}/messages"),
        "qa-replay-message",
        json!({"bodyMd": reference}),
    );
    let ticket = (
        format!("/v1/projects/{project}/tickets"),
        "qa-replay-ticket",
        json!({"title": "Replayed", "hierarchyKind": "TASK", "descriptionMd": reference}),
    );
    let doc_comment = (
        format!("/v1/docs/{page_id}/comments"),
        "qa-replay-doc-comment",
        json!({"bodyMd": reference}),
    );
    let mut made = Vec::new();
    for (path, key, body) in [&message, &ticket, &doc_comment] {
        let (status, value, _) = call(
            &world.app,
            "POST",
            path,
            Some(&member_cookie),
            Some(key),
            Some(body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{path}: {value}");
        assert!(value.to_string().contains(&secret_id), "{value}");
        made.push(value);
    }
    let ticket_id = made[1]["id"].as_str().unwrap().to_owned();
    let ticket_comment = (
        format!("/v1/tickets/{ticket_id}/comments"),
        "qa-replay-ticket-comment",
        json!({"bodyMd": reference}),
    );
    let (status, value, _) = call(
        &world.app,
        "POST",
        &ticket_comment.0,
        Some(&member_cookie),
        Some(ticket_comment.1),
        Some(ticket_comment.2.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{value}");

    // The referenced page closes to its owner: every retry answers with a placeholder, the same object, no new one.
    let (status, closed) = api(
        world,
        "PUT",
        &owner,
        &format!("/v1/docs/{secret_id}/visibility"),
        Some(json!({"visibility": "RESTRICTED"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    for (index, (path, key, body)) in [&message, &ticket, &doc_comment, &ticket_comment]
        .into_iter()
        .enumerate()
    {
        let (status, value, _) = call(
            &world.app,
            "POST",
            path,
            Some(&member_cookie),
            Some(key),
            Some(body.clone()),
        )
        .await;
        assert!(status.is_success(), "{path}: {status} {value}");
        let text = value.to_string();
        assert!(
            !text.contains(&secret_id),
            "{path} replays a hidden id: {text}"
        );
        assert!(!text.contains("Soon secret"), "{path}: {text}");
        assert!(text.contains("penfii:restricted/"), "{path}: {text}");
        if index < 3 {
            assert_eq!(value["id"], made[index]["id"], "{path}: the same object");
        }
    }
    let tickets: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.tickets WHERE project_id = $1::uuid")
            .bind(&project)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(tickets, 1, "a retry makes nothing new");

    // Access to each place goes: the retry is refused like any other request, and says nothing of the text.
    let (status, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/channels/{room}/members/{member_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert!(status.is_success(), "{status}");
    sqlx::query(
        "DELETE FROM penfii.project_user_grants WHERE project_id = $1::uuid AND user_id = $2",
    )
    .bind(&project)
    .bind(member_id)
    .execute(&pool)
    .await
    .unwrap();
    let (status, restricted) = api(
        world,
        "PUT",
        &owner,
        &format!("/v1/docs/{page_id}/visibility"),
        Some(json!({"visibility": "RESTRICTED"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{restricted}");
    for (path, key, body) in [&message, &ticket, &doc_comment, &ticket_comment] {
        let (status, value, _) = call(
            &world.app,
            "POST",
            path,
            Some(&member_cookie),
            Some(key),
            Some(body.clone()),
        )
        .await;
        assert!(
            status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN,
            "{path}: {status} {value}"
        );
        let text = value.to_string();
        assert!(!text.contains("see"), "{path}: {text}");
        assert!(!text.contains(&secret_id), "{path}: {text}");
        for earlier in &made {
            assert!(
                !text.contains(earlier["id"].as_str().unwrap()),
                "{path}: {text}"
            );
        }
    }
}

/// CONTRACT section 1 row 17 (PFI-103, consumers.md "Webhooks"): what leaves a write as an event (`domain_events.facts`,
/// read by realtime, the Inbox and Push) or as an activity entry carries ids and short facts, never a body. Every kind
/// of body write runs here with its own marker, then neither table holds any of them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn events_and_activity_carry_no_body_of_any_write(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("qa-event-bodies-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (project, _) = new_project(world, ws, "Event bodies").await;
    let send = |method: &'static str, path: String, key: &'static str, body: Value| {
        let owner = owner.clone();
        async move {
            let (status, value, _) = call(
                &world.app,
                method,
                &path,
                Some(&owner),
                Some(key),
                Some(body),
            )
            .await;
            assert!(status.is_success(), "{method} {path}: {status} {value}");
            value
        }
    };

    let (status, ticket) = make_ticket(
        world,
        &project,
        "qa-ev-ticket",
        json!({"title": "Event ticket", "hierarchyKind": "TASK", "descriptionMd": "quartz-desc-create"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    let ticket_id = ticket["id"].as_str().unwrap().to_owned();
    send(
        "PATCH",
        format!("/v1/tickets/{ticket_id}"),
        "qa-ev-ticket-edit",
        json!({"expectedRevision": 1, "descriptionMd": "quartz-desc-edit"}),
    )
    .await;
    send(
        "POST",
        format!("/v1/tickets/{ticket_id}/commands/restore"),
        "qa-ev-restore",
        json!({"expectedRevision": 2, "sourceRevision": 1, "fields": ["description"]}),
    )
    .await;
    let comment = send(
        "POST",
        format!("/v1/tickets/{ticket_id}/comments"),
        "qa-ev-comment",
        json!({"bodyMd": "quartz-ticket-comment"}),
    )
    .await;
    send(
        "PATCH",
        format!(
            "/v1/tickets/{ticket_id}/comments/{}",
            comment["id"].as_str().unwrap()
        ),
        "qa-ev-comment-edit",
        json!({"expectedVersion": comment["version"], "bodyMd": "quartz-ticket-comment-edit"}),
    )
    .await;

    let page = make_doc(
        world,
        &owner,
        ws,
        "Event page",
        json!({"contentMd": "quartz-doc-create"}),
    )
    .await;
    let page_id = page["id"].as_str().unwrap().to_owned();
    let (status, saved) = api(world, "PUT", &owner, &format!("/v1/docs/{page_id}/content"),
        Some(json!({"expectedRevisionNo": page["revisionNo"], "title": "Event page", "contentMd": "quartz-doc-save"}))).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let (status, doc_comment) = api(
        world,
        "POST",
        &owner,
        &format!("/v1/docs/{page_id}/comments"),
        Some(json!({"bodyMd": "quartz-doc-comment"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{doc_comment}");
    let (status, edited) = api(
        world,
        "PATCH",
        &owner,
        &format!(
            "/v1/docs/{page_id}/comments/{}",
            doc_comment["id"].as_str().unwrap()
        ),
        Some(json!({"bodyMd": "quartz-doc-comment-edit"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");

    let room = channel(world, ws, "qa-event-room", "PUBLIC").await;
    let sent = send(
        "POST",
        format!("/v1/conversations/{room}/messages"),
        "qa-ev-message",
        json!({"bodyMd": "quartz-message"}),
    )
    .await;
    send(
        "PATCH",
        format!("/v1/messages/{}", sent["id"].as_str().unwrap()),
        "qa-ev-message-edit",
        json!({"expectedVersion": 1, "bodyMd": "quartz-message-edit"}),
    )
    .await;

    let facts: Vec<String> =
        sqlx::query_scalar("SELECT facts::text FROM penfii.domain_events WHERE workspace_id = $1")
            .bind(ws)
            .fetch_all(&pool)
            .await
            .unwrap();
    let activity: Vec<String> =
        sqlx::query_scalar("SELECT data::text FROM penfii.activity_entries")
            .fetch_all(&pool)
            .await
            .unwrap();
    // The writes did leave events and activity, so an empty result is not a pass by accident.
    assert!(facts.len() >= 10, "{} events", facts.len());
    assert!(!activity.is_empty());
    for (table, rows) in [
        ("domain_events.facts", &facts),
        ("activity_entries.data", &activity),
    ] {
        let leaked: Vec<&String> = rows.iter().filter(|row| row.contains("quartz")).collect();
        assert!(leaked.is_empty(), "{table} holds a body: {leaked:?}");
    }
}

/// PFI-103 (consumers.md, Notifications): the Inbox shows a message by an excerpt read for each recipient, so a reference
/// to a Doc one recipient may not open is masked for that recipient only. The excerpt names a Doc the reader may
/// open by its title (L23) and shows nothing of a masked one.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_inbox_excerpt_of_a_message_masks_a_reference_for_who_may_not_open_it(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = workspace(world, &format!("qa-inbox-excerpt-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    let (insider_id, insider) = member(world, ws, "qa-excerpt-insider").await;
    let (outsider_id, outsider) = member(world, ws, "qa-excerpt-outsider").await;
    let page = make_doc(
        world,
        &owner,
        ws,
        "Hidden plan",
        json!({"visibility": "RESTRICTED", "participants": [{"userId": insider_id, "role": "VIEWER"}]}),
    )
    .await;
    let page_id = page["id"].as_str().unwrap().to_owned();
    let room = channel(world, ws, "qa-excerpt-room", "PUBLIC").await;
    let (status, sent, _) = call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{room}/messages"),
        Some(&owner),
        Some("qa-excerpt-message"),
        Some(
            json!({"bodyMd": format!("{} {} quartz-before [doc](penfii:doc/{page_id}) quartz-after",
                                       mention(insider_id), mention(outsider_id))}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sent}");
    let excerpt = |cookie: String| async move {
        let page = inbox(world, &cookie, ws, "").await;
        let item = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["subject"]["kind"] == "MESSAGE")
            .unwrap_or_else(|| panic!("a message item: {page}"))
            .clone();
        item["subject"]["title"].as_str().unwrap().to_owned()
    };
    attention_now(ws, world).await;
    let seen_by_insider = excerpt(insider).await;
    let seen_by_outsider = excerpt(outsider).await;
    assert!(
        seen_by_insider.contains("quartz-before Hidden plan quartz-after"),
        "{seen_by_insider}"
    );
    assert!(
        seen_by_outsider.contains("quartz-before"),
        "{seen_by_outsider}"
    );
    assert!(
        seen_by_outsider.contains("quartz-after"),
        "{seen_by_outsider}"
    );
    assert!(
        !seen_by_outsider.contains('#'),
        "the outsider's excerpt shows nothing of the page: {seen_by_outsider}"
    );
    assert!(
        !seen_by_outsider.contains(&page_id) && !seen_by_outsider.contains("Hidden"),
        "{seen_by_outsider}"
    );
}

/// Found while closing the Mirror gap of consumers.md (PFI-103): the Project's Ticket list reads whole Tickets, so each
/// description must be masked for its reader like a single Ticket read is. A reference to a Ticket the reader may not
/// open is a restricted placeholder, never its id.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_project_ticket_list_masks_references_the_reader_may_not_open(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let ws = world.workspace_id;
    let (open, _) = new_project(world, ws, "Readable").await;
    let (closed, _) = new_project(world, ws, "Closed").await;
    let (status, hidden) = make_ticket(
        world,
        &closed,
        "qa-list-hidden",
        json!({"title": "Not yours", "hierarchyKind": "TASK"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{hidden}");
    let hidden_id = hidden["id"].as_str().unwrap().to_owned();
    let body = format!("quartz-list-body [#](penfii:ticket/{hidden_id})");
    let (status, made) = make_ticket(
        world,
        &open,
        "qa-list-ticket",
        json!({"title": "Listed", "hierarchyKind": "TASK", "descriptionMd": body}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let (reader, reader_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &open, reader, "VIEWER").await;

    let (status, single) = get_as(
        world,
        &reader_cookie,
        &format!("/v1/tickets/{}", made["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{single}");
    let (status, list) = get_as(
        world,
        &reader_cookie,
        &format!("/v1/projects/{open}/tickets"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let listed = list
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == made["id"])
        .unwrap();
    assert!(
        !list.to_string().contains(&hidden_id),
        "the list names a Ticket the reader may not open: {listed}"
    );
    let text = listed["descriptionMd"].as_str().unwrap();
    assert!(
        text.starts_with("quartz-list-body [restricted](penfii:restricted/"),
        "{text}"
    );
    assert_eq!(
        listed["descriptionMd"], single["descriptionMd"],
        "the list reads as the single Ticket does"
    );
    // The owner may open both and reads the stored text.
    let (_, full) = get_as(
        world,
        &world.owner_cookie,
        &format!("/v1/projects/{open}/tickets"),
    )
    .await;
    let owned = full
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == made["id"])
        .unwrap();
    assert_eq!(owned["descriptionMd"], json!(body));
}
