//! My Work, Home and the Doc tree follow other people's changes (PFI-276): the user socket says which of a person's
//! lists changed, in which Workspace, and nothing else. The events are delivered by the consumers on demand, and an
//! Inbox notice sent afterwards marks the end of what they published.

use super::board_realtime::{Live, Ws, next_frame, open_user};
use super::inbox::member;
use super::{World, call, new_project, workspace};
use penfii_core::{ChangeNotice, consumers, events};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

struct Listener {
    id: Uuid,
    cookie: String,
    ws: Ws,
}

async fn listener(world: &World, live: &Live, ws: Uuid, tag: &str) -> Listener {
    let (id, cookie) = member(world, ws, tag).await;
    Listener {
        id,
        ws: open_user(live, &cookie).await,
        cookie,
    }
}

async fn run(world: &World, cookie: &str, method: &str, path: &str, body: Value) -> Value {
    let body = (!body.is_null()).then_some(body);
    let (status, value, _) = call(
        &world.app,
        method,
        path,
        Some(cookie),
        Some(&Uuid::new_v4().to_string()),
        body,
    )
    .await;
    assert!(status.is_success(), "{method} {path}: {status} {value}");
    value
}

/// Delivers what waits and returns each listener's list frames (their types, sorted).
async fn delivered<const N: usize>(
    world: &World,
    live: &Live,
    ws: Uuid,
    listeners: [&mut Listener; N],
) -> [Vec<&'static str>; N] {
    let mut registry = penfii_core::consumers::registry(None, Some(live.changes.clone()));
    registry.workspace = Some(ws);
    penfii_core::events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let mut out = [(); N].map(|()| Vec::new());
    for (listener, frames) in listeners.into_iter().zip(&mut out) {
        // The end marker: a Work notice for a Workspace that sorts last. The socket takes notices in order and its
        // window sends Work frames last, so everything published before it has been framed when it comes.
        live.changes
            .send(ChangeNotice::Work {
                workspace_id: Uuid::max(),
                user_ids: [listener.id].into(),
            })
            .unwrap();
        loop {
            let frame = next_frame(&mut listener.ws).await.expect("a frame");
            let kind = frame["type"].as_str().unwrap().to_owned();
            if frame["workspaceId"] == json!(Uuid::max()) {
                break;
            }
            if let Some(&kind) = [WORK[0], DOCS[0]].iter().find(|known| **known == kind) {
                assert_eq!(frame["workspaceId"], json!(ws), "{frame}");
                assert_eq!(frame.as_object().unwrap().len(), 3, "no content: {frame}");
                frames.push(kind);
            }
        }
        // More than one window may have passed (a slow machine): what counts is which lists were named.
        frames.sort();
        frames.dedup();
    }
    out
}

