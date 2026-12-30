//! MCP `project_changes_list` (PFI-343): a client that keeps a position reads only what changed in a Project.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, modern_call, rest, setup, structured, token_for};
use crate::mcp_support::{mcp_err, mcp_ok, user_id};

const SCOPES: &str = "workspace:read member:read plan:read ticket:read ticket:write project:read project:write conversation:read conversation:write";
const TOOL: &str = "project_changes_list";
const VERSION: &str = "projectAccessVersion";

/// A request of the owner's web app.
async fn web(env: &Env, method: &str, path: &str, body: Option<Value>) -> Value {
    let key = Uuid::new_v4().to_string();
    let reply = rest(env, method, path, &env.owner_cookie, Some(&key), body).await;
    assert!(
        reply.status.is_success(),
        "{path}: {} {}",
        reply.status,
        reply.body
    );
    reply.body
}

async fn project(env: &Env, name: &str) -> String {
    let path = format!("/v1/workspaces/{}/projects", env.workspace_id);
    let made = web(
        env,
        "POST",
        &path,
        Some(json!({"name": name, "teamIds": []})),
    )
    .await;
    made["id"].as_str().unwrap().to_owned()
}

async fn ticket(env: &Env, project: &str, title: &str, channel: Option<&str>) -> String {
    let path = format!("/v1/projects/{project}/tickets");
    let body =
        json!({"title": title, "hierarchyKind": "TASK", "fileIds": [], "channelId": channel});
    let made = web(env, "POST", &path, Some(body)).await;
    made["id"].as_str().unwrap().to_owned()
}

/// A member of the Workspace who may edit `project`: the token and the id.
async fn editor(env: &Env, email: &str, project: &str) -> (String, Uuid) {
    let cookie = add_member(env, email, "MEMBER").await;
    let id = user_id(env, email).await;
    let path = format!("/v1/projects/{project}/grants/{id}");
    web(env, "PUT", &path, Some(json!({"role": "EDITOR"}))).await;
    (token_for(env, &cookie, SCOPES).await, id)
}

async fn changes(
    env: &Env,
    token: &str,
    project: &str,
    after: Option<i64>,
    limit: Option<i64>,
) -> Value {
    let args = json!({"projectId": project, "after": after, "limit": limit});
    mcp_ok(env, token, TOOL, args).await
}

async fn refused(env: &Env, token: &str, project: &str, after: i64) -> String {
    mcp_err(
        env,
        token,
        TOOL,
        json!({"projectId": project, "after": after}),
    )
    .await
}

/// What a client holds of a Project: the live Tickets with title and revision, and its position.
#[derive(Clone)]
struct Copy {
    tickets: BTreeMap<String, (String, i64)>,
    after: i64,
    kinds: Vec<String>,
}

impl Copy {
    /// The order the description of the tool gives: the position first, then the Tickets.
    async fn new(env: &Env, token: &str, project: &str) -> Copy {
        let start = changes(env, token, project, None, None).await;
        assert_eq!(start["items"], json!([]));
        assert_eq!(start["nextAfter"], start["head"]);
        assert_eq!(start["hasMore"], false);
        let list = mcp_ok(
            env,
            token,
            "ticket_list",
            json!({"projectId": project, "limit": 50}),
        )
        .await;
        let mut copy = Copy {
            tickets: BTreeMap::new(),
            after: start["nextAfter"].as_i64().unwrap(),
            kinds: Vec::new(),
        };
        for item in list["items"].as_array().unwrap() {
            copy.hold(item["id"].as_str().unwrap(), item);
        }
        copy
    }

    fn keep(&mut self, project: &str, id: &str, now: &Value) {
        let live = now["projectId"] == project
            && now["archivedAt"].is_null()
            && now["trashedAt"].is_null();
        if live {
            self.hold(id, now);
        } else {
            self.tickets.remove(id);
        }
    }

    fn hold(&mut self, id: &str, now: &Value) {
        let title = now["title"].as_str().unwrap().to_owned();
        let revision = now["revisionNo"].as_i64().unwrap();
        self.tickets.insert(id.to_owned(), (title, revision));
    }

    /// Reads one page and then each Ticket it names. Returns whether there is more.
    async fn catch_up(&mut self, env: &Env, token: &str, project: &str, limit: i64) -> bool {
        let page = changes(env, token, project, Some(self.after), Some(limit)).await;
        self.take(env, token, project, &page).await
    }

