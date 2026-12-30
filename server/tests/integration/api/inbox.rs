//! Inbox delivery, watching and what the Inbox hides.

use super::access::grant_user;
use super::{
    World, call, channel, get_as, make_ticket, new_project, post_as, send, user_id_of,
    viewer_cookie, workspace,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) async fn attention_now(workspace_id: Uuid, world: &World) {
    let mut registry = penfii_core::consumers::registry(None, None);
    registry.workspace = Some(workspace_id);
    registry.backoff_base_secs = 0;
    registry.max_backoff_secs = 0;
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
}

pub(super) async fn member(world: &World, workspace_id: Uuid, tag: &str) -> (Uuid, String) {
    let email = format!("{tag}-{}@penfii.test", Uuid::new_v4());
    let cookie = viewer_cookie(world, workspace_id, &email).await;
    (user_id_of(world, &email).await, cookie)
}

/// A Markdown body that mentions `user` and then says `text`.
pub(super) fn mention_doc(user: Uuid, text: &str) -> Value {
    json!(format!("[@](penfii:user/{user}){text}"))
}

pub(super) async fn send_doc(
    world: &World,
    cookie: &str,
    conversation: Uuid,
    body: Value,
    root: Option<Uuid>,
    reply: Option<Uuid>,
) -> Value {
    let (s, v, _) = call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{conversation}/messages"),
        Some(cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"bodyMd":body,"threadRootId":root,"replyToId":reply})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v
}