const NOTHING: &[&str] = &[];
const WORK: &[&str] = &["work.changed"];
const DOCS: &[&str] = &["docs.changed"];

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_change_reaches_the_people_whose_lists_it_is_on(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("work-live-{}", Uuid::new_v4())).await;
    let live = Live::start(world, 256).await;
    let owner = world.owner_cookie.clone();
    let mut a = listener(world, &live, ws, "a").await;
    let mut b = listener(world, &live, ws, "b").await;
    let mut c = listener(world, &live, ws, "c").await;
    let (project, _) = new_project(world, ws, "Work lists").await;
    for person in [a.id, b.id, c.id] {
        super::grant(world, &project, person, "EDITOR").await;
    }
    delivered(world, &live, ws, [&mut a, &mut b, &mut c]).await;

    let tickets = format!("/v1/projects/{project}/tickets");
    let ticket = run(
        world,
        &owner,
        "POST",
        &tickets,
        json!({"title":"One","hierarchyKind":"TASK","assigneeId":a.id}),
    )
    .await;
    let path = format!("/v1/tickets/{}", ticket["id"].as_str().unwrap());
    let [on_a, on_b, on_c] = delivered(world, &live, ws, [&mut a, &mut b, &mut c]).await;
    assert_eq!(
        (&on_a[..], &on_b[..], &on_c[..]),
        (WORK, NOTHING, NOTHING),
        "created"
    );

    // The person it is taken from hears of it, as the new one does.
    let ticket = run(
        world,
        &owner,
        "PATCH",
        &path,
        json!({"expectedRevision":ticket["revisionNo"],"assigneeId":b.id}),
    )
    .await;
    let [on_a, on_b, on_c] = delivered(world, &live, ws, [&mut a, &mut b, &mut c]).await;
    assert_eq!(
        (&on_a[..], &on_b[..], &on_c[..]),
        (WORK, WORK, NOTHING),
        "reassigned"
    );

    // Added to the watchers by somebody else, and removed by somebody else.
    run(
        world,
        &owner,
        "POST",
        &format!("{path}/watchers"),
        json!({"userId":c.id}),
    )
    .await;
    let [on_c] = delivered(world, &live, ws, [&mut c]).await;
    assert_eq!(&on_c[..], WORK, "watcher added");
    run(
        world,
        &owner,
        "DELETE",
        &format!("{path}/watchers/{}", c.id),
        Value::Null,
    )
    .await;
    let [on_c] = delivered(world, &live, ws, [&mut c]).await;
    assert_eq!(&on_c[..], WORK, "watcher removed");
    delivered(world, &live, ws, [&mut a, &mut b]).await;

    // Trashed: the people of the Ticket who can read its Project.
    run(
        world,
        &owner,
        "POST",
        &format!("{path}/commands/trash"),
        json!({"expectedRevision":ticket["revisionNo"]}),
    )
    .await;
    let [on_b, on_c] = delivered(world, &live, ws, [&mut b, &mut c]).await;
    assert_eq!((&on_b[..], &on_c[..]), (WORK, NOTHING), "trashed");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_of_a_channel_a_person_left_tells_them_nothing(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("work-hidden-{}", Uuid::new_v4())).await;
    let live = Live::start(world, 256).await;
    let owner = world.owner_cookie.clone();
    let mut maker = listener(world, &live, ws, "maker").await;
    let (project, _) = new_project(world, ws, "Hidden").await;
    super::grant(world, &project, maker.id, "EDITOR").await;
    let channel = run(
        world,
        &owner,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        json!({"name":"secret","visibility":"PRIVATE","teamId":null,"projectId":project}),
    )
    .await;
    let channel = channel["id"].as_str().unwrap();
    run(
        world,
        &owner,
        "PUT",
        &format!("/v1/channels/{channel}/members/{}", maker.id),
        json!({"role":"MEMBER"}),
    )
    .await;
    let ticket = run(
        world,
        &maker.cookie,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        json!({"title":"Mine","hierarchyKind":"TASK","channelId":channel}),
    )
    .await;
    let [seen] = delivered(world, &live, ws, [&mut maker]).await;
    assert_eq!(&seen[..], WORK, "the maker, while in the channel");

    run(
        world,
        &owner,
        "DELETE",
        &format!("/v1/channels/{channel}/members/{}", maker.id),
        Value::Null,
    )
    .await;
    delivered(world, &live, ws, [&mut maker]).await;
    run(
        world,
        &owner,
        "PATCH",
        &format!("/v1/tickets/{}", ticket["id"].as_str().unwrap()),
        json!({"expectedRevision":ticket["revisionNo"],"title":"Renamed"}),
    )
    .await;
    let [seen] = delivered(world, &live, ws, [&mut maker]).await;
    assert_eq!(&seen[..], NOTHING);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_tree_change_reaches_only_who_may_read_one_of_the_pages(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("tree-live-{}", Uuid::new_v4())).await;
    let live = Live::start(world, 256).await;
    let owner = world.owner_cookie.clone();
    let mut reader = listener(world, &live, ws, "reader").await;
    let mut other = listener(world, &live, ws, "other").await;
    delivered(world, &live, ws, [&mut reader, &mut other]).await;

    // Each step: what the reader of the restricted page and the person outside it are told.
    async fn step(
        world: &World,
        live: &Live,
        ws: Uuid,
        reader: &mut Listener,
        other: &mut Listener,
        expected: &[&str],
        what: &str,
    ) {
        let [seen, hidden] = delivered(world, live, ws, [reader, other]).await;
        assert_eq!((&seen[..], &hidden[..]), (expected, NOTHING), "{what}");
    }

    let docs = format!("/v1/workspaces/{ws}/docs");
    let page = run(
        world,
        &owner,
        "POST",
        &docs,
        json!({"title":"Plan","visibility":"RESTRICTED",
        "participants":[{"userId":reader.id,"role":"EDITOR"}]}),
    )
    .await;
    let id = page["id"].as_str().unwrap().to_owned();
    let path = format!("/v1/docs/{id}");
    step(world, &live, ws, &mut reader, &mut other, DOCS, "created").await;

    let page = run(
        world,
        &owner,
        "PUT",
        &format!("{path}/content"),
        json!({"expectedRevisionNo":page["revisionNo"],"title":"Plan","contentMd":"body only"}),
    )
    .await;
    step(
        world,
        &live,
        ws,
        &mut reader,
        &mut other,
        NOTHING,
        "body saved",
    )
    .await;

    let page = run(
        world,
        &owner,
        "PUT",
        &format!("{path}/content"),
        json!({"expectedRevisionNo":page["revisionNo"],"title":"Plan B","contentMd":"body only"}),
    )
    .await;
    step(
        world,
        &live,
        ws,
        &mut reader,
        &mut other,
        DOCS,
        "title saved",
    )
    .await;

    run(
        world,
        &owner,
        "POST",
        &format!("{path}/versions"),
        json!({"expectedRevisionNo":page["revisionNo"]}),
    )
    .await;
    let page = run(
        world,
        &owner,
        "PUT",
        &format!("{path}/content"),
        json!({"expectedRevisionNo":page["revisionNo"],"title":"Plan C","contentMd":"body only"}),
    )
    .await;
    delivered(world, &live, ws, [&mut reader, &mut other]).await;
    let versions = run(
        world,
        &owner,
        "GET",
        &format!("{path}/versions"),
        Value::Null,
    )
    .await;
    let kept = versions
        .as_array()
        .unwrap_or_else(|| versions["items"].as_array().unwrap())
        .iter()
        .map(|v| v["versionNo"].as_i64().unwrap())
        .max()
        .unwrap();
    run(
        world,
        &owner,
        "POST",
        &format!("{path}/versions/{kept}/restore"),
        json!({"expectedRevisionNo":page["revisionNo"]}),
    )
    .await;
    step(
        world,
        &live,
        ws,
        &mut reader,
        &mut other,
        DOCS,
        "title restored with a version",
    )
    .await;

    run(world, &owner, "PATCH", &path, json!({"title":"Renamed"})).await;
    step(world, &live, ws, &mut reader, &mut other, DOCS, "renamed").await;

    // A page the reader may read under one they may not: moving the upper page moves theirs with it.
    let upper = run(
        world,
        &owner,
        "POST",
        &docs,
        json!({"title":"Upper","visibility":"RESTRICTED"}),
    )
    .await;
    let upper = upper["id"].as_str().unwrap().to_owned();
    step(
        world,
        &live,
        ws,
        &mut reader,
        &mut other,
        NOTHING,
        "private page created",
    )
    .await;
    run(
        world,
        &owner,
        "POST",
        &format!("{path}/move"),
        json!({"parentId":upper}),
    )
    .await;
    step(world, &live, ws, &mut reader, &mut other, DOCS, "moved").await;
    let top = run(
        world,
        &owner,
        "POST",
        &docs,
        json!({"title":"Top","visibility":"RESTRICTED"}),
    )
    .await;
    delivered(world, &live, ws, [&mut reader, &mut other]).await;
    run(
        world,
        &owner,
        "POST",
        &format!("/v1/docs/{upper}/move"),
        json!({"parentId":top["id"]}),
    )
    .await;
    step(
        world,
        &live,
        ws,
        &mut reader,
        &mut other,
        DOCS,
        "a page above moved",
    )
    .await;

    run(world, &owner, "DELETE", &path, Value::Null).await;
    step(world, &live, ws, &mut reader, &mut other, DOCS, "deleted").await;
    run(world, &owner, "POST", &format!("{path}/restore"), json!({})).await;
    step(world, &live, ws, &mut reader, &mut other, DOCS, "restored").await;
}

