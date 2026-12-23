//! Whatever takes a person out of a Doc page's audience, the socket of the page they have open is told, and a new
//! connection is refused. The tests of `doc_realtime` hand the socket a `Doc` notice; these make the change through the
//! API, as the product does, run the event consumers as the server does, and look at what the socket of the person who
//! dropped out receives. A cause that publishes nothing leaves that socket silent, which is what shows here (the page of
//! a phone, a tab, a desktop stays on the content until a reload).

use super::board_realtime::{Live, Ws};
use super::doc_realtime::{open_doc, refused};
use super::docs::make_doc;
use super::inbox::member;
use super::{World, call, grant, new_project, workspace};
use axum::http::StatusCode;
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

/// What the socket did after the change.
#[derive(Debug, PartialEq)]
enum Heard {
    /// `doc.gone`, then the socket ended.
    Gone,
    /// The socket ended with no frame (the person's access was announced to every socket they hold).
    Closed,
    /// `doc.changed`: the page is still readable by the person.
    Changed,
    /// Nothing within the limit: the page stays open on content the person may no longer read.
    Silent,
}

async fn heard(ws: &mut Ws) -> Heard {
    match timeout(Duration::from_secs(4), async {
        loop {
            match ws.next().await {
                Some(Ok(WsMessage::Text(text))) => {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    return match frame["type"].as_str() {
                        Some("doc.gone") => Heard::Gone,
                        Some("doc.changed") => Heard::Changed,
                        Some("heartbeat") => continue,
                        other => panic!("unexpected frame {other:?}"),
                    };
                }
                Some(Ok(WsMessage::Ping(_) | WsMessage::Pong(_))) => {}
                _ => return Heard::Closed,
            }
        }
    })
    .await
    {
        Ok(heard) => heard,
        Err(_) => Heard::Silent,
    }
}

struct Scene<'a> {
    world: &'a World,
    live: &'a Live,
    ws: Uuid,
    reader_id: Uuid,
    reader: String,
    project: String,
    page: String,
}

async fn change(scene: &Scene<'_>, method: &str, path: &str, body: Option<Value>) {
    change_all(scene, &[(method, path, body)]).await
}

/// Several writes that the open page hears about together: the notices are published after the last of them.
async fn change_all(scene: &Scene<'_>, writes: &[(&str, &str, Option<Value>)]) {
    for (method, path, body) in writes {
        let (status, value, _) = call(
            &scene.live.app,
            method,
            path,
            Some(&scene.world.owner_cookie),
            None,
            body.clone(),
        )
        .await;
        assert!(status.is_success(), "{method} {path}: {status} {value}");
    }
    // What the event consumers publish, as the server's own loop does.
    let mut registry = penfii_core::consumers::registry(None, Some(scene.live.changes.clone()));
    registry.workspace = Some(scene.ws);
    penfii_core::events::run_until_idle(&scene.world.pool, &registry)
        .await
        .unwrap();
}

/// A person who reads the page through the Project (a direct role, or a Team), the page shared with the Project.
async fn scene<'a>(world: &'a World, live: &'a Live, how: &str) -> Scene<'a> {
    let ws = workspace(world, &format!("doc-audience-{}", Uuid::new_v4())).await;
    let (reader_id, reader) = member(world, ws, "reader").await;
    let (project, _) = new_project(world, ws, "Shared").await;
    let page = match how {
        "restricted" => {
            make_doc(
                world,
                &world.owner_cookie,
                ws,
                "Page",
                json!({"visibility": "RESTRICTED", "participants": [
                    {"userId": world.owner_id, "role": "MANAGER"}, {"userId": reader_id, "role": "EDITOR"}]}),
            )
            .await
        }
        "workspace" => make_doc(world, &world.owner_cookie, ws, "Page", json!({})).await,
        _ => {
            make_doc(
                world,
                &world.owner_cookie,
                ws,
                "Page",
                json!({"visibility": "PROJECT", "scopeProjectId": project, "projectId": project}),
            )
            .await
        }
    };
    if how == "grant" {
        grant(world, &project, reader_id, "EDITOR").await;
    }
    Scene {
        world,
        live,
        ws,
        reader_id,
        reader,
        project,
        page: page["id"].as_str().unwrap().to_owned(),
    }
}

