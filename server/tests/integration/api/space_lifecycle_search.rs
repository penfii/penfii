//! Search marks what sits in an archived place, and finds it only when asked (PFI-156).

use super::search::{SearchWorld, index_now, search_world};
use super::{World, call, channel, make_ticket, new_project, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn find(
    world: &World,
    sw: &SearchWorld,
    workspace_id: Uuid,
    query: &str,
    kind: &str,
    include_archived: bool,
) -> Value {
    let (status, body, _) = call(
        &sw.app,
        "GET",
        &format!(
            "/v1/workspaces/{workspace_id}/search?q={query}&kind={kind}&limit=50&includeArchived={include_archived}"
        ),
        Some(&world.owner_cookie),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

fn marks(body: &Value) -> Vec<(String, bool)> {
    let mut found: Vec<(String, bool)> = body["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|hit| {
            (
                hit["title"].as_str().unwrap().to_owned(),
                hit["archived"].as_bool().expect("every hit has the mark"),
            )
        })
        .collect();
    found.sort();
    found
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn hits_in_an_archived_project_or_channel_carry_the_mark_and_appear_only_when_asked(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let workspace_id = workspace(world, &format!("al-s1-{}", Uuid::new_v4())).await;
    let (project_id, _) = new_project(world, workspace_id, "Quokkaproject").await;
    let (_, ticket) = make_ticket(
        world,
        &project_id,
        "al-1",
        json!({"title": "quokkaticket roadmap"}),
    )
    .await;
    let _ = ticket;
    let room = channel(world, workspace_id, "quokkaroom", "PUBLIC").await;
    index_now(&sw, workspace_id).await;
    let command = |what: &str, id: &str, action: &str| {
        let path = format!("/v1/{what}/{id}/commands/{action}");
        let app = world.app.clone();
        let cookie = world.owner_cookie.clone();
        async move {
            let (status, body, _) = call(&app, "POST", &path, Some(&cookie), None, None).await;
            assert_eq!(status, StatusCode::OK, "{path}: {body}");
        }
    };

    // Open places: found, no mark.
    let all = find(world, &sw, workspace_id, "quokkaticket", "ticket", false).await;
    assert_eq!(
        marks(&all),
        vec![("quokkaticket roadmap".to_owned(), false)]
    );

    // An archived channel: left out by default, marked when asked for; the Project's hits stay unmarked.
    command("channels", &room.to_string(), "archive").await;
    let default = find(world, &sw, workspace_id, "quokkaroom", "space", false).await;
    assert!(marks(&default).is_empty(), "{default}");
    let asked = find(world, &sw, workspace_id, "quokkaroom", "space", true).await;
    assert_eq!(marks(&asked), vec![("quokkaroom".to_owned(), true)]);
    command("channels", &room.to_string(), "unarchive").await;
    let back = find(world, &sw, workspace_id, "quokkaroom", "space", true).await;
    assert_eq!(marks(&back), vec![("quokkaroom".to_owned(), false)]);

    // An archived Project: itself and its Tickets.
    command("projects", &project_id, "archive").await;
    let hidden = find(world, &sw, workspace_id, "quokkaticket", "ticket", false).await;
    assert!(marks(&hidden).is_empty(), "{hidden}");
    let ticket_hit = find(world, &sw, workspace_id, "quokkaticket", "ticket", true).await;
    assert_eq!(
        marks(&ticket_hit),
        vec![("quokkaticket roadmap".to_owned(), true)]
    );
    let project_hit = find(world, &sw, workspace_id, "quokkaproject", "space", true).await;
    // The Project and the channel it brings along, both archived with it.
    assert_eq!(
        marks(&project_hit),
        vec![
            ("Quokkaproject".to_owned(), true),
            ("Quokkaproject".to_owned(), true)
        ]
    );
    command("projects", &project_id, "unarchive").await;
    let open = find(world, &sw, workspace_id, "quokkaticket", "ticket", true).await;
    assert_eq!(
        marks(&open),
        vec![("quokkaticket roadmap".to_owned(), false)]
    );
}