/// A move to another Project changes who may read the Ticket: its people are told as far as they may read it where it
/// is now, and somebody who was left behind hears nothing of it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_ticket_moved_to_another_project_tells_those_who_may_read_it_there(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("work-moved-{}", Uuid::new_v4())).await;
    let live = Live::start(world, 256).await;
    let owner = world.owner_cookie.clone();
    let mut both = listener(world, &live, ws, "both").await;
    let mut left = listener(world, &live, ws, "left").await;
    let (arrived_id, arrived_cookie) = member(world, ws, "arrived").await;
    let (source, _) = new_project(world, ws, "Source").await;
    let (target, _) = new_project(world, ws, "Target").await;
    for person in [both.id, left.id, arrived_id] {
        super::grant(world, &source, person, "EDITOR").await;
    }
    for person in [both.id, arrived_id] {
        super::grant(world, &target, person, "EDITOR").await;
    }
    let ticket = run(
        world,
        &owner,
        "POST",
        &format!("/v1/projects/{source}/tickets"),
        json!({"title":"Moving","hierarchyKind":"TASK","assigneeId":left.id}),
    )
    .await;
    let path = format!("/v1/tickets/{}", ticket["id"].as_str().unwrap());
    for person in [both.id, arrived_id] {
        run(
            world,
            &owner,
            "POST",
            &format!("{path}/watchers"),
            json!({"userId":person}),
        )
        .await;
    }
    // One of the watchers reads the Ticket only where it goes.
    run(
        world,
        &owner,
        "DELETE",
        &format!("/v1/projects/{source}/grants/{arrived_id}"),
        Value::Null,
    )
    .await;
    let mut arrived = Listener {
        id: arrived_id,
        ws: open_user(&live, &arrived_cookie).await,
        cookie: arrived_cookie,
    };
    delivered(world, &live, ws, [&mut both, &mut left, &mut arrived]).await;

    let detail = run(world, &owner, "GET", &path, Value::Null).await;
    run(
        world,
        &owner,
        "POST",
        &format!("{path}/commands/move-to-project"),
        json!({"targetProjectId":target,"expectedRevision":detail["revisionNo"],"assignee":"CLEAR"}),
    )
    .await;
    let [on_both, on_left, on_arrived] =
        delivered(world, &live, ws, [&mut both, &mut left, &mut arrived]).await;
    assert_eq!(
        (&on_both[..], &on_left[..], &on_arrived[..]),
        (WORK, NOTHING, WORK),
        "moved"
    );
}