pub(super) async fn inbox(world: &World, cookie: &str, workspace_id: Uuid, query: &str) -> Value {
    let (s, v) = get_as(
        world,
        cookie,
        &format!("/v1/workspaces/{workspace_id}/inbox{query}"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

/// The `thread.reply` items a person has. They are `replies` now; `watching` is no longer a type.
async fn thread_replies(world: &World, cookie: &str, workspace_id: Uuid) -> Vec<String> {
    kinds(&inbox(world, cookie, workspace_id, "").await)
        .into_iter()
        .filter(|k| k == "thread.reply")
        .collect()
}

pub(super) fn kinds(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["kind"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn inbox_reaches_the_right_people_once_for_messages_and_threads(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-ib-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (n_id, n) = member(world, ws, "n").await;
    let o = world.owner_cookie.clone();
    let general = channel(world, ws, "general", "PUBLIC").await;
    for cookie in [&m, &n] {
        let (s, v, _) = call(
            &world.app,
            "POST",
            &format!("/v1/channels/{general}/join"),
            Some(cookie),
            None,
            None,
        )
        .await;
        assert!(s.is_success(), "{v}");
    }

    // A mention reaches the person, not the author.
    let first = send_doc(
        world,
        &o,
        general,
        mention_doc(m_id, " 확인 부탁"),
        None,
        None,
    )
    .await;
    attention_now(ws, world).await;
    let page = inbox(world, &m, ws, "").await;
    assert_eq!(kinds(&page), vec!["mention.user"], "{page}");
    assert_eq!(page["unreadCount"], 1);
    assert_eq!(page["items"][0]["subject"]["kind"], "MESSAGE");
    assert!(
        page["items"][0]["subject"]["title"]
            .as_str()
            .unwrap()
            .contains("확인 부탁")
    );
    assert_eq!(page["items"][0]["actor"]["name"], "Owner");
    assert_eq!(
        kinds(&inbox(world, &o, ws, "").await),
        Vec::<String>::new(),
        "no notice of your own action"
    );
    assert!(kinds(&inbox(world, &n, ws, "").await).is_empty());

    // Handling the same event again changes nothing.
    sqlx::query("UPDATE penfii.consumer_receipts r SET state='PENDING' FROM penfii.domain_events e WHERE e.event_id=r.event_id AND e.workspace_id=$1").bind(ws).execute(&world.pool).await.unwrap();
    attention_now(ws, world).await;
    assert_eq!(
        inbox(world, &m, ws, "").await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // A reply reaches the author of what was answered; a reply that also mentions is one item,
    // and the mention is the stronger reason.
    let first_id: Uuid = first["id"].as_str().unwrap().parse().unwrap();
    let answer = send_doc(
        world,
        &m,
        general,
        json!("답변"),
        Some(first_id),
        Some(first_id),
    )
    .await;
    let answer_id: Uuid = answer["id"].as_str().unwrap().parse().unwrap();
    send_doc(
        world,
        &n,
        general,
        mention_doc(m_id, " 같이 봐요"),
        Some(first_id),
        Some(answer_id),
    )
    .await;
    attention_now(ws, world).await;
    let mut replies = kinds(&inbox(world, &o, ws, "?filter=replies").await);
    replies.sort();
    assert_eq!(
        replies,
        vec!["reply.direct", "thread.reply"],
        "O answered directly, then follows the thread"
    );
    let mine = inbox(world, &m, ws, "").await;
    assert_eq!(kinds(&mine), vec!["mention.user", "mention.user"], "{mine}");

    // An edit that adds a mention notifies the new person once, however often it is saved.
    let (s, edited, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/messages/{first_id}"),
        Some(&o),
        Some("p62-ib-edit-1"),
        Some(json!({"expectedVersion":1,"bodyMd":mention_doc(n_id," + n")})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{edited}");
    attention_now(ws, world).await;
    assert_eq!(
        kinds(&inbox(world, &n, ws, "?filter=mentions").await),
        vec!["mention.user"]
    );
    let (s, _, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/messages/{first_id}"),
        Some(&o),
        Some("p62-ib-edit-2"),
        Some(json!({"expectedVersion":2,"bodyMd":mention_doc(n_id," + n again")})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    attention_now(ws, world).await;
    assert_eq!(
        inbox(world, &n, ws, "?filter=mentions").await["items"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "once per message and person"
    );

    // Threads: taking part follows the thread; an explicit unwatch is never undone by activity.
    let root = send_doc(world, &o, general, json!("스레드 시작"), None, None).await;
    let root_id: Uuid = root["id"].as_str().unwrap().parse().unwrap();
    send_doc(world, &m, general, json!("m 답글"), Some(root_id), None).await;
    attention_now(ws, world).await;
    send_doc(world, &n, general, json!("n 답글"), Some(root_id), None).await;
    attention_now(ws, world).await;
    let watch_page = thread_replies(world, &o, ws).await;
    assert_eq!(
        watch_page,
        vec!["thread.reply", "thread.reply", "thread.reply"],
        "the starter follows both of their threads: {watch_page:?}"
    );
    assert_eq!(
        thread_replies(world, &m, ws).await,
        vec!["thread.reply"],
        "m follows after replying, hears n only"
    );
    let (s, v) = {
        let (s, v, _) = call(
            &world.app,
            "DELETE",
            &format!("/v1/messages/{root_id}/subscription"),
            Some(&m),
            None,
            None,
        )
        .await;
        (s, v)
    };
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["watching"], false);
    send_doc(world, &m, general, json!("m 또 답글"), Some(root_id), None).await;
    send_doc(world, &n, general, json!("n 또 답글"), Some(root_id), None).await;
    attention_now(ws, world).await;
    let (_, status) = get_as(world, &m, &format!("/v1/messages/{root_id}/subscription")).await;
    assert_eq!(
        status["mode"], "OPT_OUT",
        "later replies do not undo the refusal: {status}"
    );
    assert_eq!(
        thread_replies(world, &m, ws).await.len(),
        1,
        "nothing new after unwatching"
    );

    // Mute: it does not hold back a thread the person is in (that is addressed to them), and a direct mention arrives too.
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/channels/{general}/mute"),
        Some(&o),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let before = thread_replies(world, &o, ws).await.len();
    send_doc(
        world,
        &n,
        general,
        json!("muted reply"),
        Some(root_id),
        None,
    )
    .await;
    send_doc(
        world,
        &n,
        general,
        mention_doc(
            Uuid::parse_str(&world.owner_id.to_string()).unwrap(),
            " 직접 멘션",
        ),
        None,
        None,
    )
    .await;
    attention_now(ws, world).await;
    assert_eq!(thread_replies(world, &o, ws).await.len(), before + 1);
    assert_eq!(
        kinds(&inbox(world, &o, ws, "?filter=mentions").await),
        vec!["mention.user"]
    );

    // Level DIRECT_ONLY keeps the direct kinds, and a thread reply to someone in the thread is one.
    let (s, p, _) = call(&world.app, "PUT", "/v1/me/notification-preferences", Some(&n), None,
        Some(json!({"level":"DIRECT_ONLY","dnd":{"enabled":false,"schedule":null,"snoozeUntil":null},"external":{},"expectedVersion":0}))).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    let n_before = thread_replies(world, &n, ws).await.len();
    send_doc(world, &o, general, json!("o again"), Some(root_id), None).await;
    attention_now(ws, world).await;
    assert_eq!(thread_replies(world, &n, ws).await.len(), n_before + 1);
    let (s, stale, _) = call(&world.app, "PUT", "/v1/me/notification-preferences", Some(&n), None,
        Some(json!({"level":"ALL","dnd":{"enabled":false,"schedule":null,"snoozeUntil":null},"external":{},"expectedVersion":0}))).await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn inbox_items_can_be_read_snoozed_and_archived_and_hide_what_you_may_no_longer_see(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-ib2-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (x_id, outsider) = member(world, ws, "x").await;
    let o = world.owner_cookie.clone();
    let (project_id, workflow) = new_project(world, ws, "Inbox tickets").await;
    grant_user(world, &project_id, x_id, "VIEWER").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    let done = workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Assignment reaches the assignee (not the author) and is independent of Watch.
    let (s, a) = make_ticket(
        world,
        &project_id,
        "p62ib-a",
        json!({"title":"Task A","assigneeId":m_id}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    let (_, b) = make_ticket(
        world,
        &project_id,
        "p62ib-b",
        json!({"title":"Task B","assigneeId":m_id}),
    )
    .await;
    let (a_id, b_id) = (
        a["id"].as_str().unwrap().to_owned(),
        b["id"].as_str().unwrap().to_owned(),
    );
    attention_now(ws, world).await;
    let page = inbox(world, &m, ws, "?filter=assignments").await;
    assert_eq!(
        kinds(&page),
        vec!["ticket.assigned", "ticket.assigned"],
        "{page}"
    );
    assert!(kinds(&inbox(world, &o, ws, "").await).is_empty());
    // The assignee now follows both Tickets.
    let (_, st) = get_as(world, &m, &format!("/v1/tickets/{a_id}/subscription")).await;
    assert_eq!(st["watching"], true, "{st}");

    // B waits for A. Finishing A frees B for its assignee; comments, State and field changes reach followers.
    let (s, _) = post_as(
        world,
        &o,
        &format!("/v1/tickets/{b_id}/dependencies"),
        "p62ib-dep",
        json!({"predecessorId":a_id}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    // A third person chooses to follow A.
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/tickets/{a_id}/subscription"),
        Some(&outsider),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, c, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{a_id}/comments"),
        Some(&o),
        None,
        Some(json!({"bodyMd": "진행 상황 공유"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{c}");
    let (s, e, _) = call(
        &world.app,
        "PATCH",
        &format!("/v1/tickets/{a_id}"),
        Some(&o),
        Some("p62ib-edit"),
        Some(json!({"expectedRevision":1,"priority":"URGENT"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{e}");
    let (s, mv, _) = call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{a_id}/commands/move"),
        Some(&o),
        Some("p62ib-done"),
        Some(json!({"expectedRevision":2,"statusId":done})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{mv}");
    attention_now(ws, world).await;
    let all = kinds(&inbox(world, &m, ws, "").await);
    for expected in [
        "ticket.commented",
        "ticket.field_changed",
        "dependency.released",
    ] {
        assert!(all.contains(&expected.to_owned()), "{expected} in {all:?}");
    }
    // Every Ticket item names the Project, whatever kind of notification it is (a comment does not
    // record it when it is made); a link without it opens nothing.
    for person in [&m, &outsider] {
        let page = inbox(world, person, ws, "").await;
        for item in page["items"].as_array().unwrap() {
            if item["link"]["type"] == "ticket" {
                assert_eq!(item["link"]["projectId"], json!(project_id), "{item}");
            }
        }
    }
    // One reason per person per event: finishing A frees B for its assignee (the stronger reason).
    assert!(
        !all.contains(&"ticket.status_changed".to_owned()),
        "{all:?}"
    );
    let follower = kinds(&inbox(world, &outsider, ws, "").await);
    for expected in [
        "ticket.commented",
        "ticket.field_changed",
        "ticket.status_changed",
    ] {
        assert!(
            follower.contains(&expected.to_owned()),
            "{expected} in {follower:?}"
        );
    }
    assert!(
        !follower.contains(&"dependency.released".to_owned()),
        "{follower:?}"
    );
    // The author followed what they created, but they made every change themselves.
    assert!(kinds(&inbox(world, &o, ws, "").await).is_empty());
    // The commenter follows the Ticket.
    let (_, st) = get_as(world, &o, &format!("/v1/tickets/{a_id}/subscription")).await;
    assert_eq!(st["watching"], true);

    // A Sprint start reaches the Project's followers.
    let (s, _) = {
        let (s, v, _) = call(
            &world.app,
            "PUT",
            &format!("/v1/projects/{project_id}/subscription"),
            Some(&m),
            None,
            None,
        )
        .await;
        (s, v)
    };
    assert_eq!(s, StatusCode::OK);
    let (s, sprint) = post_as(
        world,
        &o,
        &format!("/v1/projects/{project_id}/sprints"),
        "p62ib-sp",
        json!({"name":"Sprint X","startsOn":"2026-11-02","endsOn":"2026-11-13"}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{sprint}");
    let sprint_id = sprint["id"].as_str().unwrap();
    let (s, v) = post_as(
        world,
        &o,
        &format!("/v1/sprints/{sprint_id}/commands/start"),
        "p62ib-sp-start",
        json!({"expectedVersion":1}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    attention_now(ws, world).await;
    assert!(
        kinds(&inbox(world, &m, ws, "?filter=watching").await)
            .contains(&"sprint.started".to_owned())
    );

    // Commands: read, unread, snooze, archive; stale versions are refused.
    let page = inbox(world, &m, ws, "").await;
    let item = page["items"][0].clone();
    let (id, version) = (
        item["id"].as_str().unwrap().to_owned(),
        item["version"].as_i64().unwrap(),
    );
    let unread_before = page["unreadCount"].as_i64().unwrap();
    let (s, r, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/read"),
        Some(&m),
        None,
        Some(json!({"expectedVersion":version})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["state"], "READ");
    let (s, stale, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/read"),
        Some(&m),
        None,
        Some(json!({"expectedVersion":version})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
    assert_eq!(
        inbox(world, &m, ws, "").await["unreadCount"]
            .as_i64()
            .unwrap(),
        unread_before - 1
    );
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/read"),
        Some(&outsider),
        None,
        Some(json!({"expectedVersion":version + 1})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "someone else's item");
    let until = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let (s, sn, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/snooze"),
        Some(&m),
        None,
        Some(json!({"expectedVersion":version + 1,"until":until})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{sn}");
    let listed: Vec<String> = inbox(world, &m, ws, "").await["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap().to_owned())
        .collect();
    assert!(!listed.contains(&id), "snoozed items wait");
    sqlx::query(
        "UPDATE penfii.inbox_items SET snoozed_until=now()-interval '1 minute' WHERE id=$1",
    )
    .bind(Uuid::parse_str(&id).unwrap())
    .execute(&world.pool)
    .await
    .unwrap();
    let back = inbox(world, &m, ws, "").await;
    let returned = back["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == id.as_str())
        .unwrap()
        .clone();
    assert_eq!(returned["state"], "UNREAD", "back as unread");
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/archive"),
        Some(&m),
        None,
        Some(json!({"expectedVersion":returned["version"]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert!(
        !inbox(world, &m, ws, "").await["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == id.as_str())
    );
    let (s, all_read, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/inbox/commands/read-all"),
        Some(&m),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{all_read}");
    assert_eq!(inbox(world, &m, ws, "").await["unreadCount"], 0);

    // Access lost: the Ticket moves into a private channel the assignee is not in. The item
    // disappears from the list and the count, and nothing about the Ticket is shown.
    let before = inbox(world, &m, ws, "").await["items"]
        .as_array()
        .unwrap()
        .len();
    let (s, pc, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&o),
        None,
        Some(json!({"name":"locked","visibility":"PRIVATE","teamId":null,"projectId":project_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{pc}");
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(Uuid::parse_str(&b_id).unwrap())
        .bind(Uuid::parse_str(pc["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let after = inbox(world, &m, ws, "").await;
    assert!(after["items"].as_array().unwrap().len() < before, "{after}");
    assert!(
        !after.to_string().contains("Task B"),
        "no title of what cannot be opened: {after}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn watching_a_ticket_is_chosen_remembered_and_shown_in_my_work(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-wt-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let o = world.owner_cookie.clone();
    let (project_id, _) = new_project(world, ws, "Watching").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    let (_, t) = make_ticket(
        world,
        &project_id,
        "p62wt-1",
        json!({"title":"Someone elses"}),
    )
    .await;
    let (_, mine) = make_ticket(
        world,
        &project_id,
        "p62wt-2",
        json!({"title":"Mine","assigneeId":m_id}),
    )
    .await;
    let id = t["id"].as_str().unwrap();
    let _ = mine;
    attention_now(ws, world).await;
    // Not following yet; My Work's 관찰 lens lists what the viewer follows (here the assigned one).
    let (_, st) = get_as(world, &m, &format!("/v1/tickets/{id}/subscription")).await;
    assert_eq!(st["watching"], false);
    let (_, work) = get_as(
        world,
        &m,
        &format!("/v1/workspaces/{ws}/work?scope=WORKSPACE&lens=WATCHING"),
    )
    .await;
    assert_eq!(work["tickets"].as_array().unwrap().len(), 1, "{work}");
    assert_eq!(work["tickets"][0]["watching"], true);
    // Choosing to follow adds it; the flag is on every Ticket in the dataset.
    let (s, v, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/tickets/{id}/subscription"),
        Some(&m),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["mode"], "EXPLICIT");
    let (_, work) = get_as(
        world,
        &m,
        &format!("/v1/workspaces/{ws}/work?scope=WORKSPACE&lens=WATCHING"),
    )
    .await;
    assert_eq!(work["tickets"].as_array().unwrap().len(), 2);
    let (_, all) = get_as(
        world,
        &m,
        &format!("/v1/workspaces/{ws}/work?scope=WORKSPACE&lens=ALL"),
    )
    .await;
    assert!(
        all["tickets"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["watching"].is_boolean())
    );
    // Favorite adds no Watch, unwatch keeps Later: they are separate lists.
    let (_, list) = get_as(
        world,
        &m,
        &format!("/v1/workspaces/{ws}/subscriptions?kind=TICKET"),
    )
    .await;
    assert_eq!(list["items"].as_array().unwrap().len(), 2, "{list}");
    // Refusing is remembered through later activity by the same person.
    call(
        &world.app,
        "DELETE",
        &format!("/v1/tickets/{id}/subscription"),
        Some(&m),
        None,
        None,
    )
    .await;
    call(
        &world.app,
        "POST",
        &format!("/v1/tickets/{id}/comments"),
        Some(&m),
        None,
        Some(json!({"bodyMd": "나도 한마디"})),
    )
    .await;
    attention_now(ws, world).await;
    let (_, st) = get_as(world, &m, &format!("/v1/tickets/{id}/subscription")).await;
    assert_eq!(st["mode"], "OPT_OUT", "{st}");
    // A Ticket nobody may open cannot be followed, and says not found.
    let (s, pc, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&o),
        None,
        Some(json!({"name":"hush","visibility":"PRIVATE","teamId":null,"projectId":project_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{pc}");
    let (_, secret) = make_ticket(
        world,
        &project_id,
        "p62wt-3",
        json!({"title":"Secret","channelId":pc["id"]}),
    )
    .await;
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!(
            "/v1/tickets/{}/subscription",
            secret["id"].as_str().unwrap()
        ),
        Some(&m),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // The migration back-fills only the creator and the current assignee, and is safe to run again.
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.subscriptions")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    penfii_core::apply_migrations(&world.pool).await.unwrap();
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.subscriptions")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert!(after >= before);
    let (_, st) = get_as(world, &m, &format!("/v1/tickets/{id}/subscription")).await;
    assert_eq!(
        st["mode"], "OPT_OUT",
        "a refusal survives the migration: {st}"
    );
}

// ---- Audit follow-ups: freed Tickets, dead deliveries, Teams from the seed, the index prefix -------

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn dependency_released_is_about_the_freed_ticket_and_asks_whether_that_ticket_can_be_seen(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("p62-dep-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (v_id, v) = member(world, ws, "v").await;
    let o = world.owner_cookie.clone();
    let (project_id, workflow) = new_project(world, ws, "Freed").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    grant_user(world, &project_id, v_id, "VIEWER").await;
    let done = workflow["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["category"] == "DONE")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // A blocks B, and C blocks D. B is assigned to m and followed by v; D is assigned to m.
    let mut ids = Vec::new();
    for (key, title, assignee) in [
        ("a", "Task A", None),
        ("b", "Task B", Some(m_id)),
        ("c", "Task C", None),
        ("d", "Task D", Some(m_id)),
    ] {
        let mut body = json!({"title": title});
        if let Some(assignee) = assignee {
            body["assigneeId"] = json!(assignee);
        }
        let (s, t) = make_ticket(world, &project_id, &format!("p62dep-{key}"), body).await;
        assert_eq!(s, StatusCode::CREATED, "{t}");
        ids.push(t["id"].as_str().unwrap().to_owned());
    }
    let (a_id, b_id, c_id, d_id) = (
        ids[0].clone(),
        ids[1].clone(),
        ids[2].clone(),
        ids[3].clone(),
    );
    for (succ, pred, key) in [(&b_id, &a_id, "p62dep-ab"), (&d_id, &c_id, "p62dep-cd")] {
        let (s, r) = post_as(
            world,
            &o,
            &format!("/v1/tickets/{succ}/dependencies"),
            key,
            json!({"predecessorId":pred}),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
    }
    let (s, _, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/tickets/{b_id}/subscription"),
        Some(&v),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let _ = v_id;
    attention_now(ws, world).await;

    // B moves into a private channel that v belongs to and m does not.
    let (s, pc, _) = call(&world.app, "POST", &format!("/v1/workspaces/{ws}/channels"), Some(&o), None,
        Some(json!({"name":"freed-locked","visibility":"PRIVATE","teamId":null,"projectId":project_id}))).await;
    assert_eq!(s, StatusCode::CREATED, "{pc}");
    let channel = Uuid::parse_str(pc["id"].as_str().unwrap()).unwrap();
    sqlx::query(
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
    )
    .bind(channel)
    .bind(v_id)
    .execute(&world.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(Uuid::parse_str(&b_id).unwrap())
        .bind(channel)
        .execute(&world.pool)
        .await
        .unwrap();

    for (pred, key) in [(&a_id, "p62dep-a-done"), (&c_id, "p62dep-c-done")] {
        let (s, mv, _) = call(
            &world.app,
            "POST",
            &format!("/v1/tickets/{pred}/commands/move"),
            Some(&o),
            Some(key),
            Some(json!({"expectedRevision":1,"statusId":done})),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{mv}");
    }
    attention_now(ws, world).await;

    // The item is about the freed Ticket: the follower who can open B gets it, with B as its subject and link.
    let page = inbox(world, &v, ws, "").await;
    let released: Vec<&Value> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["kind"] == "dependency.released")
        .collect();
    assert_eq!(released.len(), 1, "{page}");
    assert_eq!(released[0]["subject"]["kind"], "TICKET");
    assert_eq!(released[0]["subject"]["id"], b_id.as_str());
    assert!(
        released[0]["subject"]["title"]
            .as_str()
            .unwrap()
            .contains("Task B")
    );
    assert_eq!(released[0]["link"]["ticketId"], b_id.as_str());
    // m can open A but not B: nothing is delivered for B and nothing of B shows, while D (open to m) arrives.
    let page = inbox(world, &m, ws, "").await;
    let mine: Vec<&Value> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["kind"] == "dependency.released")
        .collect();
    assert_eq!(mine.len(), 1, "only D: {page}");
    assert_eq!(mine[0]["subject"]["id"], d_id.as_str());
    let held: i64 = sqlx::query_scalar("SELECT count(*) FROM penfii.inbox_items WHERE recipient_id=$1 AND notification_kind='dependency.released'").bind(m_id).fetch_one(&world.pool).await.unwrap();
    assert_eq!(held, 1, "no item was stored for the Ticket m cannot open");

    // The item also names the finished predecessor, which v is told only while v may read it (PFI-306).
    assert_eq!(released[0]["params"]["predecessorId"], a_id.as_str());
    let (s, other, _) = call(&world.app, "POST", &format!("/v1/workspaces/{ws}/channels"), Some(&o), None,
        Some(json!({"name":"freed-hidden","visibility":"PRIVATE","teamId":null,"projectId":project_id}))).await;
    assert_eq!(s, StatusCode::CREATED, "{other}");
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(Uuid::parse_str(&a_id).unwrap())
        .bind(Uuid::parse_str(other["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let page = inbox(world, &v, ws, "").await;
    assert!(page.to_string().contains("dependency.released"), "{page}");
    assert!(!page.to_string().contains(&a_id), "{page}");
}

async fn inbox_command(
    world: &World,
    cookie: &str,
    item: &Value,
    command: &str,
    body: Value,
) -> (StatusCode, Value) {
    let id = item["id"].as_str().unwrap();
    let (s, v, _) = call(
        &world.app,
        "POST",
        &format!("/v1/inbox/{id}/commands/{command}"),
        Some(cookie),
        None,
        Some(body),
    )
    .await;
    (s, v)
}

fn ids(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap().to_owned())
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_archive_is_a_view_ordered_by_when_items_were_archived_and_snoozed_items_are_optional(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("fea2-ar-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (_, other) = member(world, ws, "x").await;
    let (project_id, _) = new_project(world, ws, "Archive tickets").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    for n in 0..3 {
        let (s, t) = make_ticket(
            world,
            &project_id,
            &format!("fea2-t{n}"),
            json!({"title": format!("Task {n}"), "assigneeId": m_id}),
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "{t}");
    }
    attention_now(ws, world).await;
    let page = inbox(world, &m, ws, "").await;
    let items = page["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 3, "{page}");
    // Newest first: items[0] is the newest. Archive the oldest first, then the newest.
    let (oldest, middle, newest) = (&items[2], &items[1], &items[0]);

    let (s, a1) = inbox_command(
        world,
        &m,
        oldest,
        "archive",
        json!({"expectedVersion": oldest["version"]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{a1}");
    assert!(a1["archivedAt"].is_string(), "archive records when: {a1}");
    let (s, a2) = inbox_command(
        world,
        &m,
        newest,
        "archive",
        json!({"expectedVersion": newest["version"]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{a2}");

    // The Inbox no longer lists them, the archive does, last archived first (not by creation).
    let inbox_ids = ids(&inbox(world, &m, ws, "").await);
    assert_eq!(inbox_ids, vec![middle["id"].as_str().unwrap().to_owned()]);
    let archive = inbox(world, &m, ws, "?view=archived").await;
    assert_eq!(
        ids(&archive),
        vec![
            newest["id"].as_str().unwrap().to_owned(),
            oldest["id"].as_str().unwrap().to_owned()
        ],
        "{archive}"
    );
    assert!(archive["items"][0]["archivedAt"].is_string());
    assert_eq!(archive["items"][0]["state"], "ARCHIVED");
    // Read and snooze options do not apply in the archive.
    let archive_unread = inbox(
        world,
        &m,
        ws,
        "?view=archived&state=unread&includeSnoozed=true",
    )
    .await;
    assert_eq!(ids(&archive_unread).len(), 2);
    // Archive paging follows the same order with a stable cursor.
    let p1 = inbox(world, &m, ws, "?view=archived&limit=1").await;
    assert_eq!(ids(&p1), vec![newest["id"].as_str().unwrap().to_owned()]);
    let cursor = p1["nextCursor"].as_str().expect("more").to_owned();
    let p2 = inbox(
        world,
        &m,
        ws,
        &format!("?view=archived&limit=1&cursor={cursor}"),
    )
    .await;
    assert_eq!(ids(&p2), vec![oldest["id"].as_str().unwrap().to_owned()]);
    // Someone else's archive is empty; an unknown view is refused.
    assert!(ids(&inbox(world, &other, ws, "?view=archived").await).is_empty());
    let (s, _) = get_as(world, &m, &format!("/v1/workspaces/{ws}/inbox?view=trash")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // An archived item is not snoozed (it comes back by hand).
    let (s, refused) = inbox_command(
        world,
        &m,
        &archive["items"][0],
        "snooze",
        json!({"expectedVersion": archive["items"][0]["version"], "until": (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339()}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{refused}");

    // Unarchive puts it back in the Inbox as READ and clears archivedAt.
    let (s, back) = inbox_command(
        world,
        &m,
        &archive["items"][0],
        "unarchive",
        json!({"expectedVersion": archive["items"][0]["version"]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{back}");
    assert_eq!(back["state"], "READ");
    assert!(back["archivedAt"].is_null());
    assert_eq!(ids(&inbox(world, &m, ws, "").await).len(), 2);
    assert_eq!(ids(&inbox(world, &m, ws, "?view=archived").await).len(), 1);

    // A row archived before the column existed is listed by creation time and reports it.
    sqlx::query("UPDATE penfii.inbox_items SET archived_at=NULL WHERE id=$1")
        .bind(Uuid::parse_str(oldest["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let legacy = inbox(world, &m, ws, "?view=archived").await;
    assert_eq!(
        legacy["items"][0]["archivedAt"],
        legacy["items"][0]["createdAt"]
    );

    // Snoozed items are left out unless asked for; the unread count never counts them.
    let (s, sn) = inbox_command(
        world,
        &m,
        middle,
        "snooze",
        json!({"expectedVersion": middle["version"], "until": (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339()}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{sn}");
    let hidden = inbox(world, &m, ws, "").await;
    assert!(!ids(&hidden).contains(&middle["id"].as_str().unwrap().to_owned()));
    let shown = inbox(world, &m, ws, "?includeSnoozed=true").await;
    let snoozed = shown["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == middle["id"])
        .expect("snoozed item listed on request");
    assert!(snoozed["snoozedUntil"].is_string());
    assert_eq!(hidden["unreadCount"], shown["unreadCount"]);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn several_types_are_one_union_and_a_type_names_its_kinds(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("fea2-ty-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (project_id, _) = new_project(world, ws, "Type tickets").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    let (s, t) = make_ticket(
        world,
        &project_id,
        "fea2-ty-a",
        json!({"title":"Assigned","assigneeId":m_id}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{t}");
    attention_now(ws, world).await;
    let all = kinds(&inbox(world, &m, ws, "").await);
    assert_eq!(all, vec!["ticket.assigned"]);
    // OR: the union holds the item once; a type without it holds nothing; `all` and nothing are alike.
    assert_eq!(
        kinds(&inbox(world, &m, ws, "?filter=mentions,assignments").await),
        all
    );
    assert_eq!(
        kinds(&inbox(world, &m, ws, "?filter=assignments,assignments").await),
        all
    );
    assert!(kinds(&inbox(world, &m, ws, "?filter=mentions,replies").await).is_empty());
    assert_eq!(kinds(&inbox(world, &m, ws, "?filter=all").await), all);
    assert_eq!(kinds(&inbox(world, &m, ws, "?filter=").await), all);
    // AND with unread.
    assert_eq!(
        kinds(&inbox(world, &m, ws, "?filter=assignments&state=unread").await),
        all
    );
    // An unknown type is refused.
    let (s, _) = get_as(
        world,
        &m,
        &format!("/v1/workspaces/{ws}/inbox?filter=mentions,bogus"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // The kinds each type names are fixed by the code, thread.reply only under replies.
    let kinds_of = |f: &str| penfii_core::inbox::kinds_for_filter(f).unwrap().unwrap();
    assert_eq!(kinds_of("replies"), vec!["reply.direct", "thread.reply"]);
    assert!(!kinds_of("watching").contains(&"thread.reply"));
    assert!(
        kinds_of("mentions,replies,assignments,reminders,invitations")
            .iter()
            .all(|k| *k != "dependency.released")
    );
    assert!(penfii_core::inbox::kinds_for_filter("").unwrap().is_none());
}

/// CONTRACT 2.2 and 5.4 in chat: a Markdown person link notifies in a DM as in a Channel, only someone who can
/// read the conversation, and nothing that only looks like a mention (plain `@name`, a link inside code) does;
/// an autolink to a person is refused rather than stored as text that looks like a mention.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn chat_mentions_notify_in_dms_only_readers_and_only_real_person_links(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("qa-chat-mention-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m").await;
    let (n_id, n) = member(world, ws, "n").await;
    let o = world.owner_cookie.clone();

    // A DM: the other person is mentioned and told.
    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&o),
        None,
        Some(json!({"userIds": [world.owner_id, m_id]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    send_doc(world, &o, dm, mention_doc(m_id, " in the DM"), None, None).await;

    // A private Channel n is not in: the mention is stored, but n is not told about what n cannot read.
    let private = channel(world, ws, "qa-chat-mention-private", "PRIVATE").await;
    let hidden = send_doc(world, &o, private, mention_doc(n_id, " secret"), None, None).await;
    assert_eq!(
        hidden["bodyMd"],
        format!("[@](penfii:user/{n_id}) secret"),
        "{hidden}"
    );

    // Things that look like mentions but are text: plain @name, and a person link inside code.
    let general = channel(world, ws, "general", "PUBLIC").await;
    for cookie in [&m, &n] {
        let (s, v, _) = call(
            &world.app,
            "POST",
            &format!("/v1/channels/{general}/join"),
            Some(cookie),
            None,
            None,
        )
        .await;
        assert!(s.is_success(), "{v}");
    }
    let literal = format!("@n and `[@](penfii:user/{n_id})`\n\n```\n[@](penfii:user/{n_id})\n```");
    let stored = send_doc(world, &o, general, json!(literal), None, None).await;
    assert_eq!(
        stored["bodyMd"], literal,
        "code and plain text are stored as sent"
    );
    // An autolink is not a mention form and is refused (M18 F4), so nothing is stored.
    let (s, refused, _) = call(
        &world.app,
        "POST",
        &format!("/v1/conversations/{general}/messages"),
        Some(&o),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"bodyMd": format!("hi <penfii:user/{n_id}>")})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "reference_invalid");

    attention_now(ws, world).await;
    let mine = inbox(world, &m, ws, "").await;
    assert_eq!(kinds(&mine), vec!["mention.user"], "{mine}");
    assert_eq!(mine["items"][0]["subject"]["kind"], "MESSAGE");
    let theirs = inbox(world, &n, ws, "").await;
    assert!(
        !kinds(&theirs).iter().any(|kind| kind == "mention.user"),
        "{theirs}"
    );
}

/// Reads the conversation (or the thread under `root`) as `cookie` through `seq`.
pub(super) async fn read_through(world: &World, cookie: &str, path: &str, seq: i64) -> Value {
    let (s, state, _) = call(&world.app, "GET", path, Some(cookie), None, None).await;
    assert_eq!(s, StatusCode::OK, "{state}");
    let (s, v, _) = call(
        &world.app,
        "POST",
        path,
        Some(cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"generation": state["generation"], "readThroughSeq": seq, "scope": "auto", "observed": true})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

/// The unread items of a person, as (kind, subject message id).
async fn unread_items(world: &World, cookie: &str, ws: Uuid) -> Vec<(String, String)> {
    inbox(world, cookie, ws, "?state=unread").await["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["kind"].as_str().unwrap().to_owned(),
                i["subject"]["id"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

/// M48: reading a DM or a thread reads the "new message" items of what was read, and nothing
/// after it; a mention stays until it is opened.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn reading_a_dm_or_a_thread_reads_its_new_message_items_and_keeps_mentions(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("m48-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "m48").await;
    let o = world.owner_cookie.clone();
    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&o),
        None,
        Some(json!({"userIds": [world.owner_id, m_id]})),
    )
    .await;
    assert!(s.is_success(), "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    let first = send_doc(world, &o, dm, json!("one"), None, None).await;
    let mention = send_doc(world, &o, dm, mention_doc(m_id, " two"), None, None).await;
    let third = send_doc(world, &o, dm, json!("three"), None, None).await;
    let last = send_doc(world, &o, dm, json!("four"), None, None).await;
    attention_now(ws, world).await;
    let before = unread_items(world, &m, ws).await;
    // The message that mentions the member is a mention, not also a new-message item.
    assert_eq!(
        before.len(),
        4,
        "three dm.message items and one mention: {before:?}"
    );

    // Read through the third message: its items and those before it go, the mention and the fourth stay.
    let read = read_through(
        world,
        &m,
        &format!("/v1/conversations/{dm}/read"),
        third["streamSeq"].as_i64().unwrap(),
    )
    .await;
    assert_eq!(read["readThroughSeq"], third["streamSeq"]);
    let after = unread_items(world, &m, ws).await;
    let id = |v: &Value| v["id"].as_str().unwrap().to_owned();
    assert!(
        !after.contains(&("dm.message".into(), id(&first))),
        "{after:?}"
    );
    assert!(
        !after.contains(&("dm.message".into(), id(&third))),
        "{after:?}"
    );
    assert!(
        after.contains(&("mention.user".into(), id(&mention))),
        "{after:?}"
    );
    assert!(
        after.contains(&("dm.message".into(), id(&last))),
        "{after:?}"
    );
    assert_eq!(after.len(), 2, "{after:?}");

    // A thread the member started: replies there are read with the thread, not with the channel.
    let general = channel(world, ws, "m48-general", "PUBLIC").await;
    let (s, v, _) = call(
        &world.app,
        "POST",
        &format!("/v1/channels/{general}/join"),
        Some(&m),
        None,
        None,
    )
    .await;
    assert!(s.is_success(), "{v}");
    let root = send_doc(world, &m, general, json!("root"), None, None).await;
    let root_id: Uuid = id(&root).parse().unwrap();
    let reply = send_doc(world, &o, general, json!("reply"), Some(root_id), None).await;
    attention_now(ws, world).await;
    let with_reply = unread_items(world, &m, ws).await;
    assert!(
        with_reply.contains(&("thread.reply".into(), id(&reply))),
        "{with_reply:?}"
    );
    read_through(
        world,
        &m,
        &format!("/v1/conversations/{general}/read"),
        reply["streamSeq"].as_i64().unwrap(),
    )
    .await;
    assert!(
        unread_items(world, &m, ws)
            .await
            .contains(&("thread.reply".into(), id(&reply))),
        "reading the channel does not read the thread"
    );
    read_through(
        world,
        &m,
        &format!("/v1/threads/{root_id}/read"),
        reply["streamSeq"].as_i64().unwrap(),
    )
    .await;
    let end = unread_items(world, &m, ws).await;
    assert!(
        !end.contains(&("thread.reply".into(), id(&reply))),
        "{end:?}"
    );
    assert_eq!(
        end.len(),
        2,
        "the mention and the fourth DM message: {end:?}"
    );
}

/// CA-07: items handled in one batch keep the order of what happened (newest first), instead of
/// sharing the batch's time and coming out in the order of their random ids.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn items_of_one_batch_are_listed_in_the_order_the_messages_were_sent(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("ca07-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "ca07").await;
    let o = world.owner_cookie.clone();
    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&o),
        None,
        Some(json!({"userIds": [world.owner_id, m_id]})),
    )
    .await;
    assert!(s.is_success(), "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    let mut sent = Vec::new();
    for n in 0..6 {
        let message = send_doc(world, &o, dm, json!(format!("message {n}")), None, None).await;
        sent.push(message["id"].as_str().unwrap().to_owned());
    }
    // One batch handles all six events.
    attention_now(ws, world).await;
    let listed: Vec<String> = unread_items(world, &m, ws)
        .await
        .into_iter()
        .map(|(_, id)| id)
        .collect();
    sent.reverse();
    assert_eq!(listed, sent);
}

/// R1 set-up: a DM from the owner to a member, one message in it not yet handled by the Inbox.
async fn dm_with_message(world: &World, tag: &str) -> (Uuid, Uuid, String, Uuid, Value) {
    let ws = workspace(world, &format!("{tag}-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, tag).await;
    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"userIds": [world.owner_id, m_id]})),
    )
    .await;
    assert!(s.is_success(), "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    let message = send_doc(
        world,
        &world.owner_cookie,
        dm,
        json!("are you there"),
        None,
        None,
    )
    .await;
    (ws, m_id, m, dm, message)
}

/// The state of the member's item for `message` (None: there is none).
async fn item_state(world: &World, member: Uuid, message: &Value) -> Option<String> {
    sqlx::query_scalar(
        "SELECT state FROM penfii.inbox_items WHERE recipient_id = $1 AND logical_key = $2",
    )
    .bind(member)
    .bind(format!("dm:{}:{member}", message["id"].as_str().unwrap()))
    .fetch_optional(&world.pool)
    .await
    .unwrap()
}

/// Waits until another connection waits for an advisory lock: the order of the two transactions
/// is then fixed (this is a state to reach, not a time to wait).
async fn someone_waits_for_the_read_lock<T>(world: &World, other: &tokio::task::JoinHandle<T>) {
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory' AND datname = current_database()",
        )
        .fetch_one(&world.pool)
        .await
        .unwrap();
        if waiting > 0 {
            return;
        }
        // Done without ever waiting: it did not take the lock the transaction here holds.
        assert!(
            !other.is_finished(),
            "the other side finished without waiting for the read lock"
        );
        tokio::task::yield_now().await;
    }
}

/// The read lock as a read takes it (exclusive) and as a delivery takes it (shared).
fn lock_sql(delivery: bool) -> &'static str {
    if delivery {
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('penfii.read:' || $1::text || ':' || $2::text, 0))"
    } else {
        "SELECT pg_advisory_xact_lock(hashtextextended('penfii.read:' || $1::text || ':' || $2::text, 0))"
    }
}

/// R1: the person read the message before the Inbox handled it: the item is made read, not unread.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_new_message_already_read_when_it_is_delivered_is_a_read_item(pool: PgPool) {
    let world = &World::new(pool).await;
    let (ws, m_id, m, dm, message) = dm_with_message(world, "r1a").await;
    read_through(
        world,
        &m,
        &format!("/v1/conversations/{dm}/read"),
        message["streamSeq"].as_i64().unwrap(),
    )
    .await;
    attention_now(ws, world).await;
    assert_eq!(
        item_state(world, m_id, &message).await.as_deref(),
        Some("READ")
    );
    assert!(unread_items(world, &m, ws).await.is_empty());
}

/// R1: the delivery comes while the read is being written (it holds the read's lock): it waits, and
/// then sees the read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_delivery_during_a_read_waits_for_it_and_makes_a_read_item(pool: PgPool) {
    let world = &World::new(pool).await;
    let (ws, m_id, m, dm, message) = dm_with_message(world, "r1b").await;
    // The member's read row exists (the page asked for it), as before any real read.
    let (s, v, _) = call(
        &world.app,
        "GET",
        &format!("/v1/conversations/{dm}/read"),
        Some(&m),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");

    // A read in progress: its lock, then its new position, not yet committed.
    let mut read = world.pool.begin().await.unwrap();
    sqlx::query(lock_sql(false))
        .bind(m_id)
        .bind(dm)
        .execute(&mut *read)
        .await
        .unwrap();
    sqlx::query("UPDATE penfii.conversation_reads SET read_through_seq = $3 WHERE conversation_id = $1 AND user_id = $2")
        .bind(dm)
        .bind(m_id)
        .bind(message["streamSeq"].as_i64().unwrap())
        .execute(&mut *read)
        .await
        .unwrap();
    let pool = world.pool.clone();
    let delivery = tokio::spawn(async move {
        let mut registry = penfii_core::consumers::registry(None, None);
        registry.workspace = Some(ws);
        registry.backoff_base_secs = 0;
        registry.max_backoff_secs = 0;
        penfii_core::events::run_until_idle(&pool, &registry)
            .await
            .unwrap();
    });
    someone_waits_for_the_read_lock(world, &delivery).await;
    assert_eq!(
        item_state(world, m_id, &message).await,
        None,
        "the delivery waits for the read"
    );
    read.commit().await.unwrap();
    delivery.await.unwrap();
    assert_eq!(
        item_state(world, m_id, &message).await.as_deref(),
        Some("READ")
    );
}

/// R1: the read comes while the item is being delivered (the delivery holds the lock and has
/// written the unread item): the read waits, and then reads the item.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_read_during_a_delivery_waits_for_it_and_reads_the_item(pool: PgPool) {
    let world = &World::new(pool).await;
    let (_ws, m_id, m, dm, message) = dm_with_message(world, "r1c").await;
    let message_id: Uuid = message["id"].as_str().unwrap().parse().unwrap();
    let event: Uuid = sqlx::query_scalar(
        "SELECT event_id FROM penfii.domain_events WHERE target_id = $1 AND event_kind = 'message.created'",
    )
    .bind(message_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let (s, state, _) = call(
        &world.app,
        "GET",
        &format!("/v1/conversations/{dm}/read"),
        Some(&m),
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{state}");

    // A delivery in progress, as `notify::deliver` writes it: the lock, then the unread item.
    let mut delivery = world.pool.begin().await.unwrap();
    sqlx::query(lock_sql(true))
        .bind(m_id)
        .bind(dm)
        .execute(&mut *delivery)
        .await
        .unwrap();
    let key = format!("dm:{message_id}:{m_id}");
    sqlx::query("INSERT INTO penfii.event_recipients(event_id, recipient_id, notification_kind, logical_key, decision) VALUES ($1,$2,'dm.message',$3,'{}'::jsonb)")
        .bind(event)
        .bind(m_id)
        .bind(&key)
        .execute(&mut *delivery)
        .await
        .unwrap();
    sqlx::query("INSERT INTO penfii.inbox_items(id, workspace_id, event_id, recipient_id, notification_kind, logical_key) SELECT $1, workspace_id, $2, $3, 'dm.message', $4 FROM penfii.domain_events WHERE event_id = $2")
        .bind(Uuid::new_v4())
        .bind(event)
        .bind(m_id)
        .bind(&key)
        .execute(&mut *delivery)
        .await
        .unwrap();

    let app = world.app.clone();
    let path = format!("/v1/conversations/{dm}/read");
    let seq = message["streamSeq"].as_i64().unwrap();
    let generation = state["generation"].clone();
    let cookie = m.clone();
    let reading = tokio::spawn(async move {
        call(
            &app,
            "POST",
            &path,
            Some(&cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"generation": generation, "readThroughSeq": seq, "scope": "auto", "observed": true})),
        )
        .await
    });
    someone_waits_for_the_read_lock(world, &reading).await;
    delivery.commit().await.unwrap();
    let (s, v, _) = reading.await.unwrap();
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        item_state(world, m_id, &message).await.as_deref(),
        Some("READ")
    );
}

/// R1: deliveries hold the read lock shared, so one that holds it for a person (a batch not yet
/// committed) never makes another delivery wait.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn deliveries_do_not_wait_for_each_other_on_the_read_lock(pool: PgPool) {
    let world = &World::new(pool).await;
    let (ws, m_id, _m, dm, message) = dm_with_message(world, "r1d").await;
    let mut other = world.pool.begin().await.unwrap();
    sqlx::query(lock_sql(true))
        .bind(m_id)
        .bind(dm)
        .execute(&mut *other)
        .await
        .unwrap();
    attention_now(ws, world).await;
    assert_eq!(
        item_state(world, m_id, &message).await.as_deref(),
        Some("UNREAD")
    );
    other.rollback().await.unwrap();
}

/// L23: an Inbox row and a Saved row name the people a message mentions (only people of this
/// Workspace) and say where it was written: a DM, a channel, a thread in a channel.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn inbox_and_saved_rows_name_the_people_mentioned_and_say_where(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("l23-{}", Uuid::new_v4())).await;
    let (reader_id, reader) = member(world, ws, "reader").await;
    let (named_id, _) = member(world, ws, "named").await;
    let named_name: String =
        sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
            .bind(named_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    // Someone of another Workspace: never named here.
    let elsewhere = workspace(world, &format!("l23-other-{}", Uuid::new_v4())).await;
    let (outsider_id, _) = member(world, elsewhere, "outsider").await;
    let owner = world.owner_cookie.clone();

    let (s, dm, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/dms"),
        Some(&owner),
        None,
        Some(json!({"userIds": [world.owner_id, reader_id]})),
    )
    .await;
    assert!(s.is_success(), "{dm}");
    let dm: Uuid = dm["id"].as_str().unwrap().parse().unwrap();
    let in_dm = send_doc(
        world,
        &owner,
        dm,
        json!(format!(
            "[@](penfii:user/{reader_id}) ask [@](penfii:user/{named_id}) and [@](penfii:user/{outsider_id})"
        )),
        None,
        None,
    )
    .await;

    let general = channel(world, ws, "l23-general", "PUBLIC").await;
    let (s, _, _) = call(
        &world.app,
        "POST",
        &format!("/v1/channels/{general}/join"),
        Some(&reader),
        None,
        None,
    )
    .await;
    assert!(s.is_success());
    let root = send_doc(world, &owner, general, json!("plan"), None, None).await;
    let root_id: Uuid = root["id"].as_str().unwrap().parse().unwrap();
    send_doc(
        world,
        &owner,
        general,
        mention_doc(reader_id, " in the thread"),
        Some(root_id),
        None,
    )
    .await;
    send_doc(
        world,
        &owner,
        general,
        mention_doc(reader_id, " in the channel"),
        None,
        None,
    )
    .await;
    attention_now(ws, world).await;

    let page = inbox(world, &reader, ws, "").await;
    let row = |text: &str| {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["subject"]["title"].as_str().unwrap_or("").contains(text))
            .cloned()
            .unwrap_or_else(|| panic!("no row with {text}: {page}"))
    };
    let dm_row = row("ask");
    let title = dm_row["subject"]["title"].as_str().unwrap();
    assert!(title.contains(&format!("@{named_name}")), "{title}");
    assert!(
        title.ends_with("and @"),
        "a person of another Workspace is not named: {title}"
    );
    assert_eq!(
        dm_row["place"],
        json!({"kind": "DM", "name": null, "thread": false})
    );
    assert_eq!(
        row("in the thread")["place"],
        json!({"kind": "CHANNEL", "name": "l23-general", "thread": true})
    );
    assert_eq!(
        row("in the channel")["place"],
        json!({"kind": "CHANNEL", "name": "l23-general", "thread": false})
    );

    // Saved for later: the same title and place.
    let (s, later, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/later"),
        Some(&reader),
        None,
        Some(json!({"kind": "MESSAGE", "targetId": in_dm["id"]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{later}");
    assert_eq!(later["title"].as_str().unwrap(), title);
    assert_eq!(later["place"]["kind"], "DM");
    let (_, list) = get_as(world, &reader, &format!("/v1/workspaces/{ws}/later")).await;
    assert_eq!(list[0]["title"].as_str().unwrap(), title, "{list}");

    // The DM list's preview of the last message names them the same way.
    let (_, space) = get_as(world, &reader, &format!("/v1/workspaces/{ws}/space")).await;
    let row = space["dms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == json!(dm))
        .cloned()
        .unwrap();
    assert_eq!(row["lastMessagePreview"].as_str().unwrap(), title, "{row}");
}

/// The place on an Inbox row names only a conversation the person may read now, and the row does not lead into one they
/// may not: a reminder of a file from a private channel, the file also on an open Ticket, after the person left the channel.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_inbox_row_never_names_or_opens_a_channel_the_person_has_left(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("l23-left-{}", Uuid::new_v4())).await;
    let (m_id, m) = member(world, ws, "left").await;
    let o = world.owner_cookie.clone();
    let (project_id, _) = new_project(world, ws, "Open work").await;
    grant_user(world, &project_id, m_id, "VIEWER").await;
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "l23left",
        json!({"title":"Open ticket"}),
    )
    .await;
    let ticket_id: Uuid = ticket["id"].as_str().unwrap().parse().unwrap();
    let (status, created, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&o),
        None,
        Some(json!({"name":"hush-room","visibility":"PRIVATE","teamId":null,"projectId":null})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let hush: Uuid = created["id"].as_str().unwrap().parse().unwrap();
    let path = format!("/v1/channels/{hush}/members/{m_id}");
    let (status, added, _) = call(&world.app, "PUT", &path, Some(&o), None, None).await;
    assert_eq!(status, StatusCode::OK, "{added}");
    let message: Uuid = send(world, &o, hush, "the plan", None, None).await.1["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let file_id = Uuid::new_v4();
    sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,'plan.pdf',2048,'application/pdf','AVAILABLE',$4)")
        .bind(file_id).bind(ws).bind(format!("l23/{file_id}")).bind(world.owner_id).execute(&world.pool).await.unwrap();
    sqlx::query("INSERT INTO penfii.message_attachments(id,message_id,file_id) VALUES($1,$2,$3)")
        .bind(Uuid::new_v4())
        .bind(message)
        .bind(file_id)
        .execute(&world.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO penfii.ticket_attachments(id,ticket_id,file_id,attached_by) VALUES($1,$2,$3,$4)")
        .bind(Uuid::new_v4()).bind(ticket_id).bind(file_id).bind(world.owner_id).execute(&world.pool).await.unwrap();

    // While in the channel, the person saves the file and its reminder comes: the row says where.
    let (status, later, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/later"),
        Some(&m),
        None,
        Some(json!({"kind":"FILE","targetId":file_id,"note":null})),
    )
    .await;
    assert!(status.is_success(), "{later}");
    let due = (chrono::Utc::now() - chrono::Duration::seconds(30)).to_rfc3339();
    let (status, reminder, _) = call(
        &world.app,
        "PUT",
        &format!("/v1/later/{}/reminder", later["id"].as_str().unwrap()),
        Some(&m),
        None,
        Some(json!({"dueAt":due,"timeZone":"Asia/Seoul"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reminder}");
    assert_eq!(
        penfii_core::reminders::fire_due(&world.pool, 50, Some(ws))
            .await
            .unwrap(),
        1
    );
    attention_now(ws, world).await;
    let row = |page: &Value| {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["subject"]["kind"] == "FILE")
            .cloned()
            .expect("the reminder row")
    };
    let before = row(&inbox(world, &m, ws, "?filter=reminders").await);
    assert_eq!(before["place"]["name"], "hush-room", "{before}");
    assert_eq!(before["link"]["conversationId"], hush.to_string());

    // Out of the channel: the file is still theirs to open through the Ticket, but the row names no channel and leads into none.
    let (status, _, _) = call(&world.app, "DELETE", &path, Some(&o), None, None).await;
    assert!(status.is_success());
    let after = row(&inbox(world, &m, ws, "?filter=reminders").await);
    assert!(after.get("place").is_none(), "{after}");
    assert!(after["link"]["conversationId"].is_null(), "{after}");
    assert!(after["link"]["messageId"].is_null(), "{after}");
    assert!(
        !after.to_string().contains("hush-room") && !after.to_string().contains(&hush.to_string()),
        "{after}"
    );
}

/// F3 (step 19): a preview names the people a message mentions only while they are active members. Saved shows the
/// message with its mention named; once the person has left the Workspace the sigil stays and the name is gone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_preview_names_only_active_members(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("s19-f3-{}", Uuid::new_v4())).await;
    let (m_id, _m) = member(world, ws, "mentioned").await;
    let o = world.owner_cookie.clone();
    let general = channel(world, ws, "general", "PUBLIC").await;
    let sent = send_doc(
        world,
        &o,
        general,
        mention_doc(m_id, " is on it"),
        None,
        None,
    )
    .await;
    let (s, saved, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/later"),
        Some(&o),
        None,
        Some(json!({"kind":"MESSAGE","targetId":sent["id"]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    let title = |list: &Value| list[0]["title"].as_str().unwrap_or("").to_owned();
    let name: String = sqlx::query_scalar("SELECT display_name FROM penfii.users WHERE id=$1")
        .bind(m_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let list = |world: &World| {
        let (app, o) = (world.app.clone(), world.owner_cookie.clone());
        async move {
            let (s, v, _) = call(
                &app,
                "GET",
                &format!("/v1/workspaces/{ws}/later"),
                Some(&o),
                None,
                None,
            )
            .await;
            assert_eq!(s, StatusCode::OK, "{v}");
            v
        }
    };
    let first = list(world).await;
    let before = title(&first);
    assert!(
        before.contains(&format!("@{name}")),
        "an active member is named: {before}"
    );

    sqlx::query(
        "UPDATE penfii.workspace_members SET state='INACTIVE' WHERE workspace_id=$1 AND user_id=$2",
    )
    .bind(ws)
    .bind(m_id)
    .execute(&world.pool)
    .await
    .unwrap();
    let after = title(&list(world).await);
    assert!(
        !after.contains(&name),
        "a member who left is not named: {after}"
    );
    assert!(after.contains("is on it"), "{after}");
}

/// The items a person has that are about one comment, as (kind, commentId of the link).
async fn comment_items(world: &World, cookie: &str, ws: Uuid, comment: &Value) -> Vec<String> {
    inbox(world, cookie, ws, "").await["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["params"]["commentId"] == comment["id"])
        .map(|i| i["kind"].as_str().unwrap().to_owned())
        .collect()
}

async fn comment_on(world: &World, cookie: &str, ticket: &str, body: String) -> Value {
    let (s, v) = post_as(
        world,
        cookie,
        &format!("/v1/tickets/{ticket}/comments"),
        &Uuid::new_v4().to_string(),
        json!({"bodyMd":body}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    v
}

fn at(user: Uuid) -> String {
    format!("[@](penfii:user/{user}) ")
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mention_in_a_ticket_comment_notifies_once_and_only_people_who_may_read(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("mention-{}", Uuid::new_v4())).await;
    let (w_id, w) = member(world, ws, "watcher").await;
    let (r_id, r) = member(world, ws, "reader").await;
    let (q_id, q) = member(world, ws, "quiet").await;
    let (x_id, x) = member(world, ws, "outside").await;
    let o = world.owner_cookie.clone();
    let owner = world.owner_id;
    let (project_id, _) = new_project(world, ws, "Mentions").await;
    for user in [w_id, r_id, q_id] {
        grant_user(world, &project_id, user, "VIEWER").await;
    }
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "mention-1",
        json!({"title":"Talk here","assigneeId":w_id}),
    )
    .await;
    let id = ticket["id"].as_str().unwrap();
    let (s, p, _) = call(&world.app, "PUT", "/v1/me/notification-preferences", Some(&q), None,
        Some(json!({"level":"DIRECT_ONLY","dnd":{"enabled":false,"schedule":null,"snoozeUntil":null},"external":{},"expectedVersion":0}))).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    attention_now(ws, world).await;

    // Someone who does not exist is no reason to refuse what was accepted before.
    let nobody = Uuid::new_v4();
    let text = format!(
        "{}{}{}{}{}hello",
        at(w_id),
        at(q_id),
        at(x_id),
        at(nobody),
        at(owner)
    );
    let comment = comment_on(world, &o, id, text.clone()).await;
    attention_now(ws, world).await;
    // The watcher gets the mention and not also the comment; DIRECT_ONLY keeps a mention.
    assert_eq!(
        comment_items(world, &w, ws, &comment).await,
        ["mention.user"]
    );
    assert_eq!(
        comment_items(world, &q, ws, &comment).await,
        ["mention.user"]
    );
    assert!(comment_items(world, &x, ws, &comment).await.is_empty());
    assert!(comment_items(world, &o, ws, &comment).await.is_empty());
    assert!(comment_items(world, &r, ws, &comment).await.is_empty());
    let item = inbox(world, &w, ws, "?type=mentions").await["items"][0].clone();
    assert_eq!(
        item["link"],
        json!({"type":"ticket","ticketId":id,"projectId":project_id,"commentId":comment["id"]})
    );
    assert_eq!(item["params"]["projectId"], json!(project_id));

    // An edit notifies the people it adds, not those who were already there.
    let (s, edited, _) = call(
        &world.app,
        "PATCH",
        &format!(
            "/v1/tickets/{id}/comments/{}",
            comment["id"].as_str().unwrap()
        ),
        Some(&o),
        None,
        Some(json!({"bodyMd":format!("{text} {}", at(r_id))})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{edited}");
    attention_now(ws, world).await;
    assert_eq!(
        comment_items(world, &r, ws, &comment).await,
        ["mention.user"]
    );
    assert_eq!(
        comment_items(world, &w, ws, &comment).await,
        ["mention.user"]
    );

    // A comment given with a change of status mentions too.
    let done: Uuid = sqlx::query_scalar(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1::uuid AND category='DONE' LIMIT 1",
    )
    .bind(&project_id)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    let (s, moved) = post_as(
        world,
        &o,
        &format!("/v1/tickets/{id}/commands/change-status"),
        "mention-move",
        json!({"expectedRevision":ticket["revisionNo"],"statusId":done,"comment":format!("{}finished", at(r_id))}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{moved}");
    attention_now(ws, world).await;
    let mentions = inbox(world, &r, ws, "?type=mentions").await;
    assert_eq!(mentions["items"].as_array().unwrap().len(), 2, "{mentions}");

    // A Ticket of a private channel: a Project member outside the channel learns nothing.
    let (s, locked, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&o),
        None,
        Some(json!({"name":"mention-locked","visibility":"PRIVATE","teamId":null,"projectId":project_id})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{locked}");
    sqlx::query("UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1")
        .bind(Uuid::parse_str(id).unwrap())
        .bind(Uuid::parse_str(locked["id"].as_str().unwrap()).unwrap())
        .execute(&world.pool)
        .await
        .unwrap();
    let hidden = comment_on(world, &o, id, format!("{}secret", at(r_id))).await;
    attention_now(ws, world).await;
    assert!(comment_items(world, &r, ws, &hidden).await.is_empty());
}

/// An event written by v0.7.1 has no mentioned ids; it is handled as before.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_comment_event_without_mention_facts_is_still_a_comment(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("mention-old-{}", Uuid::new_v4())).await;
    let (w_id, w) = member(world, ws, "watcher").await;
    let o = world.owner_cookie.clone();
    let (project_id, _) = new_project(world, ws, "Old events").await;
    grant_user(world, &project_id, w_id, "VIEWER").await;
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "mention-old-1",
        json!({"title":"Talk here","assigneeId":w_id}),
    )
    .await;
    attention_now(ws, world).await;
    let comment = comment_on(
        world,
        &o,
        ticket["id"].as_str().unwrap(),
        format!("{}hello", at(w_id)),
    )
    .await;
    let changed = sqlx::query(
        "UPDATE penfii.domain_events SET facts = facts - 'mentionedUserIds' WHERE workspace_id=$1 AND event_kind='ticket.commented'",
    )
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(changed.rows_affected(), 1);
    attention_now(ws, world).await;
    assert_eq!(
        comment_items(world, &w, ws, &comment).await,
        ["ticket.commented"]
    );
}