    async fn take(&mut self, env: &Env, token: &str, project: &str, page: &Value) -> bool {
        for item in page["items"].as_array().unwrap() {
            let id = item["ticketId"].as_str().unwrap();
            self.kinds.push(item["kind"].as_str().unwrap().to_owned());
            let reply = modern_call(&env.app, token, "ticket_get", json!({"ticketId": id})).await;
            if reply.body["result"]["isError"] == false {
                self.keep(project, id, structured(&reply));
            } else {
                self.tickets.remove(id);
            }
        }
        self.after = page["nextAfter"].as_i64().unwrap();
        page["hasMore"].as_bool().unwrap()
    }
}

/// The live Tickets as PostgreSQL has them.
async fn stored(env: &Env, project: &str) -> BTreeMap<String, (String, i64)> {
    sqlx::query_as::<_, (String, String, i64)>(
        "SELECT id::text, title, revision_no FROM penfii.tickets
         WHERE project_id = $1::uuid AND archived_at IS NULL AND trashed_at IS NULL",
    )
    .bind(project)
    .fetch_all(&env.pool)
    .await
    .unwrap()
    .into_iter()
    .map(|(id, title, revision)| (id, (title, revision)))
    .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn reading_what_changed_gives_the_state_of_the_database(pool: PgPool) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (mina, _) = editor(&env, "mina@penfii.test", &here).await;
    let mut ids = Vec::new();
    for title in ["archived", "trashed", "moved", "back", "untouched"] {
        ids.push(ticket(&env, &here, title, None).await);
    }
    let mut copy = Copy::new(&env, &mina, &here).await;
    assert_eq!(copy.tickets, stored(&env, &here).await);
    let saved = copy.clone();

    let command = |id: &str, word: &str| format!("/v1/tickets/{id}/commands/{word}");
    let on_the_web = async {
        web(&env, "POST", &command(&ids[0], "archive"), None).await;
        web(&env, "POST", &command(&ids[1], "trash"), None).await;
        let there = json!({"targetProjectId": there, "expectedRevision": 1});
        web(
            &env,
            "POST",
            &command(&ids[2], "move-to-project"),
            Some(there),
        )
        .await;
        web(&env, "POST", &command(&ids[3], "trash"), None).await;
        web(&env, "POST", &command(&ids[3], "restore-from-trash"), None).await;
    };
    let over_mcp = async {
        for n in 0..4 {
            let made = mcp_ok(
                &env,
                &mina,
                "ticket_create",
                json!({"projectId": here, "title": format!("new {n}")}),
            )
            .await;
            mcp_ok(
                &env,
                &mina,
                "ticket_update",
                json!({"ticketId": made["id"], "expectedRevision": made["revisionNo"], "title": format!("renamed {n}")}),
            )
            .await;
        }
    };
    let reading = async {
        for _ in 0..6 {
            copy.catch_up(&env, &mina, &here, 2).await;
        }
    };
    tokio::join!(on_the_web, over_mcp, reading);
    while copy.catch_up(&env, &mina, &here, 2).await {}

    let now = stored(&env, &here).await;
    assert_eq!(now.len(), 6, "back, untouched and four new ones: {now:?}");
    assert_eq!(copy.tickets, now);
    for kind in [
        "archived",
        "trashed",
        "moved_out",
        "restored_from_trash",
        "created",
    ] {
        let kind = format!("ticket.{kind}");
        assert!(copy.kinds.contains(&kind), "{kind}: {:?}", copy.kinds);
    }

    // A client that stopped before it kept its new position reads the same changes again.
    let mut again = saved;
    while again.catch_up(&env, &mina, &here, 200).await {}
    assert_eq!(again.tickets, now);
    assert_eq!(again.kinds, copy.kinds);
    again.tickets = copy.tickets;
    again.after -= 3;
    again.catch_up(&env, &mina, &here, 200).await;
    assert_eq!(again.tickets, now);

    // Nothing changed: one small answer.
    let args = json!({"projectId": here, "after": again.after});
    let quiet = modern_call(&env.app, &mina, TOOL, args).await;
    assert_eq!(structured(&quiet)["items"], json!([]));
    assert_eq!(structured(&quiet)["nextAfter"], again.after);
    assert!(quiet.bytes.len() < 1024, "{} bytes", quiet.bytes.len());
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_the_person_may_not_see_is_passed_over_without_a_word(pool: PgPool) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (mina, mina_id) = editor(&env, "mina@penfii.test", &here).await;
    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": "secret", "visibility": "PRIVATE", "projectId": here});
    let made = web(&env, "POST", &path, Some(body)).await;
    let channel = made["id"].as_str().unwrap();
    let start = changes(&env, &mina, &here, None, None).await["head"]
        .as_i64()
        .unwrap();

    let open = ticket(&env, &here, "open", None).await;
    let hidden = ticket(&env, &here, "hidden", Some(channel)).await;
    let gone = ticket(&env, &here, "gone", None).await;
    let to = json!({"targetProjectId": there, "expectedRevision": 1});
    let path = format!("/v1/tickets/{gone}/commands/move-to-project");
    web(&env, "POST", &path, Some(to)).await;

    // One entry at a time: the hidden one is an empty page that goes on, and says nothing more.
    let (mut after, mut told, mut empty) = (start, Vec::new(), 0);
    loop {
        let page = changes(&env, &mina, &here, Some(after), Some(1)).await;
        assert!(!page.to_string().contains(&hidden), "{page}");
        let keys: Vec<&String> = page.as_object().unwrap().keys().collect();
        assert_eq!(keys.len(), 5, "{page}");
        let items = page["items"].as_array().unwrap();
        empty += usize::from(items.is_empty());
        told.extend(items.iter().cloned());
        assert!(page["nextAfter"].as_i64().unwrap() > after, "{page}");
        after = page["nextAfter"].as_i64().unwrap();
        if page["hasMore"] == false {
            break;
        }
    }
    let at_once = changes(&env, &mina, &here, Some(start), None).await;
    assert_eq!(at_once["items"], json!(told));
    assert_eq!(at_once["nextAfter"], after);

    // The rule is the one of the WebSocket, asked for each entry of the feed.
    let feed =
        penfii_core::work::project_changes_since(&env.pool, here.parse().unwrap(), start, 200)
            .await
            .unwrap();
    for (person, token) in [
        (mina_id, mina.clone()),
        (
            env.owner_id,
            token_for(&env, &env.owner_cookie, SCOPES).await,
        ),
    ] {
        let mut announced = Vec::new();
        for change in &feed.changes {
            let visible = penfii_core::work::ticket_change_visible(
                &env.pool,
                here.parse().unwrap(),
                change.ticket_id,
                &change.change_kind,
                person,
            );
            if visible.await.unwrap() {
                announced.push(change.change_seq);
            }
        }
        let listed = changes(&env, &token, &here, Some(start), None).await;
        let listed: Vec<i64> = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["changeSeq"].as_i64().unwrap())
            .collect();
        assert_eq!(listed, announced, "{person}");
        assert_eq!(listed.len() == feed.changes.len(), person == env.owner_id);
    }
    // Hidden: the Ticket in the private channel, and what happened to the other one before it left.
    assert_eq!(empty, feed.changes.len() - told.len());
    let kinds: Vec<(&str, &str)> = told
        .iter()
        .map(|item| {
            (
                item["ticketId"].as_str().unwrap(),
                item["kind"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        kinds,
        [
            (open.as_str(), "ticket.created"),
            (&gone, "ticket.moved_out")
        ]
    );

    // Out of a private channel: no entry in the feed, but another access version, and in again the first one.
    let member = format!("/v1/channels/{channel}/members/{mina_id}");
    web(&env, "PUT", &member, Some(json!({"role": "MEMBER"}))).await;
    let inside = changes(&env, &mina, &here, Some(start), None).await;
    assert_eq!(inside["items"].as_array().unwrap().len(), told.len() + 1);
    web(&env, "DELETE", &member, None).await;
    let outside = changes(&env, &mina, &here, Some(after), None).await;
    assert_eq!(outside["items"], json!([]));
    assert_eq!(outside[VERSION], at_once[VERSION]);
    assert_ne!(outside[VERSION], inside[VERSION]);
    let same = changes(&env, &mina, &here, Some(after), None).await;
    assert_eq!(outside, same, "nothing changed");

    // Without a role nothing is said, not even that a position is wrong.
    let grant = format!("/v1/projects/{here}/grants/{mina_id}");
    web(&env, "DELETE", &grant, None).await;
    for position in [start, after, after + 100] {
        assert_eq!(refused(&env, &mina, &here, position).await, "not_found");
    }
    let args = json!({"projectId": here});
    assert_eq!(mcp_err(&env, &mina, TOOL, args).await, "not_found");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_position_the_feed_cannot_continue_is_refused(pool: PgPool) {
    let env = setup(pool).await;
    let owner = token_for(&env, &env.owner_cookie, SCOPES).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let leaves = ticket(&env, &here, "leaves", None).await;
    ticket(&env, &here, "stays", None).await;
    let before = changes(&env, &owner, &here, Some(0), None).await;
    let kept = before["nextAfter"].as_i64().unwrap();
    assert_eq!(before["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        refused(&env, &owner, &here, kept + 1).await,
        "resync_required"
    );
    for wrong in [
        json!({"after": -1}),
        json!({"limit": 0}),
        json!({"limit": 201}),
    ] {
        let mut args = wrong.clone();
        args["projectId"] = json!(here);
        let code = mcp_err(&env, &owner, TOOL, args).await;
        assert_eq!(code, "invalid_arguments", "{wrong}");
    }

    // The permanent deletion of the Project a Ticket went to takes its changes here with it.
    let to = json!({"targetProjectId": there, "expectedRevision": 1});
    let path = format!("/v1/tickets/{leaves}/commands/move-to-project");
    web(&env, "POST", &path, Some(to)).await;
    let path = format!("/v1/projects/{there}/commands/trash");
    web(&env, "POST", &path, None).await;
    let path = format!("/v1/projects/{there}/purge");
    web(&env, "POST", &path, Some(json!({"confirmName": "There"}))).await;
    assert_eq!(refused(&env, &owner, &here, 0).await, "resync_required");
    assert_eq!(refused(&env, &owner, &here, kept).await, "resync_required");
    let mut copy = Copy::new(&env, &owner, &here).await;
    ticket(&env, &here, "after the deletion", None).await;
    assert!(!copy.catch_up(&env, &owner, &here, 50).await);
    assert_eq!(copy.tickets, stored(&env, &here).await);
    assert_eq!(copy.tickets.len(), 2);

    // After `admin-cli after-restore` no position from before is one of this feed, and the access version differs.
    let old = changes(&env, &owner, &here, Some(copy.after), None).await;
    penfii_core::after_restore::run(&env.pool, true)
        .await
        .unwrap();
    for position in [0, kept, copy.after] {
        assert_eq!(
            refused(&env, &owner, &here, position).await,
            "resync_required"
        );
    }
    let new = changes(&env, &owner, &here, None, None).await;
    assert_ne!(new[VERSION], old[VERSION]);
    ticket(&env, &here, "after the restore", None).await;
    let next = changes(&env, &owner, &here, new["nextAfter"].as_i64(), None).await;
    assert_eq!(next["items"].as_array().unwrap().len(), 1, "{next}");
}

async fn channel(env: &Env, name: &str, visibility: &str, project: &str) -> String {
    let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
    let body = json!({"name": name, "visibility": visibility, "projectId": project});
    let made = web(env, "POST", &path, Some(body)).await;
    made["id"].as_str().unwrap().to_owned()
}

async fn mirror(env: &Env, ticket: &str, project: &str) {
    let column: String = sqlx::query_scalar(
        "SELECT id::text FROM penfii.workflow_statuses WHERE project_id = $1::uuid AND is_initial",
    )
    .bind(project)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let path = format!("/v1/tickets/{ticket}/mirrors");
    let body = json!({"projectId": project, "statusId": column});
    web(env, "POST", &path, Some(body)).await;
}

/// The value is about this person and this Project: what others do elsewhere leaves it as it is.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_project_access_version_is_not_moved_by_what_is_none_of_its_business(pool: PgPool) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (mina, _) = editor(&env, "mina@penfii.test", &here).await;
    let version = async || changes(&env, &mina, &here, None, None).await[VERSION].clone();
    let workspace = async || {
        let args = json!({"workspaceId": env.workspace_id});
        mcp_ok(&env, &mina, "workspace_overview", args).await["accessVersion"].clone()
    };
    let secret = channel(&env, "secret", "PRIVATE", &here).await;
    ticket(&env, &here, "hidden", Some(&secret)).await;
    let (first, wide) = (version().await, workspace().await);

    let elsewhere = ticket(&env, &there, "elsewhere", None).await;
    let trash = format!("/v1/tickets/{elsewhere}/commands/trash");
    web(&env, "POST", &trash, None).await;
    assert_eq!(version().await, first, "a Ticket of another Project");
    editor(&env, "jun@penfii.test", &there).await;
    let jun = user_id(&env, "jun@penfii.test").await;
    assert_eq!(version().await, first, "somebody's role elsewhere");
    let path = format!("/v1/workspaces/{}/dms", env.workspace_id);
    let pair = json!({"userIds": [env.owner_id, jun]});
    web(&env, "POST", &path, Some(pair)).await;
    assert_eq!(version().await, first, "a DM of two others");
    let open = channel(&env, "open", "PUBLIC", &here).await;
    assert_eq!(version().await, first, "a public channel");
    ticket(&env, &here, "first in it", Some(&open)).await;
    assert_eq!(version().await, first, "a Ticket in a channel to read");
    ticket(&env, &here, "second hidden", Some(&secret)).await;
    assert_eq!(version().await, first, "another one in the hidden channel");
    project(&env, "New").await;
    assert_eq!(version().await, first, "a new Project");
    assert_ne!(workspace().await, wide, "the Workspace's value moved");
}

/// A private channel with Tickets cannot be deleted for good, because they would be open to the whole Project without an
/// entry in the feed. Where that state exists all the same, the value says that something changed.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_hidden_ticket_that_loses_its_channel_changes_the_project_access_version(pool: PgPool) {
    let env = setup(pool).await;
    let here = project(&env, "Here").await;
    let (mina, _) = editor(&env, "mina@penfii.test", &here).await;
    let secret = channel(&env, "secret", "PRIVATE", &here).await;
    let hidden = ticket(&env, &here, "hidden", Some(&secret)).await;
    let before = changes(&env, &mina, &here, None, None).await;
    let listed = async || {
        let args = json!({"projectId": here, "limit": 50});
        let list = mcp_ok(&env, &mina, "ticket_list", args).await;
        let items = list["items"].as_array().unwrap().clone();
        items.iter().any(|item| item["id"] == *hidden)
    };
    let trash = format!("/v1/channels/{secret}/commands/trash");
    web(&env, "POST", &trash, None).await;
    let purge = format!("/v1/channels/{secret}/purge");
    let key = Uuid::new_v4().to_string();
    let name = Some(json!({"confirmName": "secret"}));
    let refused = rest(&env, "POST", &purge, &env.owner_cookie, Some(&key), name).await;
    assert_eq!(refused.body["code"], "channel_has_bound_tickets");
    let held = changes(&env, &mina, &here, None, None).await;
    assert_eq!(held, before);
    assert!(!listed().await);

    // What the deletion does to the Tickets of a channel it may delete.
    sqlx::query("UPDATE penfii.tickets SET channel_id = NULL WHERE channel_id = $1::uuid")
        .bind(&secret)
        .execute(&env.pool)
        .await
        .unwrap();
    let after = changes(&env, &mina, &here, before["nextAfter"].as_i64(), None).await;
    assert_eq!(after["items"], json!([]), "no entry says it");
    assert_ne!(after[VERSION], before[VERSION]);
    assert!(listed().await);
}

/// A Ticket shown here from another Project: the role there and its channel there decide who sees it here. Without a
/// Mirror here the same changes are none of this Project's business.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn who_may_see_a_ticket_mirrored_here_is_part_of_the_project_access_version(pool: PgPool) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (mina, id) = editor(&env, "mina@penfii.test", &here).await;
    let secret = channel(&env, "secret", "PRIVATE", &there).await;
    let open = ticket(&env, &there, "open", None).await;
    let inside = ticket(&env, &there, "inside", Some(&secret)).await;
    let grant = format!("/v1/projects/{there}/grants/{id}");
    let member = format!("/v1/channels/{secret}/members/{id}");
    let version = async || changes(&env, &mina, &here, None, None).await[VERSION].clone();
    // The values after: the start, out of the channel, in again, out of the Project, in again.
    let round = async || {
        web(&env, "PUT", &grant, Some(json!({"role": "EDITOR"}))).await;
        web(&env, "PUT", &member, Some(json!({"role": "MEMBER"}))).await;
        let mut seen = vec![version().await];
        web(&env, "DELETE", &member, None).await;
        seen.push(version().await);
        web(&env, "PUT", &member, Some(json!({"role": "MEMBER"}))).await;
        seen.push(version().await);
        web(&env, "DELETE", &grant, None).await;
        seen.push(version().await);
        web(&env, "PUT", &grant, Some(json!({"role": "EDITOR"}))).await;
        // Whoever loses the Project also loses its private channels.
        web(&env, "PUT", &member, Some(json!({"role": "MEMBER"}))).await;
        seen.push(version().await);
        seen
    };
    let apart = round().await;
    assert!(apart.iter().all(|value| *value == apart[0]), "{apart:?}");

    mirror(&env, &open, &here).await;
    let shown = round().await;
    assert_eq!(
        [&shown[1], &shown[2], &shown[4]],
        [&shown[0]; 3],
        "its channel is not one here"
    );
    assert_ne!(shown[3], shown[0]);

    mirror(&env, &inside, &here).await;
    let both = round().await;
    assert_eq!([&both[2], &both[4]], [&both[0]; 2]);
    assert_ne!(both[1], both[0]);
    assert_ne!(both[3], both[0]);
    assert_ne!(both[1], both[3]);
}

/// A mirrored Ticket that moves writes no entry here. It leaves the person's sight although another Mirror from the place
/// it goes to is hidden already, and a move between two places they do not know is none of their business.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_mirrored_ticket_that_moves_out_of_sight_changes_the_project_access_version(
    pool: PgPool,
) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (dark, night) = (project(&env, "Dark").await, project(&env, "Night").await);
    let (mina, id) = editor(&env, "mina@penfii.test", &here).await;
    let grant = format!("/v1/projects/{there}/grants/{id}");
    web(&env, "PUT", &grant, Some(json!({"role": "EDITOR"}))).await;
    let shown = ticket(&env, &there, "shown", None).await;
    let neighbour = ticket(&env, &dark, "neighbour", None).await;
    for one in [&shown, &neighbour] {
        mirror(&env, one, &here).await;
    }
    let start = changes(&env, &mina, &here, None, None).await;
    let after_a_move = async |revision: i64, to: &str| {
        let path = format!("/v1/tickets/{shown}/commands/move-to-project");
        let body = json!({"targetProjectId": to, "expectedRevision": revision});
        web(&env, "POST", &path, Some(body)).await;
        let page = changes(&env, &mina, &here, start["nextAfter"].as_i64(), None).await;
        assert_eq!(page["items"], json!([]), "no entry says it");
        let args = json!({"projectId": here});
        let board = mcp_ok(&env, &mina, "board_get", args).await.to_string();
        (page[VERSION].clone(), board.contains(&shown))
    };
    let (in_dark, seen) = after_a_move(1, &dark).await;
    assert_ne!(in_dark, start[VERSION]);
    assert!(!seen);
    assert_eq!(after_a_move(2, &night).await, (in_dark, false));
    let back = (start[VERSION].clone(), true);
    assert_eq!(after_a_move(3, &there).await, back);
}