/// A Project change of a page is a `doc.updated` with no new title, and it changes the tree.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_doc_given_to_a_project_changes_the_tree_of_who_may_read_it(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("tree-project-{}", Uuid::new_v4())).await;
    let live = Live::start(world, 256).await;
    let owner = world.owner_cookie.clone();
    let mut reader = listener(world, &live, ws, "reader").await;
    let mut other = listener(world, &live, ws, "other").await;
    let (project, _) = new_project(world, ws, "Docs home").await;
    let page = run(
        world,
        &owner,
        "POST",
        &format!("/v1/workspaces/{ws}/docs"),
        json!({"title":"Plan","visibility":"RESTRICTED",
        "participants":[{"userId":reader.id,"role":"EDITOR"}]}),
    )
    .await;
    let path = format!("/v1/docs/{}", page["id"].as_str().unwrap());
    delivered(world, &live, ws, [&mut reader, &mut other]).await;

    for (project_id, what) in [(json!(project), "given"), (Value::Null, "taken away")] {
        run(
            world,
            &owner,
            "PATCH",
            &path,
            json!({"projectId":project_id}),
        )
        .await;
        let [seen, hidden] = delivered(world, &live, ws, [&mut reader, &mut other]).await;
        assert_eq!((&seen[..], &hidden[..]), (DOCS, NOTHING), "{what}");
    }
}

