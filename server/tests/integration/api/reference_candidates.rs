//! What `@` offers besides people: readable live Tickets and Docs, bounded, with no count and nothing about
//! what the writer cannot read.

use super::docs::make_doc;
use super::{World, channel, get_as, grant, invite_member, make_ticket, new_project, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

fn titles(list: &Value) -> Vec<String> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn candidates_are_the_readable_live_tickets_and_docs_only(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (mine, _) = new_project(world, ws, "Mine").await;
    let (theirs, _) = new_project(world, ws, "Theirs").await;
    let (member_id, member) = invite_member(world, ws, "MEMBER").await;
    grant(world, &mine, member_id, "VIEWER").await;

    let mut keys = Vec::new();
    for title in [
        "Deploy plan",
        "Deploy checklist",
        "Deploy rollback",
        "Deploy 50%_off",
    ] {
        let (status, ticket) = make_ticket(
            world,
            &mine,
            &Uuid::new_v4().to_string(),
            json!({"title": title}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{ticket}");
        keys.push(ticket["key"].as_str().unwrap().to_owned());
    }
    let (_, hidden) = make_ticket(
        world,
        &theirs,
        &Uuid::new_v4().to_string(),
        json!({"title": "Deploy secret"}),
    )
    .await;
    let (_, archived) = make_ticket(
        world,
        &mine,
        &Uuid::new_v4().to_string(),
        json!({"title": "Deploy archived"}),
    )
    .await;
    sqlx::query("UPDATE penfii.tickets SET archived_at = now() WHERE id = $1")
        .bind(Uuid::parse_str(archived["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    make_doc(world, &world.owner_cookie, ws, "Deploy guide", json!({})).await;
    let secret_doc = make_doc(
        world,
        &world.owner_cookie,
        ws,
        "Deploy private notes",
        json!({"visibility": "RESTRICTED", "participants": []}),
    )
    .await;

    let base = format!("/v1/workspaces/{ws}/references/candidates");
    let (status, found) = get_as(world, &member, &format!("{base}?q=deploy&limit=8")).await;
    assert_eq!(status, StatusCode::OK, "{found}");
    let tickets = titles(&found["tickets"]);
    assert_eq!(tickets.len(), 4, "{found}");
    assert!(
        !tickets
            .iter()
            .any(|t| t == "Deploy secret" || t == "Deploy archived"),
        "{found}"
    );
    assert_eq!(found["moreTickets"], false);
    assert_eq!(titles(&found["docs"]), vec!["Deploy guide"]);
    assert_eq!(found["moreDocs"], false);
    let (status, references, _) = super::call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/references/resolve"),
        Some(&member),
        None,
        Some(json!({"items": [
            {"kind": "TICKET", "id": archived["id"]},
            {"kind": "TICKET", "id": hidden["id"]}
        ]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{references}");
    assert_eq!(references["items"][0]["archived"], true);
    assert_eq!(references["items"][0]["available"], true);
    assert_eq!(
        references["items"][1],
        json!({"kind": "TICKET", "id": hidden["id"], "available": false})
    );
    // Nothing about what the member cannot read: not its title, not its id, not a count.
    let text = found.to_string();
    assert!(!text.contains(hidden["id"].as_str().unwrap()), "{text}");
    assert!(!text.contains("private notes"), "{text}");
    assert!(!text.contains("count") && !text.contains("total"), "{text}");
    let first = &found["tickets"][0];
    assert_eq!(first["kind"], "TICKET");
    assert_eq!(first["context"], "Mine");
    assert!(first["status"].is_string());

    // Bounded: one more than asked for only says there are more.
    let (_, page) = get_as(
        world,
        &member,
        &format!("{base}?q=deploy&limit=2&kinds=ticket"),
    )
    .await;
    assert_eq!(titles(&page["tickets"]).len(), 2);
    assert_eq!(page["moreTickets"], true);
    assert_eq!(page["docs"], json!([]));

    // A key typed whole comes first; LIKE wildcards are matched literally.
    let (_, by_key) = get_as(
        world,
        &member,
        &format!("{base}?q={}&kinds=ticket", keys[2].to_lowercase()),
    )
    .await;
    assert_eq!(by_key["tickets"][0]["key"], json!(keys[2]));
    let (_, literal) = get_as(world, &member, &format!("{base}?q=50%25_&kinds=ticket")).await;
    assert_eq!(titles(&literal["tickets"]), vec!["Deploy 50%_off"]);

    // The owner reads both Projects and the restricted page they manage.
    let (_, owner) = get_as(
        world,
        &world.owner_cookie,
        &format!("{base}?q=deploy&limit=8"),
    )
    .await;
    assert!(titles(&owner["tickets"]).contains(&"Deploy secret".to_owned()));
    assert!(titles(&owner["docs"]).contains(&"Deploy private notes".to_owned()));

    // Newer hidden matches used to fill the whole candidate window before authorization.
    let secret_ticket_id = Uuid::parse_str(hidden["id"].as_str().unwrap()).unwrap();
    sqlx::query(
        "INSERT INTO penfii.tickets
           (id, workspace_id, project_id, public_key, project_sequence, title, hierarchy_kind, status_id, created_by, updated_at)
         SELECT gen_random_uuid(), workspace_id, project_id, 'HIDDEN-' || n, 10000 + n,
                'Deploy hidden ' || n, hierarchy_kind, status_id, created_by, now() + interval '1 minute'
         FROM penfii.tickets CROSS JOIN generate_series(1, 256) n WHERE id = $1",
    )
    .bind(secret_ticket_id)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO penfii.doc_pages
           (id, workspace_id, title, visibility, content, content_schema_version, content_hash, created_by, updated_at)
         SELECT gen_random_uuid(), workspace_id, 'Deploy private ' || n, visibility,
                content, content_schema_version, content_hash, created_by, now() + interval '1 minute'
         FROM penfii.doc_pages CROSS JOIN generate_series(1, 256) n WHERE id = $1",
    )
    .bind(Uuid::parse_str(secret_doc["id"].as_str().unwrap()).unwrap())
    .execute(&world.pool)
    .await
    .unwrap();
    let after_hidden = format!("{base}?q=deploy&limit=8");
    let ((status, crowded), statements) =
        crate::common::count_statements(get_as(world, &member, &after_hidden)).await;
    assert_eq!(status, StatusCode::OK, "{crowded}");
    assert_eq!(crowded, found);
    assert!(
        statements > 0 && statements <= 12,
        "{statements} statements"
    );
    eprintln!(
        "statements per reference candidate request with 256 hidden matches per kind: {statements}"
    );

    // Refusals: no query, a bad kind or limit, and someone outside the Workspace.
    for bad in [
        "",
        "?q=",
        "?q=x&kinds=person",
        "?q=x&limit=9",
        "?q=x&limit=0",
    ] {
        let (status, body) = get_as(world, &member, &format!("{base}{bad}")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
    }
    let other = workspace(world, &format!("other-{}", Uuid::new_v4())).await;
    let (status, body) = get_as(
        world,
        &member,
        &format!("/v1/workspaces/{other}/references/candidates?q=deploy"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

/// A Ticket or Doc picked from `@` is stored as a reference (kind and id), and it notifies nobody.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_reference_is_stored_and_mentions_nobody(pool: sqlx::PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let room = channel(world, ws, "room", "PUBLIC").await;
    let ticket = Uuid::new_v4();
    let body = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
        {"type": "text", "text": "see "},
        {"type": "reference", "attrs": {"kind": "TICKET", "id": ticket}}
    ]}]});
    let (status, sent, _) = super::call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{room}/messages"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(
            json!({"bodySchemaVersion": 1, "body": body, "threadRootId": null, "replyToId": null}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{sent}");
    assert_eq!(
        sent["body"]["content"][0]["content"][1]["attrs"]["id"],
        json!(ticket)
    );
    let mentions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM penfii.message_mentions WHERE message_id = $1")
            .bind(Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(mentions, 0);
    // A title is never stored with it.
    let (status, refused, _) = super::call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{room}/messages"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"bodySchemaVersion": 1, "body": {"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "reference", "attrs": {"kind": "TICKET", "id": ticket, "title": "copied"}}
        ]}]}, "threadRootId": null, "replyToId": null})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
}