async fn team_in_project(scene: &Scene<'_>, with_reader: bool) -> Uuid {
    let mut members = vec![json!({"userId": scene.world.owner_id, "role": "MANAGER"})];
    if with_reader {
        members.push(json!({"userId": scene.reader_id, "role": "MEMBER"}));
    }
    let (status, team, _) = call(
        &scene.world.app,
        "POST",
        &format!("/v1/workspaces/{}/teams", scene.ws),
        Some(&scene.world.owner_cookie),
        None,
        Some(json!({"name": format!("T {}", Uuid::new_v4()), "members": members})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{team}");
    let team: Uuid = team["id"].as_str().unwrap().parse().unwrap();
    for (method, path, body) in [
        (
            "PUT",
            format!("/v1/projects/{}/teams/{team}", scene.project),
            json!({}),
        ),
        (
            "PUT",
            format!("/v1/projects/{}/teams/{team}/participation", scene.project),
            json!({"role": "EDITOR"}),
        ),
    ] {
        let (status, value, _) = call(
            &scene.world.app,
            method,
            &path,
            Some(&scene.world.owner_cookie),
            None,
            Some(body),
        )
        .await;
        assert!(status.is_success(), "{path}: {status} {value}");
    }
    team
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_cause_that_takes_a_person_out_of_a_pages_audience_tells_their_open_page(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 256).await;
    let mut failures = Vec::new();
    for cause in CAUSES {
        eprintln!("cause: {cause}");
        let (heard, status) = drop_out(world, &live, cause).await;
        let told = matches!(heard, Heard::Gone | Heard::Closed);
        if !told || status != StatusCode::NOT_FOUND {
            failures.push(format!("{cause}: socket {heard:?}, reconnect {status}"));
        }
    }
    live.stop();
    assert!(
        failures.is_empty(),
        "the open page was not told:\n{}",
        failures.join("\n")
    );
}

const CAUSES: &[&str] = &[
    "visibility to private",
    "visibility to another project",
    "visibility narrowed to a team the person is not in",
    "participant removed",
    "taken off and narrowed in one request",
    "direct project role removed",
    "team member removed",
    "team unlinked from the project",
    "team participation cleared",
    "removed from the workspace",
    // A page moved to the trash stays readable (read-only) to the people who could read it, so it is not a cause;
    // erasing it for good is.
    "page erased from the trash",
];

async fn drop_out(world: &World, live: &Live, cause: &str) -> (Heard, StatusCode) {
    let how = match cause {
        "participant removed" => "restricted",
        "taken off and narrowed in one request" => "workspace",
        "visibility to private" | "visibility to another project" => "workspace",
        "team member removed" | "team unlinked from the project" | "team participation cleared" => {
            "project"
        }
        _ => "grant",
    };
    let scene = scene(world, live, how).await;
    // The Team ways in: the person is in a Team that takes part in the Project.
    let team = match cause {
        "team member removed" | "team unlinked from the project" | "team participation cleared" => {
            Some(team_in_project(&scene, true).await)
        }
        "visibility narrowed to a team the person is not in" => {
            Some(team_in_project(&scene, false).await)
        }
        _ => None,
    };
    let page = &scene.page;
    let mut socket = open_doc(live, &scene.reader, page).await;
    match cause {
        "visibility to private" => {
            change(
                &scene,
                "PUT",
                &format!("/v1/docs/{page}/visibility"),
                Some(json!({"visibility": "RESTRICTED"})),
            )
            .await
        }
        "visibility to another project" => {
            let (other, _) = new_project(world, scene.ws, "Other").await;
            change(
                &scene,
                "PUT",
                &format!("/v1/docs/{page}/visibility"),
                Some(json!({"visibility": "PROJECT", "scopeProjectId": other})),
            )
            .await
        }
        "visibility narrowed to a team the person is not in" => {
            let team = team.unwrap();
            change(&scene, "PUT", &format!("/v1/docs/{page}/visibility"), Some(json!({"visibility": "PROJECT", "scopeProjectId": scene.project, "scopeTeamId": team}))).await
        }
        "participant removed" => {
            change(
                &scene,
                "PUT",
                &format!("/v1/docs/{page}/participants"),
                Some(json!({"participants": [{"userId": world.owner_id, "role": "MANAGER"}]})),
            )
            .await
        }
        "taken off and narrowed in one request" => {
            let owner = json!({"userId": world.owner_id, "role": "MANAGER"});
            change(
                &scene,
                "PUT",
                &format!("/v1/docs/{page}/access"),
                Some(json!({"visibility": "RESTRICTED", "participants": [owner],
                    "expected": {"visibility": "WORKSPACE", "participants": [owner]}})),
            )
            .await
        }
        "direct project role removed" => {
            change(
                &scene,
                "DELETE",
                &format!("/v1/projects/{}/grants/{}", scene.project, scene.reader_id),
                None,
            )
            .await
        }
        "team member removed" => {
            change(
                &scene,
                "DELETE",
                &format!(
                    "/v1/workspaces/{}/teams/{}/members/{}",
                    scene.ws,
                    team.unwrap(),
                    scene.reader_id
                ),
                None,
            )
            .await
        }
        "team unlinked from the project" => {
            change(
                &scene,
                "DELETE",
                &format!("/v1/projects/{}/teams/{}", scene.project, team.unwrap()),
                None,
            )
            .await
        }
        "team participation cleared" => {
            change(
                &scene,
                "PUT",
                &format!(
                    "/v1/projects/{}/teams/{}/participation",
                    scene.project,
                    team.unwrap()
                ),
                Some(json!({"role": null})),
            )
            .await
        }
        "removed from the workspace" => {
            change(
                &scene,
                "DELETE",
                &format!("/v1/workspaces/{}/members/{}", scene.ws, scene.reader_id),
                None,
            )
            .await
        }
        "page erased from the trash" => {
            let trash = format!("/v1/docs/{page}");
            let purge = format!("/v1/docs/{page}/purge");
            change_all(&scene, &[("DELETE", &trash, None), ("POST", &purge, None)]).await
        }
        other => panic!("{other}"),
    }
    let heard = heard(&mut socket).await;
    let status = refused(live, Some(&scene.reader), &format!("/v1/ws/docs/{page}")).await;
    (heard, status)
}

/// A change of a person's Workspace role changes what an open page lets them do (an admin manages every page shared with
/// the Workspace), so their open sockets are told as for any other change of access; the page is still theirs to read,
/// so a new connection is accepted and the page reads its rights again.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_change_of_workspace_role_tells_the_open_page_of_the_person(pool: PgPool) {
    let world = &World::new(pool).await;
    let live = Live::start(world, 256).await;
    let ws = workspace(world, &format!("doc-role-{}", Uuid::new_v4())).await;
    let (reader_id, reader) = member(world, ws, "reader").await;
    let page = make_doc(world, &world.owner_cookie, ws, "Page", json!({})).await;
    let page = page["id"].as_str().unwrap().to_owned();
    let mut socket = open_doc(&live, &reader, &page).await;
    let (status, value, _) = call(
        &live.app,
        "PATCH",
        &format!("/v1/workspaces/{ws}/members/{reader_id}"),
        Some(&world.owner_cookie),
        None,
        Some(json!({"role": "ADMIN"})),
    )
    .await;
    assert!(status.is_success(), "{status} {value}");
    assert_eq!(heard(&mut socket).await, Heard::Closed);
    let _again = open_doc(&live, &reader, &page).await;
    live.stop();
}