/// A bulk change puts one Work notice on the channel for each batch of its events, with each person once: a channel of
/// 256 is not overrun by 100 Tickets watched by ten people (one notice for each pair would be 1,000, and every socket
/// would lag).
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_hundred_tickets_with_ten_watchers_are_one_work_notice_for_each_batch(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let owner = world.owner_cookie.clone();
    let (project, _) = new_project(world, ws, "Bulk").await;
    let mut watchers = Vec::new();
    for n in 0..10 {
        let person = member(world, ws, &format!("w{n}")).await;
        super::grant(world, &project, person.0, "EDITOR").await;
        watchers.push(person.0);
    }
    let mut ids = Vec::new();
    for n in 0..100 {
        let ticket = run(
            world,
            &owner,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            json!({"title":format!("T{n}"),"hierarchyKind":"TASK"}),
        )
        .await;
        ids.push(Uuid::parse_str(ticket["id"].as_str().unwrap()).unwrap());
    }
    sqlx::query(
        "INSERT INTO penfii.subscriptions(user_id, workspace_id, target_kind, target_id, mode)
         SELECT person, $3, 'TICKET', ticket, 'EXPLICIT' FROM unnest($1::uuid[]) person, unnest($2::uuid[]) ticket",
    )
    .bind(&watchers)
    .bind(&ids)
    .bind(ws)
    .execute(&world.pool)
    .await
    .unwrap();
    // Everything of the setup is delivered before the channel is listened to.
    let (sender, _keep) = tokio::sync::broadcast::channel(4096);
    let mut registry = consumers::registry(None, Some(sender.clone()));
    registry.workspace = Some(ws);
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();

    let mut heard = sender.subscribe();
    run(
        world,
        &owner,
        "POST",
        &format!("/v1/workspaces/{ws}/tickets/bulk"),
        json!({"ticketIds":ids,"change":{"type":"PRIORITY","priority":"HIGH"}}),
    )
    .await;
    events::run_until_idle(&world.pool, &registry)
        .await
        .unwrap();
    let (mut work, mut all) = (Vec::new(), 0);
    while let Ok(notice) = heard.try_recv() {
        all += 1;
        if let ChangeNotice::Work { user_ids, .. } = notice {
            work.push(user_ids.len());
        }
    }
    println!(
        "notices of the bulk change: {all}, of them Work: {}",
        work.len()
    );
    // A hundred events in batches of fifty; the owner and the ten watchers in each notice.
    assert_eq!(registry.batch, 50);
    assert_eq!(work, [11, 11]);
}

fn ticket_event(workspace_id: Uuid, ticket: Uuid, facts: Value) -> events::EventRow {
    events::EventRow {
        event_id: Uuid::new_v4(),
        seq: 1,
        workspace_id,
        target_kind: "TICKET".into(),
        target_id: ticket,
        target_version: None,
        kind: "ticket.updated".into(),
        actor_user_id: None,
        command_id: Uuid::new_v4(),
        facts,
        security_context: json!({}),
        occurred_at: chrono::Utc::now(),
    }
}

/// Who each Workspace's notices named, and how many notices there were.
fn heard(
    notices: &mut tokio::sync::broadcast::Receiver<ChangeNotice>,
) -> (BTreeMap<Uuid, BTreeSet<Uuid>>, usize) {
    let (mut told, mut count) = (BTreeMap::<Uuid, BTreeSet<Uuid>>::new(), 0);
    while let Ok(notice) = notices.try_recv() {
        if let ChangeNotice::Work {
            workspace_id,
            user_ids,
        } = notice
        {
            told.entry(workspace_id)
                .or_default()
                .extend(user_ids.iter().copied());
            count += 1;
        }
    }
    (told, count)
}

async fn new_ticket(world: &World, project: &str, title: &str, extra: Value) -> Uuid {
    let mut body = json!({"title":title,"hierarchyKind":"TASK"});
    body.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let path = format!("/v1/projects/{project}/tickets");
    let ticket = run(world, &world.owner_cookie, "POST", &path, body).await;
    ticket["id"].as_str().unwrap().parse().unwrap()
}

async fn subscribe(world: &World, person: Uuid, ws: Uuid, ticket: Uuid, mode: &str) {
    sqlx::query(
        "INSERT INTO penfii.subscriptions(user_id, workspace_id, target_kind, target_id, mode)
         VALUES ($1, $2, 'TICKET', $3, $4)
         ON CONFLICT (user_id, target_kind, target_id) DO UPDATE SET mode = EXCLUDED.mode",
    )
    .bind(person)
    .bind(ws)
    .bind(ticket)
    .bind(mode)
    .execute(&world.pool)
    .await
    .unwrap();
}