/// An AI app that follows a Project the way docs/mcp-tools.md says: the position first, then the list page by page, then
/// only what changed. With another `projectAccessVersion` it drops everything and begins again.
struct App<'a> {
    env: &'a Env,
    token: &'a str,
    project: &'a str,
    version: Value,
    copy: Copy,
    /// How often it began.
    starts: u32,
}

impl<'a> App<'a> {
    /// The position and the first page of the list. Returns the cursor of the next page.
    async fn begin(env: &'a Env, token: &'a str, project: &'a str) -> (App<'a>, Value) {
        let start = changes(env, token, project, None, None).await;
        let mut app = App {
            env,
            token,
            project,
            version: start[VERSION].clone(),
            copy: Copy {
                tickets: BTreeMap::new(),
                after: start["nextAfter"].as_i64().unwrap(),
                kinds: Vec::new(),
            },
            starts: 1,
        };
        let next = app.page(Value::Null).await;
        (app, next)
    }

    async fn page(&mut self, cursor: Value) -> Value {
        let args = json!({"projectId": self.project, "limit": 3, "cursor": cursor});
        let page = mcp_ok(self.env, self.token, "ticket_list", args).await;
        for item in page["items"].as_array().unwrap() {
            self.copy.hold(item["id"].as_str().unwrap(), item);
        }
        page["nextCursor"].clone()
    }

