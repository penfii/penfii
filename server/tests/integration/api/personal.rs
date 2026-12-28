//! Favorites, Later, reminders, pins, folders and drafts through the API.

use super::access::{grant_project, grant_user};
use super::inbox::{attention_now, inbox, kinds, member};
use super::{
    World, call, channel, get_as, invite_member, make_ticket, new_project, send, viewer_cookie,
    workspace,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn favorites_later_and_pins_keep_personal_and_shared_apart_and_hide_lost_targets(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let (project_id, _) = new_project(world, workspace_id, "Personal work").await;
    let owner = world.owner_cookie.clone();
    let (s, ticket) = make_ticket(world, &project_id, "p6pw-1", json!({"title":"Save me"})).await;
    assert_eq!(s, StatusCode::CREATED, "{ticket}");
    let ticket_id = ticket["id"].as_str().unwrap().to_owned();
    let base = format!("/v1/workspaces/{workspace_id}");
    let put = |cookie: String, path: String, body: Value| {
        let app = world.app.clone();
        async move { call(&app, "PUT", &path, Some(&cookie), None, Some(body)).await }
    };

    // Favorite: one card per target; a Favorite is not a Watch and not a Pin.
    let (s, fav, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"TICKET","targetId":ticket_id}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{fav}");
    assert!(fav["title"].as_str().unwrap().ends_with("Save me"));
    assert_eq!(fav["projectId"], project_id);
    let (_, again, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"TICKET","targetId":ticket_id}),
    )
    .await;
    assert_eq!(
        again["position"], fav["position"],
        "saving again keeps its place"
    );
    let (s, _, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"PROJECT","targetId":project_id}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, bad, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"MESSAGE","targetId":ticket_id}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
    let (s, gone, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"TICKET","targetId":Uuid::new_v4()}),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "{gone}");
    let (_, list) = get_as(world, &owner, &format!("{base}/favorites")).await;
    assert_eq!(list.as_array().unwrap().len(), 2);
    // Reordering is the person's own.
    let (s, ordered, _) = put(owner.clone(), format!("{base}/favorites/order"), json!({"items":[{"kind":"PROJECT","targetId":project_id},{"kind":"TICKET","targetId":ticket_id}]})).await;
    assert_eq!(s, StatusCode::OK, "{ordered}");
    assert_eq!(ordered[0]["kind"], "PROJECT");
    let other = viewer_cookie(world, workspace_id, "p6pw-other@penfii.test").await;
    grant_project(world, &project_id, "p6pw-other@penfii.test", "VIEWER").await;
    let (_, theirs) = get_as(world, &other, &format!("{base}/favorites")).await;
    assert_eq!(theirs.as_array().unwrap().len(), 0, "Favorites are private");
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("{base}/favorites/PROJECT/{project_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);

    // A saved private-channel Ticket disappears for someone who loses access, and leaves no title.
    let (_, channel, _) = call(
        &world.app,
        "POST",
        &format!("{base}/channels"),
        Some(&owner),
        None,
        Some(json!({"name":"pw secret","visibility":"PRIVATE","projectId":project_id})),
    )
    .await;
    let (_, secret) = make_ticket(
        world,
        &project_id,
        "p6pw-secret",
        json!({"title":"Private thing","channelId":channel["id"]}),
    )
    .await;
    let secret_id = secret["id"].as_str().unwrap().to_owned();
    let (s, v, _) = put(
        other.clone(),
        format!("{base}/favorites"),
        json!({"kind":"TICKET","targetId":secret_id}),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::NOT_FOUND,
        "cannot save what cannot be seen: {v}"
    );
    let (s, _, _) = put(
        owner.clone(),
        format!("{base}/favorites"),
        json!({"kind":"TICKET","targetId":secret_id}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
        .bind(Uuid::parse_str(channel["id"].as_str().unwrap()).unwrap())
        .bind(world.owner_id)
        .execute(&world.pool)
        .await
        .unwrap();
    // The owner is still the project admin but no longer in the channel.
    let (_, list) = get_as(world, &owner, &format!("{base}/favorites")).await;
    assert!(!list.to_string().contains("Private thing"));
    sqlx::query("INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MANAGER') ON CONFLICT DO NOTHING").bind(Uuid::parse_str(channel["id"].as_str().unwrap()).unwrap()).bind(world.owner_id).execute(&world.pool).await.unwrap();

    // Later: temporal, with a note; finishing it never finishes the Ticket.
    let (s, later, _) = call(
        &world.app,
        "POST",
        &format!("{base}/later"),
        Some(&owner),
        None,
        Some(json!({"kind":"TICKET","targetId":ticket_id,"note":"check after release"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{later}");
    assert_eq!(later["state"], "ACTIVE");
    let (_, dup, _) = call(
        &world.app,
        "POST",
        &format!("{base}/later"),
        Some(&owner),
        None,
        Some(json!({"kind":"TICKET","targetId":ticket_id})),
    )
    .await;
    assert_eq!(dup["id"], later["id"], "the same object keeps one card");
    let later_id = later["id"].as_str().unwrap().to_owned();
    let (s, done, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/later/{later_id}"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":1,"state":"DONE"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    let (_, t) = get_as(world, &owner, &format!("/v1/tickets/{ticket_id}")).await;
    assert_ne!(t["statusId"].as_str().map(|s| s.to_owned()), None);
    let still_open: bool = sqlx::query_scalar("SELECT s.category<>'DONE' FROM penfii.tickets t JOIN penfii.workflow_statuses s ON s.id=t.status_id WHERE t.id=$1").bind(Uuid::parse_str(&ticket_id).unwrap()).fetch_one(&world.pool).await.unwrap();
    assert!(still_open, "Later done does not complete the Ticket");
    let (s, stale, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/later/{later_id}"),
        Some(&owner),
        None,
        Some(json!({"expectedVersion":1,"state":"ARCHIVED"})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
    let (_, active) = get_as(world, &owner, &format!("{base}/later")).await;
    assert!(
        active
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["id"] != later_id)
    );
    let (_, finished) = get_as(world, &owner, &format!("{base}/later?state=DONE")).await;
    assert_eq!(finished.as_array().unwrap().len(), 1);
    let (s, _, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/later/{later_id}"),
        Some(&other),
        None,
        Some(json!({"expectedVersion":2,"state":"ACTIVE"})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "another person's card");
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/later/{later_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, bad, _) = call(
        &world.app,
        "POST",
        &format!("{base}/later"),
        Some(&owner),
        None,
        Some(json!({"kind":"PROJECT","targetId":project_id})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");

    // Pins are shared and separate from Favorites: an admin pins, everyone reads, a hidden Ticket is omitted.
    let (s, denied, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(&other),
        None,
        Some(json!({"ticketId":ticket_id})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{denied}");
    let (s, pins, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(&owner),
        None,
        Some(json!({"ticketId":ticket_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{pins}");
    assert_eq!(pins["canManage"], true);
    let (s, dup, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(&owner),
        None,
        Some(json!({"ticketId":ticket_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{dup}");
    let (s, link, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(&owner),
        None,
        Some(json!({"url":"https://example.test/runbook","title":"Runbook"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{link}");
    for body in [
        json!({"url":"javascript:alert(1)"}),
        json!({"url":"https://a.test","ticketId":ticket_id}),
        json!({}),
    ] {
        let (s, v, _) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{project_id}/pins"),
            Some(&owner),
            None,
            Some(body),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    let (s, v, _) = call(
        &world.app,
        "POST",
        &format!("/v1/projects/{project_id}/pins"),
        Some(&owner),
        None,
        Some(json!({"ticketId":secret_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (_, seen) = get_as(world, &other, &format!("/v1/projects/{project_id}/pins")).await;
    assert_eq!(seen["canManage"], false);
    assert_eq!(
        seen["pins"].as_array().unwrap().len(),
        2,
        "the private Ticket's pin is not shown"
    );
    assert!(!seen.to_string().contains("Private thing"));
    let pin_id = seen["pins"][1]["id"].as_str().unwrap().to_owned();
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/pins/{pin_id}"),
        Some(&other),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/pins/{pin_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    // Pinning did not make a Favorite for anyone.
    let (_, mine) = get_as(world, &owner, &format!("{base}/favorites")).await;
    assert!(mine.as_array().unwrap().iter().all(|f| f["kind"] != "PIN"));
}

/// Input sessions are time-ordered; a number stands for one in these tests.
fn session(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_draft_that_holds_only_a_mention_is_stored_and_previewed_by_name(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let channel_id = channel(world, workspace_id, "mention only", "PUBLIC").await;
    let mention = format!("[@](penfii:user/{}) ", world.owner_id);
    let (s, saved, _) = call(
        &world.app,
        "PUT",
        "/v1/drafts",
        Some(&owner),
        None,
        Some(json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"payload":{"schemaVersion":2,"body":mention}})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "a mention is content: {saved}");
    let (_, list) = get_as(
        world,
        &owner,
        &format!("/v1/workspaces/{workspace_id}/drafts"),
    )
    .await;
    let preview = list[0]["preview"].as_str().unwrap();
    assert!(preview.starts_with('@') && preview.len() > 1, "{preview}");
    // A box with nothing at all in it is still not a draft.
    let (s, blank, _) = call(
        &world.app,
        "PUT",
        "/v1/drafts",
        Some(&owner),
        None,
        Some(json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"expectedVersion":1,"payload":{"schemaVersion":2,"body":" "}})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{blank}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn drafts_follow_the_person_and_stay_private(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let channel_id = channel(world, workspace_id, "drafts open", "PUBLIC").await;
    let private_id = channel(world, workspace_id, "drafts private", "PRIVATE").await;
    let other = viewer_cookie(world, workspace_id, "p6dr-other@penfii.test").await;
    let put = |cookie: String, body: Value| {
        let app = world.app.clone();
        async move { call(&app, "PUT", "/v1/drafts", Some(&cookie), None, Some(body)).await }
    };

    let (s, created, _) = put(owner.clone(), json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"payload":{"schemaVersion":2,"body": "half written"}})).await;
    assert_eq!(s, StatusCode::CREATED, "{created}");
    assert_eq!(created["version"], 1);
    let (s, updated, _) = put(owner.clone(), json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"expectedVersion":1,"payload":{"schemaVersion":2,"body": "more written"}})).await;
    assert_eq!(s, StatusCode::OK, "{updated}");
    assert_eq!(updated["version"], 2);
    let (s, stale, _) = put(owner.clone(), json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"expectedVersion":1,"payload":{"schemaVersion":2,"body": "from an old tab"}})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
    assert_eq!(stale["code"], "draft_conflict");
    let (s, blank, _) = put(owner.clone(), json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":session(1),"payload":{"schemaVersion":2,"body":" "}})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{blank}");
    let (s, kind, _) = put(owner.clone(), json!({"contextKind":"DM_COMPOSE","contextId":channel_id,"generation":session(1),"payload":{"schemaVersion":2,"body": "x"}})).await;
    assert_eq!(
        s,
        StatusCode::OK,
        "a channel box and a DM box are one thing to the client: {kind}"
    );
    assert_eq!(kind["contextKind"], "CHANNEL_COMPOSE");
    assert_eq!(kind["version"], 3);

    let (s, loaded) = get_as(
        world,
        &owner,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{loaded}");
    assert_eq!(loaded["payload"]["body"], "x");
    let (s, list) = get_as(
        world,
        &owner,
        &format!("/v1/workspaces/{workspace_id}/drafts"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{list}");
    let mine = list
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["contextId"] == channel_id.to_string())
        .unwrap();
    assert_eq!(mine["title"], "drafts open");
    assert_eq!(mine["preview"], "x");

    // Private to the author, and tied to what the author can still reach.
    let (s, theirs) = get_as(
        world,
        &other,
        &format!("/v1/workspaces/{workspace_id}/drafts"),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(theirs.as_array().unwrap().len(), 0);
    let (s, _) = get_as(
        world,
        &other,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "no draft of their own there");
    let (s, v, _) = put(other.clone(), json!({"contextKind":"CHANNEL_COMPOSE","contextId":private_id,"generation":session(1),"payload":{"schemaVersion":2,"body": "sneak"}})).await;
    assert_eq!(
        s,
        StatusCode::NOT_FOUND,
        "cannot draft into a private channel they cannot see: {v}"
    );
    let draft_id = created["id"].as_str().unwrap();
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/drafts/{draft_id}"),
        Some(&other),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "not their draft");
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/drafts/{draft_id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = get_as(
        world,
        &owner,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::NO_CONTENT,
        "the channel is still writable, it just has no draft"
    );
}

async fn later_add(
    world: &World,
    cookie: &str,
    ws: Uuid,
    kind: &str,
    target: &str,
    note: Option<&str>,
) -> (StatusCode, Value) {
    let (s, v, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/later"),
        Some(cookie),
        None,
        Some(json!({"kind":kind,"targetId":target,"note":note})),
    )
    .await;
    (s, v)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn later_holds_messages_and_files_and_hides_what_you_can_no_longer_open(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-lt-{}", Uuid::new_v4())).await;
    let (_, m) = member(world, ws, "m").await;
    let o = world.owner_cookie.clone();
    let (project_id, _) = new_project(world, ws, "Later kinds").await;
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "p62lt-t",
        json!({"title":"Kept ticket"}),
    )
    .await;
    let (pc_status, pc, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&o),
        None,
        Some(json!({"name":"vault","visibility":"PRIVATE","teamId":null,"projectId":project_id})),
    )
    .await;
    assert_eq!(pc_status, StatusCode::CREATED);
    let vault: Uuid = pc["id"].as_str().unwrap().parse().unwrap();
    let secret = send(world, &o, vault, "비밀 메시지", None, None).await.1;
    let general = channel(world, ws, "lounge", "PUBLIC").await;
    let open = send(world, &o, general, "열린 메시지", None, None).await.1;

    // The old kind works as before; messages and files are new.
    let (s, t) = later_add(
        world,
        &o,
        ws,
        "TICKET",
        ticket["id"].as_str().unwrap(),
        Some("나중에"),
    )
    .await;
    assert!(s.is_success(), "{t}");
    assert!(t["title"].as_str().unwrap().contains("Kept ticket"));
    let (s, l) = later_add(world, &o, ws, "MESSAGE", open["id"].as_str().unwrap(), None).await;
    assert!(s.is_success(), "{l}");
    assert_eq!(l["conversationId"], general.to_string());
    assert!(l["title"].as_str().unwrap().contains("열린 메시지"));
    // A file needs a message to live in.
    let file_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'plan.pdf',2860,'application/pdf','AVAILABLE',$4)")
        .bind(file_id).bind(ws).bind(format!("p62/{file_id}")).bind(world.owner_id).execute(&world.pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2,$3)")
        .bind(Uuid::new_v4())
        .bind(vault_message_id(&secret))
        .bind(file_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (s, f) = later_add(world, &o, ws, "FILE", &file_id.to_string(), Some("읽기")).await;
    assert!(s.is_success(), "{f}");
    assert_eq!(f["title"], "plan.pdf");
    // The size reads as it does beside the message the file is in.
    let subtitle = f["subtitle"].as_str().unwrap();
    assert!(subtitle.ends_with(" · 2.8 KB"), "{subtitle}");
    assert_eq!(f["conversationId"], vault.to_string());

    // Someone outside the vault cannot save what is inside it, and gets no hint.
    let (s, _) = later_add(
        world,
        &m,
        ws,
        "MESSAGE",
        secret["id"].as_str().unwrap(),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = later_add(world, &m, ws, "FILE", &file_id.to_string(), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // A file seen only by its uploader before it is attached is theirs; no one else's.
    let loose = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,state,created_by) VALUES($1,$2,$3,'loose.txt',10,'AVAILABLE',$4)")
        .bind(loose).bind(ws).bind(format!("p62/{loose}")).bind(world.owner_id).execute(&world.pool).await.unwrap();
    assert!(
        later_add(world, &o, ws, "FILE", &loose.to_string(), None)
            .await
            .0
            .is_success()
    );
    assert_eq!(
        later_add(world, &m, ws, "FILE", &loose.to_string(), None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // The owner loses the vault: a card with a note shows only the note; one without vanishes.
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
        .bind(vault)
        .bind(world.owner_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, saved) = get_as(
        world,
        &o,
        &format!("/v1/workspaces/{ws}/later?state=ACTIVE"),
    )
    .await;
    let items = saved.as_array().unwrap();
    let gone = items
        .iter()
        .find(|i| i["kind"] == "FILE" && i["note"] == "읽기")
        .expect("the note stays");
    assert_eq!(gone["available"], false);
    assert!(
        gone["title"].is_null() && gone["conversationId"].is_null(),
        "{gone}"
    );
    assert!(!saved.to_string().contains("plan.pdf"));
    // A deleted message hides too.
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/messages/{}", open["id"].as_str().unwrap()),
        Some(&o),
        Some("p62-lt-del"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (_, saved) = get_as(
        world,
        &o,
        &format!("/v1/workspaces/{ws}/later?state=ACTIVE"),
    )
    .await;
    assert!(
        !saved
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["kind"] == "MESSAGE"),
        "{saved}"
    );
    // Finishing a card never touches the object (legacy rule, still true).
    let lid = t["id"].as_str().unwrap();
    let (s, d, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/later/{lid}"),
        Some(&o),
        None,
        Some(json!({"expectedVersion":t["version"],"state":"DONE"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{d}");
    let (_, tk) = get_as(
        world,
        &o,
        &format!("/v1/tickets/{}", ticket["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(tk["revisionNo"], 1);
}

fn vault_message_id(message: &Value) -> Uuid {
    message["id"].as_str().unwrap().parse().unwrap()
}

/// PFI-269: each due Reminder has its own transaction, so one that always fails does not hold back the others.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reminder_that_fails_does_not_hold_back_the_others(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p269-{}", Uuid::new_v4())).await;
    let (o_id, o) = member(world, ws, "rm").await;
    let (project_id, _) = new_project(world, ws, "Reminders").await;
    grant_user(world, &project_id, o_id, "VIEWER").await;
    let mut reminders = Vec::new();
    for (key, minutes) in [("first", 20.0), ("second", 10.0)] {
        let (_, ticket) = make_ticket(
            world,
            &project_id,
            &format!("p269-{key}"),
            json!({"title":key}),
        )
        .await;
        let ticket_id = ticket["id"].as_str().unwrap().to_owned();
        let (_, later) = later_add(world, &o, ws, "TICKET", &ticket_id, None).await;
        let path = format!("/v1/later/{}/reminder", later["id"].as_str().unwrap());
        let due = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let body = json!({"dueAt":due,"timeZone":"Asia/Seoul"});
        let (s, reminder, _) = call(&world.app, "PUT", &path, Some(&o), None, Some(body)).await;
        assert_eq!(s, StatusCode::OK, "{reminder}");
        let id = Uuid::parse_str(reminder["id"].as_str().unwrap()).unwrap();
        sqlx::query(
            "UPDATE penfii.reminders SET due_at = now() - make_interval(mins => $2::int) WHERE id=$1",
        )
        .bind(id)
        .bind(minutes as i32)
        .execute(&world.pool)
        .await
        .unwrap();
        reminders.push(id);
    }
    sqlx::query(&format!(
        "CREATE FUNCTION penfii.poison_reminder() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.id = '{}' THEN RAISE EXCEPTION 'poisoned'; END IF; RETURN NEW; END $$",
        reminders[0]
    ))
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER poison BEFORE UPDATE ON penfii.reminders FOR EACH ROW
         EXECUTE FUNCTION penfii.poison_reminder()",
    )
    .execute(&world.pool)
    .await
    .unwrap();
    let states = || async {
        let mut states = Vec::new();
        for id in &reminders {
            let state: String =
                sqlx::query_scalar("SELECT state FROM penfii.reminders WHERE id=$1")
                    .bind(id)
                    .fetch_one(&world.pool)
                    .await
                    .unwrap();
            states.push(state);
        }
        states
    };
    // A pass of one still reaches the second: the failed one does not use up the pass.
    let fired = penfii_core::reminders::fire_due(&world.pool, 1, Some(ws))
        .await
        .unwrap();
    assert_eq!(fired, 1);
    assert_eq!(states().await, ["SCHEDULED", "FIRED"]);
    let fired = penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
        .await
        .unwrap();
    assert_eq!(fired, 0);
    // Once the cause is gone it fires.
    sqlx::query("DROP TRIGGER poison ON penfii.reminders")
        .execute(&world.pool)
        .await
        .unwrap();
    let fired = penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
        .await
        .unwrap();
    assert_eq!(fired, 1);
    assert_eq!(states().await, ["FIRED", "FIRED"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reminder_fires_once_late_if_need_be_and_never_for_what_you_can_no_longer_open(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-rm-{}", Uuid::new_v4())).await;
    let owner = world.owner_cookie.clone();
    // The Reminder belongs to a member, so setting their preferences leaves other tests alone.
    let (o_id, o) = member(world, ws, "rm").await;
    let (project_id, _) = new_project(world, ws, "Reminders").await;
    grant_user(world, &project_id, o_id, "VIEWER").await;
    let (_, ticket) =
        make_ticket(world, &project_id, "p62rm-t", json!({"title":"Remind me"})).await;
    let ticket_id = ticket["id"].as_str().unwrap().to_owned();
    let (_, later) = later_add(world, &o, ws, "TICKET", &ticket_id, None).await;
    let later_id = later["id"].as_str().unwrap().to_owned();
    let put = |when: chrono::DateTime<chrono::Utc>, zone: &str| {
        let app = world.app.clone();
        let cookie = o.clone();
        let path = format!("/v1/later/{later_id}/reminder");
        let body = json!({"dueAt":when.to_rfc3339(),"timeZone":zone});
        async move { call(&app, "PUT", &path, Some(&cookie), None, Some(body)).await }
    };
    let now = chrono::Utc::now();
    // Limits: not in the past, not beyond a year, a real zone.
    assert_eq!(
        put(now - chrono::Duration::hours(1), "Asia/Seoul").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        put(now + chrono::Duration::days(400), "Asia/Seoul").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        put(now + chrono::Duration::hours(1), "Mars/Base").await.0,
        StatusCode::BAD_REQUEST
    );
    // Setting a time twice replaces the first; there is one scheduled at a time.
    let (s, first, _) = put(now + chrono::Duration::hours(2), "Asia/Seoul").await;
    assert_eq!(s, StatusCode::OK, "{first}");
    let (s, second, _) = put(now + chrono::Duration::hours(3), "Asia/Seoul").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(second["version"], 2);
    let scheduled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.reminders WHERE later_id=$1 AND state='SCHEDULED'",
    )
    .bind(Uuid::parse_str(&later_id).unwrap())
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(scheduled, 1);
    // Cancel before it is due: nothing fires.
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/later/{later_id}/reminder"),
        Some(&o),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
            .await
            .unwrap(),
        0
    );

    // Do not disturb never drops a Reminder.
    let (s, p, _) = call(&world.app, "PUT", "/v1/me/notification-preferences", Some(&o), None,
        Some(json!({"level":"DIRECT_ONLY","dnd":{"enabled":true,"schedule":null,"snoozeUntil":null},"external":{},"expectedVersion":0}))).await;
    assert!(s == StatusCode::OK || s == StatusCode::CONFLICT, "{p}");
    // Due: set 30 seconds back (allowed), then pretend the server was down for ten minutes.
    let (s, due, _) = put(now - chrono::Duration::seconds(30), "Asia/Seoul").await;
    assert_eq!(s, StatusCode::OK, "{due}");
    sqlx::query("UPDATE penfii.reminders SET due_at=now()-interval '10 minutes' WHERE id=$1")
        .bind(Uuid::parse_str(due["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    // Two schedulers at once: one fires it.
    let (a, b) = tokio::join!(
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws)),
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
    );
    assert_eq!(a.unwrap() + b.unwrap(), 1);
    attention_now(ws, world).await;
    attention_now(ws, world).await;
    let page = inbox(world, &o, ws, "?filter=reminders").await;
    assert_eq!(kinds(&page), vec!["reminder.due"], "{page}");
    let late = page["items"][0]["params"]["lateSeconds"].as_i64().unwrap();
    assert!(
        (590..700).contains(&late),
        "delivered late, and says so: {late}"
    );
    assert_eq!(page["items"][0]["subject"]["kind"], "TICKET");
    // Own-action suppression does not apply to a Reminder: it is meant for its owner.
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.domain_events WHERE workspace_id=$1 AND event_kind='reminder.due'").bind(ws).fetch_one(&world.pool).await.unwrap();
    assert_eq!(events, 1);
    // A fired Reminder does not fire again, and the Later card is untouched.
    assert_eq!(
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
            .await
            .unwrap(),
        0
    );
    let (_, saved) = get_as(
        world,
        &o,
        &format!("/v1/workspaces/{ws}/later?state=ACTIVE"),
    )
    .await;
    assert_eq!(saved[0]["reminder"]["state"], "FIRED");
    assert_eq!(saved[0]["state"], "ACTIVE");

    // Finishing the card stops a scheduled Reminder.
    let (s, again, _) = put(now + chrono::Duration::hours(5), "Asia/Seoul").await;
    assert_eq!(s, StatusCode::OK, "{again}");
    let (s, _, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/later/{later_id}"),
        Some(&o),
        None,
        Some(json!({"expectedVersion":saved[0]["version"],"state":"DONE"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let reason: String =
        sqlx::query_scalar("SELECT cancel_reason FROM penfii.reminders WHERE id=$1")
            .bind(Uuid::parse_str(again["id"].as_str().unwrap()).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(reason, "LATER_CLOSED");

    // Access lost before it is due: it is dropped without a notice.
    let (_, member_cookie) = member(world, ws, "x").await;
    let member_id: Uuid = sqlx::query_scalar("SELECT user_id FROM penfii.workspace_members m WHERE workspace_id=$1 AND user_id<>$2 AND user_id NOT IN (SELECT user_id FROM penfii.later_items WHERE workspace_id=$1) ORDER BY user_id LIMIT 1").bind(ws).bind(world.owner_id).fetch_one(&world.pool).await.unwrap();
    let (pcs, pc, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&owner),
        None,
        Some(json!({"name":"room","visibility":"PRIVATE","teamId":null,"projectId":null})),
    )
    .await;
    assert_eq!(pcs, StatusCode::CREATED);
    let room: Uuid = pc["id"].as_str().unwrap().parse().unwrap();
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
    )
    .bind(room)
    .bind(member_id)
    .execute(&world.pool)
    .await
    .unwrap();
    let msg = send(world, &owner, room, "비공개", None, None).await.1;
    let (_, ml) = later_add(
        world,
        &member_cookie,
        ws,
        "MESSAGE",
        msg["id"].as_str().unwrap(),
        None,
    )
    .await;
    let (s, mr, _) = call(&world.app, "PUT", &format!("/v1/later/{}/reminder", ml["id"].as_str().unwrap()), Some(&member_cookie), None,
        Some(json!({"dueAt":(chrono::Utc::now()+chrono::Duration::minutes(5)).to_rfc3339(),"timeZone":"UTC"}))).await;
    assert_eq!(s, StatusCode::OK, "{mr}");
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
        .bind(room)
        .bind(member_id)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.reminders SET due_at=now()-interval '1 second' WHERE id=$1")
        .bind(Uuid::parse_str(mr["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
            .await
            .unwrap(),
        1
    );
    attention_now(ws, world).await;
    let reason: String =
        sqlx::query_scalar("SELECT cancel_reason FROM penfii.reminders WHERE id=$1")
            .bind(Uuid::parse_str(mr["id"].as_str().unwrap()).unwrap())
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(reason, "ACCESS_LOST");
    assert!(
        inbox(world, &member_cookie, ws, "").await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn favorite_folders_organize_without_ever_deleting_a_favorite(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-ff-{}", Uuid::new_v4())).await;
    let o = world.owner_cookie.clone();
    let (_, other) = member(world, ws, "ff").await;
    let mut projects = Vec::new();
    for name in ["Folder One", "Folder Two", "Folder Three"] {
        projects.push(new_project(world, ws, name).await.0);
    }
    for p in &projects {
        let (s, v, _) = call(
            &world.app,
            "PUT",
            &format!("/v1/workspaces/{ws}/favorites"),
            Some(&o),
            None,
            Some(json!({"kind":"PROJECT","targetId":p})),
        )
        .await;
        assert!(s.is_success(), "{v}");
    }
    let (s, a, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/favorite-folders"),
        Some(&o),
        None,
        Some(json!({"name":"Daily"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    let folder = a["id"].as_str().unwrap().to_owned();
    // Names are unique ignoring case; bad names are refused.
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/favorite-folders"),
        Some(&o),
        None,
        Some(json!({"name":"daily"})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    for bad in ["", "   ", &"x".repeat(61)] {
        let (s, _, _) = call(
            &world.app,
            "POST",
            &format!("/v1/workspaces/{ws}/favorite-folders"),
            Some(&o),
            None,
            Some(json!({"name":bad})),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }
    let (s, r, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/favorite-folders/{folder}"),
        Some(&o),
        None,
        Some(json!({"name":"Every day"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{r}");

    // Put two Favorites in the folder; one stays at the top.
    for p in &projects[..2] {
        let (s, _, _) = call(
            &world.app,
            "PUT",
            &format!("/v1/workspaces/{ws}/favorites/PROJECT/{p}/folder"),
            Some(&o),
            None,
            Some(json!({"folderId":folder})),
        )
        .await;
        assert_eq!(s, StatusCode::NO_CONTENT);
    }
    let (_, list) = get_as(world, &o, &format!("/v1/workspaces/{ws}/favorites")).await;
    let in_folder = |list: &Value| {
        list.as_array()
            .unwrap()
            .iter()
            .filter(|f| f["folderId"] == folder.as_str())
            .count()
    };
    assert_eq!(in_folder(&list), 2, "{list}");
    // Another person has no access to my folder and cannot see it.
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!(
            "/v1/workspaces/{ws}/favorites/PROJECT/{}/folder",
            projects[2]
        ),
        Some(&other),
        None,
        Some(json!({"folderId":folder})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, theirs) = get_as(
        world,
        &other,
        &format!("/v1/workspaces/{ws}/favorite-folders"),
    )
    .await;
    assert!(theirs["items"].as_array().unwrap().is_empty());
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/favorite-folders/{folder}"),
        Some(&other),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Deleting the folder moves its Favorites to the top level, after the ones already there.
    let (s, d, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/favorite-folders/{folder}"),
        Some(&o),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{d}");
    assert_eq!(d["movedToTopLevel"], 2);
    let (_, list) = get_as(world, &o, &format!("/v1/workspaces/{ws}/favorites")).await;
    let ids: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["targetId"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec![
            projects[2].as_str(),
            projects[0].as_str(),
            projects[1].as_str()
        ],
        "nothing deleted, order kept: {list}"
    );
    assert!(
        list.as_array()
            .unwrap()
            .iter()
            .all(|f| f["folderId"].is_null())
    );
    let (_, folders) = get_as(world, &o, &format!("/v1/workspaces/{ws}/favorite-folders")).await;
    assert!(folders["items"].as_array().unwrap().is_empty());

    // At most fifty folders.
    for n in 0..50 {
        let (s, v, _) = call(
            &world.app,
            "POST",
            &format!("/v1/workspaces/{ws}/favorite-folders"),
            Some(&o),
            None,
            Some(json!({"name":format!("f{n}")})),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/favorite-folders"),
        Some(&o),
        None,
        Some(json!({"name":"one too many"})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_save_of_a_finished_input_session_never_brings_the_draft_back(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let channel_id = channel(world, workspace_id, "drafts order", "PUBLIC").await;
    let put = |generation: Uuid, version: Option<i64>, text: &str| {
        let app = world.app.clone();
        let cookie = owner.clone();
        let mut body = json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":generation,"payload":{"schemaVersion":2,"body": text}});
        if let Some(version) = version {
            body["expectedVersion"] = json!(version);
        }
        async move { call(&app, "PUT", "/v1/drafts", Some(&cookie), None, Some(body)).await }
    };
    let close = |generation: Uuid| {
        let app = world.app.clone();
        let cookie = owner.clone();
        async move {
            call(&app, "DELETE", &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}&generation={generation}"), Some(&cookie), None, None).await
        }
    };
    let loaded = || async {
        get_as(
            world,
            &owner,
            &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
        )
        .await
    };

    // The first save of a session is still on its way (no version, no id yet) when the message is sent: the session is
    // ended first, and the first save that comes after it makes nothing.
    let (s, _, _) = close(session(10)).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, late, _) = put(session(10), None, "already sent").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(late["code"], "draft_closed");
    assert_eq!(
        loaded().await.0,
        StatusCode::NO_CONTENT,
        "no draft came back"
    );

    // The next input session starts a draft, and a save of the earlier one still changes nothing.
    let (s, created, _) = put(session(20), None, "second message").await;
    assert_eq!(s, StatusCode::CREATED, "{created}");
    // The record of the earlier session is reused, so versions keep counting up.
    let version = created["version"].as_i64().unwrap();
    let (s, late, _) = put(session(10), None, "already sent").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(late["code"], "draft_closed");
    let (_, now) = loaded().await;
    assert_eq!(now["payload"]["body"], "second message");

    // Ended with a save in flight that carries a version: refused as well.
    let (s, saved, _) = put(session(20), Some(version), "second message, more").await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    let (s, _, _) = close(session(20)).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, late, _) = put(session(20), Some(version + 1), "second message, even more").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(late["code"], "draft_closed");
    assert_eq!(loaded().await.0, StatusCode::NO_CONTENT);
    // Ending an older session after a newer one ended changes nothing; a newer session still works.
    let (s, _, _) = close(session(10)).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, third, _) = put(session(30), None, "third").await;
    assert_eq!(s, StatusCode::CREATED, "{third}");

    // Within one session, a save that does not know the stored version is a conflict, as before.
    let (s, stale, _) = put(session(30), Some(99), "from an old tab").await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(stale["code"], "draft_conflict");
    assert_eq!(stale["currentGeneration"], json!(session(30)));

    // Another tab that started a newer session takes over the draft; what the older session sends later is refused.
    let (s, takeover, _) = put(session(40), None, "typed in the other tab").await;
    assert_eq!(s, StatusCode::OK, "{takeover}");
    let (s, late, _) = put(session(30), Some(1), "late from the first tab").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(late["code"], "draft_closed");
    let (_, now) = loaded().await;
    assert_eq!(now["payload"]["body"], "typed in the other tab");

    // A draft discarded from the Drafts list stays discarded against a save that was on its way.
    let id = now["id"].as_str().unwrap().to_owned();
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/drafts/{id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, late, _) = put(session(40), Some(2), "on its way").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(loaded().await.0, StatusCode::NO_CONTENT);
    // Discarding what is already gone is not found, as before.
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/drafts/{id}"),
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // A closed box has no draft in the list either.
    let (_, list) = get_as(
        world,
        &owner,
        &format!("/v1/workspaces/{workspace_id}/drafts"),
    )
    .await;
    assert!(
        list.as_array()
            .unwrap()
            .iter()
            .all(|item| item["contextId"] != json!(channel_id))
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_first_saves_of_one_box_at_once_leave_one_draft(pool: PgPool) {
    let world = &World::new(pool).await;
    let channel_id = channel(world, world.workspace_id, "drafts race", "PUBLIC").await;
    let owner = world.owner_cookie.clone();
    let send = |generation: Uuid, text: &'static str| {
        let app = world.app.clone();
        let cookie = owner.clone();
        async move {
            call(&app, "PUT", "/v1/drafts", Some(&cookie), None, Some(json!({"contextKind":"CHANNEL_COMPOSE","contextId":channel_id,"generation":generation,"payload":{"schemaVersion":2,"body": text}}))).await
        }
    };
    let ((first, a, _), (second, b, _)) =
        tokio::join!(send(session(50), "one"), send(session(60), "two"));
    // Which one the database takes first is not fixed. The older session is stored and then
    // replaced, or, arriving after the newer one, refused as over.
    if first == StatusCode::CONFLICT {
        assert_eq!(a["code"], "draft_closed", "{a}");
        assert_eq!(a["currentGeneration"], json!(session(60)), "{a}");
    } else {
        assert!(matches!(first, StatusCode::CREATED | StatusCode::OK), "{a}");
    }
    assert!(
        matches!(second, StatusCode::CREATED | StatusCode::OK),
        "{b}"
    );
    let (_, now) = get_as(
        world,
        &owner,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={channel_id}"),
    )
    .await;
    // The newer session wins whichever arrived first.
    assert_eq!(now["generation"], json!(session(60)));
}

/// FEA-094: the message and the end of the Draft it was typed in are one command, so nothing the client still has to do
/// after the answer (empty the box, end the session) can be lost to a reload or a closed tab.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn sending_a_message_ends_the_draft_it_was_typed_in(pool: PgPool) {
    let world = &World::new(pool).await;
    let workspace_id = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let channel_id = channel(world, workspace_id, "drafts send", "PUBLIC").await;
    let put = |kind: &'static str, context: Uuid, generation: Uuid, text: &'static str| {
        let app = world.app.clone();
        let cookie = owner.clone();
        async move {
            call(&app, "PUT", "/v1/drafts", Some(&cookie), None, Some(json!({"contextKind":kind,"contextId":context,"generation":generation,"payload":{"schemaVersion":2,"body":text}}))).await
        }
    };
    let post = |conversation: Uuid, text: &'static str, thread: Option<Uuid>, draft: Value| {
        let app = world.app.clone();
        let cookie = owner.clone();
        async move {
            call(&app, "POST", &format!("/v1/conversations/{conversation}/messages"), Some(&cookie), Some(&Uuid::new_v4().to_string()), Some(json!({"bodyMd":text,"threadRootId":thread,"replyToId":null,"expectedDraft":draft}))).await
        }
    };
    let stored = |kind: &'static str, context: Uuid| {
        let cookie = owner.clone();
        async move {
            get_as(
                world,
                &cookie,
                &format!("/v1/drafts?contextKind={kind}&contextId={context}"),
            )
            .await
        }
    };

    // A message sent without naming a session leaves the box's Draft alone.
    let (s, v, _) = put(
        "CHANNEL_COMPOSE",
        channel_id,
        session(100),
        "half a thought",
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, v, _) = post(channel_id, "something else", None, Value::Null).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(
        stored("CHANNEL_COMPOSE", channel_id).await.1["payload"]["body"],
        "half a thought"
    );

    // Sent with its session: the Draft is gone at once, and the save that was still on its way is refused.
    let (s, v, _) = post(
        channel_id,
        "half a thought",
        None,
        json!({"generation": session(100), "version": 1}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(
        stored("CHANNEL_COMPOSE", channel_id).await.0,
        StatusCode::NO_CONTENT
    );
    let (s, late, _) = put(
        "CHANNEL_COMPOSE",
        channel_id,
        session(100),
        "half a thought",
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    assert_eq!(late["code"], "draft_closed");
    // The session can also be ended by the send before its first save has arrived.
    let (s, v, _) = post(
        channel_id,
        "quick one",
        None,
        json!({"generation": session(110)}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, late, _) = put("CHANNEL_COMPOSE", channel_id, session(110), "quick one").await;
    assert_eq!(s, StatusCode::CONFLICT, "{late}");
    // A send naming an older session does not end the newer Draft typed since.
    let (s, v, _) = put("CHANNEL_COMPOSE", channel_id, session(120), "newer").await;
    assert!(matches!(s, StatusCode::CREATED | StatusCode::OK), "{v}");
    let (s, v, _) = post(
        channel_id,
        "older",
        None,
        json!({"generation": session(100)}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(
        stored("CHANNEL_COMPOSE", channel_id).await.1["payload"]["body"],
        "newer"
    );

    // A reply ends the thread box's Draft, not the channel's.
    let root: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    let (s, v, _) = put("THREAD_COMPOSE", root, session(130), "a reply").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, v, _) = post(
        channel_id,
        "a reply",
        Some(root),
        json!({"generation": session(130)}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(
        stored("THREAD_COMPOSE", root).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        stored("CHANNEL_COMPOSE", channel_id).await.1["payload"]["body"],
        "newer"
    );

    // A direct message ends the DM box's Draft (asked for under either name).
    let (member_id, _) = invite_member(world, workspace_id, "MEMBER").await;
    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{workspace_id}/dms"),
        Some(&owner),
        None,
        Some(json!({"userIds":[world.owner_id, member_id]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{dm}");
    let dm_id: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    let (s, v, _) = put("CHANNEL_COMPOSE", dm_id, session(140), "to you").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, v, _) = post(dm_id, "to you", None, json!({"generation": session(140)})).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(stored("DM_COMPOSE", dm_id).await.0, StatusCode::NO_CONTENT);
    assert_eq!(
        stored("CHANNEL_COMPOSE", dm_id).await.0,
        StatusCode::NO_CONTENT
    );
}

/// M53 chat (fix2): someone removed from a private channel with a message half written gets their own text back after a
/// reload, and nothing else of the channel. The ordinary draft read stays closed to a conversation they cannot open; the
/// kept read answers only `{"text"}`, their own active draft, references masked for them as everywhere.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_person_removed_from_a_channel_gets_their_own_unsent_text_back_and_nothing_else(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let room = channel(world, ws, "kept room", "PRIVATE").await;
    let (member_id, member) = invite_member(world, ws, "MEMBER").await;
    let (_, stranger) = invite_member(world, ws, "MEMBER").await;
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
    )
    .bind(room)
    .bind(member_id)
    .execute(&world.pool)
    .await
    .unwrap();
    let (s, saved, _) = call(&world.app, "PUT", "/v1/drafts", Some(&member), None, Some(json!({"contextKind":"CHANNEL_COMPOSE","contextId":room,"generation":session(1),"payload":{"schemaVersion":2,"body":"my half-written words"}}))).await;
    assert_eq!(s, StatusCode::CREATED, "{saved}");
    sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id=$1 AND user_id=$2")
        .bind(room)
        .bind(member_id)
        .execute(&world.pool)
        .await
        .unwrap();
    let kept = format!("/v1/drafts/kept?contextKind=CHANNEL_COMPOSE&contextId={room}");
    let (s, _) = get_as(
        world,
        &member,
        &format!("/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId={room}"),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::NOT_FOUND,
        "the draft read stays the conversation's"
    );
    let (s, body) = get_as(world, &member, &kept).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"text": "my half-written words"}));
    // The box of a direct message and of a channel are one thing to the client.
    let (s, body) = get_as(
        world,
        &member,
        &format!("/v1/drafts/kept?contextKind=DM_COMPOSE&contextId={room}"),
    )
    .await;
    assert_eq!(
        (s, body),
        (StatusCode::OK, json!({"text": "my half-written words"}))
    );
    // Nobody else learns anything, not even that a draft exists.
    let (s, _) = get_as(world, &stranger, &kept).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = get_as(
        world,
        &member,
        &format!(
            "/v1/drafts/kept?contextKind=CHANNEL_COMPOSE&contextId={}",
            Uuid::new_v4()
        ),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = get_as(
        world,
        &member,
        &format!("/v1/drafts/kept?contextKind=NOPE&contextId={room}"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // A draft whose session ended (sent or discarded) is not kept.
    let id = saved["id"].as_str().unwrap();
    let (s, _, _) = call(
        &world.app,
        "DELETE",
        &format!("/v1/drafts/{id}"),
        Some(&member),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = get_as(world, &member, &kept).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
}