/// A batch tells exactly the people its events tell one at a time: whoever follows, made, holds or is named on a Ticket
/// and may read it, asked here one person at a time.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_batch_of_ticket_changes_tells_the_same_people_as_one_at_a_time(pool: PgPool) {
    use penfii_core::events::ExternalConsumer;
    use penfii_core::work::work_live::WorkLiveConsumer;
    let world = &World::new(pool).await;
    let owner = world.owner_cookie.clone();
    let mut candidates = vec![world.owner_id];
    let mut mixed = Vec::new();
    for tag in ["one", "two"] {
        let ws = workspace(world, &format!("batch-{tag}-{}", Uuid::new_v4())).await;
        let (project, _) = new_project(world, ws, "Batch").await;
        let mut people = Vec::new();
        for who in ["holds", "follows", "opted", "before", "watched", "left"] {
            let (id, _) = member(world, ws, &format!("{tag}-{who}")).await;
            super::grant(world, &project, id, "EDITOR").await;
            people.push(id);
        }
        let [holds, follows, opted, before, watched, left] = people[..] else {
            unreachable!()
        };
        // Named and following, but with no right to the Project.
        let (stranger, _) = member(world, ws, &format!("{tag}-stranger")).await;
        candidates.extend(people.iter().copied().chain([stranger]));

        let open = new_ticket(world, &project, "Open", json!({"assigneeId":holds})).await;
        for (person, mode) in [
            (follows, "EXPLICIT"),
            (opted, "OPT_OUT"),
            (stranger, "EXPLICIT"),
        ] {
            subscribe(world, person, ws, open, mode).await;
        }
        let channel = run(
            world,
            &owner,
            "POST",
            &format!("/v1/workspaces/{ws}/channels"),
            json!({"name":"secret","visibility":"PRIVATE","teamId":null,"projectId":project}),
        )
        .await;
        let channel = channel["id"].as_str().unwrap();
        let in_channel = format!("/v1/channels/{channel}/members/{left}");
        run(world, &owner, "PUT", &in_channel, json!({"role":"MEMBER"})).await;
        let hidden = new_ticket(world, &project, "Hidden", json!({"channelId":channel})).await;
        subscribe(world, left, ws, hidden, "EXPLICIT").await;
        subscribe(world, follows, ws, hidden, "EXPLICIT").await;
        run(world, &owner, "DELETE", &in_channel, Value::Null).await;
        let trashed = new_ticket(world, &project, "Trashed", json!({})).await;
        subscribe(world, follows, ws, trashed, "EXPLICIT").await;
        run(
            world,
            &owner,
            "POST",
            &format!("/v1/tickets/{trashed}/commands/trash"),
            json!({"expectedRevision":1}),
        )
        .await;

        mixed.extend([
            ticket_event(ws, open, json!({"before":{"assigneeId":before}})),
            ticket_event(ws, open, json!({"userId":watched})),
            ticket_event(ws, hidden, json!({"userId":stranger})),
            ticket_event(ws, trashed, json!({"before":{"assigneeId":stranger}})),
        ]);
    }

    let (sender, mut notices) = tokio::sync::broadcast::channel(64);
    let consumer = WorkLiveConsumer::new(sender);
    let results = consumer
        .handle_batch(&world.pool, &mixed)
        .expect("a batch")
        .await;
    assert_eq!(results.len(), mixed.len());
    assert!(results.iter().all(Result::is_ok), "{results:?}");
    let (at_once, count) = heard(&mut notices);
    assert_eq!(count, 2, "one notice for each Workspace");

    for event in &mixed {
        consumer.handle(&world.pool, event).await.unwrap();
    }
    assert_eq!(at_once, heard(&mut notices).0);

    let mut expected = BTreeMap::<Uuid, BTreeSet<Uuid>>::new();
    let mut conn = world.pool.acquire().await.unwrap();
    for event in &mixed {
        let named = [&event.facts["before"]["assigneeId"], &event.facts["userId"]]
            .map(|id| id.as_str().map(|id| id.parse::<Uuid>().unwrap()));
        let on_it: Vec<Uuid> = sqlx::query_scalar(
            "SELECT created_by FROM penfii.tickets WHERE id = $1
             UNION SELECT assignee_id FROM penfii.tickets WHERE id = $1 AND assignee_id IS NOT NULL
             UNION SELECT user_id FROM penfii.subscriptions
               WHERE target_kind = 'TICKET' AND target_id = $1 AND mode <> 'OPT_OUT'",
        )
        .bind(event.target_id)
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        for person in on_it.into_iter().chain(named.into_iter().flatten()) {
            assert!(candidates.contains(&person));
            let readable = penfii_core::visibility::tickets_in_any_state(
                &mut conn,
                person,
                &[event.target_id],
            )
            .await
            .unwrap();
            if !readable.is_empty() {
                expected
                    .entry(event.workspace_id)
                    .or_default()
                    .insert(person);
            }
        }
    }
    assert_eq!(at_once, expected);
}