    async fn rest_of_the_list(&mut self, mut cursor: Value) {
        while !cursor.is_null() {
            cursor = self.page(cursor).await;
        }
    }

    async fn follow(&mut self) {
        loop {
            let after = Some(self.copy.after);
            let seen = changes(self.env, self.token, self.project, after, Some(4)).await;
            if seen[VERSION] != self.version {
                let starts = self.starts;
                let (again, next) = App::begin(self.env, self.token, self.project).await;
                *self = again;
                self.starts += starts;
                self.rest_of_the_list(next).await;
            } else if !self
                .copy
                .take(self.env, self.token, self.project, &seen)
                .await
            {
                return;
            }
        }
    }
}

/// PFI-328: the pages of `ticket_list` and `project_changes_list` together. A list read while others write misses and
/// repeats Tickets; what changed since the position kept before it makes the copy the one PostgreSQL has, for a member who
/// sees everything and for one who loses a private channel on the way.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_app_that_reads_pages_and_then_changes_has_the_tickets_of_the_database(pool: PgPool) {
    let env = setup(pool).await;
    let (here, there) = (project(&env, "Here").await, project(&env, "There").await);
    let (mina, mina_id) = editor(&env, "mina@penfii.test", &here).await;
    let (jun, jun_id) = editor(&env, "jun@penfii.test", &here).await;
    let secret = channel(&env, "secret", "PRIVATE", &here).await;
    let member = |id: Uuid| format!("/v1/channels/{secret}/members/{id}");
    for id in [mina_id, jun_id] {
        web(&env, "PUT", &member(id), Some(json!({"role": "MEMBER"}))).await;
    }
    let mut ids = Vec::new();
    for n in 0..9 {
        let place = (n % 4 == 1).then_some(secret.as_str());
        ids.push(ticket(&env, &here, &format!("t{n}"), place).await);
    }
    let (mut full, full_next) = App::begin(&env, &mina, &here).await;
    let (mut limited, limited_next) = App::begin(&env, &jun, &here).await;

    // Between two pages: on the web the last Ticket goes to the front, one read goes to the trash, one not read yet
    // leaves the Project; another agent changes one read and makes a new one.
    let agent = token_for(&env, &env.owner_cookie, SCOPES).await;
    let command = |id: &str, word: &str| format!("/v1/tickets/{id}/commands/{word}");
    let front = json!({"ticketId": ids[8], "position": "first"});
    mcp_ok(&env, &agent, "ticket_move", front).await;
    web(&env, "POST", &command(&ids[0], "trash"), None).await;
    let away = json!({"targetProjectId": there, "expectedRevision": 1});
    let path = command(&ids[4], "move-to-project");
    web(&env, "POST", &path, Some(away)).await;
    let renamed = json!({"ticketId": ids[1], "expectedRevision": 1, "title": "renamed"});
    mcp_ok(&env, &agent, "ticket_update", renamed).await;
    let made = json!({"projectId": here, "title": "new"});
    mcp_ok(&env, &agent, "ticket_create", made).await;
    ticket(&env, &here, "new and hidden", Some(&secret)).await;
    full.rest_of_the_list(full_next).await;
    limited.rest_of_the_list(limited_next).await;
    assert_ne!(full.copy.tickets, stored(&env, &here).await);
    assert!(
        !full.copy.tickets.contains_key(&ids[8]),
        "missed by the pages"
    );

    // One loses the channel, and what is in it changes once more.
    web(&env, "DELETE", &member(jun_id), None).await;
    let renamed = json!({"ticketId": ids[5], "expectedRevision": 1, "title": "not for jun"});
    mcp_ok(&env, &agent, "ticket_update", renamed).await;

    full.follow().await;
    limited.follow().await;
    let mut now = stored(&env, &here).await;
    assert_eq!(full.copy.tickets, now);
    assert_eq!((full.starts, limited.starts), (1, 2));
    let hidden: Vec<String> =
        sqlx::query_scalar("SELECT id::text FROM penfii.tickets WHERE channel_id = $1::uuid")
            .bind(&secret)
            .fetch_all(&env.pool)
            .await
            .unwrap();
    assert_eq!(hidden.len(), 3);
    now.retain(|id, _| !hidden.contains(id));
    assert_eq!(limited.copy.tickets, now);

    // From here on both read only what changed.
    let renamed = json!({"ticketId": ids[2], "expectedRevision": 1, "title": "at the end"});
    mcp_ok(&env, &agent, "ticket_update", renamed).await;
    full.follow().await;
    limited.follow().await;
    let mut now = stored(&env, &here).await;
    assert_eq!(full.copy.tickets, now);
    now.retain(|id, _| !hidden.contains(id));
    assert_eq!(limited.copy.tickets, now);
    assert_eq!((full.starts, limited.starts), (1, 2));
}