/// Creates Tickets and hands their events to a registry that has `work_live` alone.
async fn waiting_work(
    world: &World,
    changes: tokio::sync::broadcast::Sender<ChangeNotice>,
    projects: &[&str],
) -> (events::Registry, Vec<Uuid>) {
    let mut tickets = Vec::new();
    for project in projects {
        tickets.push(new_ticket(world, project, "Waiting", json!({})).await);
    }
    let mut registry = events::Registry::default();
    registry.external.push(std::sync::Arc::new(
        penfii_core::work::work_live::WorkLiveConsumer::new(changes),
    ));
    while events::fan_out(&world.pool, &registry, 100).await.unwrap() > 0 {}
    (registry, tickets)
}

async fn unfinished(world: &World) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT e.target_id FROM penfii.consumer_receipts r JOIN penfii.domain_events e USING (event_id)
         WHERE r.consumer = 'work_live' AND r.state <> 'DONE'",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_batch_of_work_notices_takes_four_statements_whatever_it_holds(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("cost-{}", Uuid::new_v4())).await;
    let (project, _) = new_project(world, ws, "Cost").await;
    let (sender, mut notices) = tokio::sync::broadcast::channel(64);
    let (registry, tickets) = waiting_work(world, sender, &[project.as_str(); 8]).await;
    assert_eq!(unfinished(world).await.len(), tickets.len());

    let (handled, statements) = crate::common::count_statements(events::run_external_consumer(
        &world.pool,
        &registry,
        &registry.external[0],
    ))
    .await;
    assert_eq!(handled.unwrap(), tickets.len());
    // Waiting deliveries are put back, the batch is claimed, its readers are asked for, and it is reported.
    assert_eq!(statements, 4);
    assert_eq!(heard(&mut notices).1, 1);
    assert!(unfinished(world).await.is_empty());
}

/// The query of a batch fails on one Project's Tickets: the others are told and done, those stay to be tried again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_work_notice_costs_only_its_own_event(pool: PgPool) {
    let world = &World::new(pool).await;
    let ws = workspace(world, &format!("fails-{}", Uuid::new_v4())).await;
    let (good, _) = new_project(world, ws, "Good").await;
    let (bad, _) = new_project(world, ws, "Bad").await;
    let (sender, mut notices) = tokio::sync::broadcast::channel(64);
    let (registry, tickets) = waiting_work(world, sender, &[good.as_str(), &bad]).await;
    for sql in [
        "ALTER FUNCTION penfii.in_share_scope(uuid, uuid, uuid) RENAME TO in_share_scope_real".to_owned(),
        format!(
            "CREATE FUNCTION penfii.in_share_scope(p_project uuid, p_team uuid, p_user uuid) RETURNS boolean
             LANGUAGE plpgsql STABLE AS $$ BEGIN
                 IF p_project = '{bad}' THEN RAISE EXCEPTION 'broken'; END IF;
                 RETURN penfii.in_share_scope_real(p_project, p_team, p_user);
             END $$"
        ),
    ] {
        sqlx::query(&sql).execute(&world.pool).await.unwrap();
    }

    events::run_external_consumer(&world.pool, &registry, &registry.external[0])
        .await
        .unwrap();
    assert_eq!(unfinished(world).await, [tickets[1]]);
    let (told, count) = heard(&mut notices);
    assert_eq!((count, told[&ws].contains(&world.owner_id)), (1, true));
}
