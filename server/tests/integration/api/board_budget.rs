//! PFI-228: what a large Project costs to read. The web draws only the first cards of a column, so the answer itself
//! must stay small for each card, and the number of statements must not grow with the Tickets.

use serde_json::json;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

use super::docs::api;
use super::{World, call, grant, invite_member, make_ticket, new_project};

/// The statements and the bytes of one read of the Board as the web app lists it.
async fn read_board(world: &World, project: Uuid) -> (usize, usize) {
    let (board, statements) = crate::common::count_statements(penfii_core::work::board(
        &world.pool,
        project,
        world.owner_id,
    ))
    .await;
    let bytes = serde_json::to_vec(&board.unwrap()).unwrap().len();
    (statements, bytes)
}

async fn add_tickets(world: &World, project: Uuid, count: usize) {
    for n in 0..count {
        let (status, _, body) = call(
            &world.app,
            "POST",
            &format!("/v1/projects/{project}/tickets"),
            Some(&world.owner_cookie),
            Some(&Uuid::new_v4().to_string()),
            Some(json!({"title":format!("An ordinary ticket number {n}"),"hierarchyKind":"TASK"})),
        )
        .await;
        assert!(status.is_success(), "{body:?}");
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_board_of_200_tickets_takes_the_statements_of_10_and_under_1000_bytes_a_card(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Budget").await;
    let project = Uuid::parse_str(&project.to_string()).unwrap();
    add_tickets(world, project, 10).await;
    let (few_statements, few_bytes) = read_board(world, project).await;
    add_tickets(world, project, 190).await;
    let (many_statements, many_bytes) = read_board(world, project).await;
    assert!(few_statements > 0, "the statements are counted");
    assert_eq!(many_statements, few_statements);
    let per_card = (many_bytes - few_bytes) / 190;
    println!("{many_statements} statements; {per_card} bytes a card");
    assert!(per_card <= 1000, "{per_card} bytes a card");
}

/// PFI-287: the channels of a Board are asked about together, so twenty of them take the statements of one. The
/// cards a person is shown stay those `channel_allowed` lets them open.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_board_of_20_channels_takes_the_statements_of_1_and_shows_what_the_person_may_read(
    pool: PgPool,
) {
    let world = &World::new(pool).await;
    let ws = world.workspace_id;
    let (project, _) = new_project(world, ws, "Channels").await;
    let (reader, reader_cookie) = invite_member(world, ws, "MEMBER").await;
    grant(world, &project, reader, "EDITOR").await;
    let project_id = Uuid::parse_str(&project).unwrap();

    // A public channel, a private one with the reader, a private one without, and one they were taken out of.
    let mut channels = Vec::new();
    for (name, visibility) in [
        ("open", "PUBLIC"),
        ("member", "PRIVATE"),
        ("closed", "PRIVATE"),
        ("removed", "PRIVATE"),
    ] {
        channels.push(channel_in(world, ws, &project, name, visibility).await);
    }
    for channel in [channels[1], channels[3]] {
        let path = format!("/v1/channels/{channel}/members/{reader}");
        let (status, body) = api(
            world,
            "PUT",
            &world.owner_cookie,
            &path,
            Some(json!({"role": "MEMBER"})),
        )
        .await;
        assert!(status.is_success(), "{body}");
    }
    let path = format!("/v1/channels/{}/members/{reader}", channels[3]);
    let (status, body) = api(world, "DELETE", &world.owner_cookie, &path, None).await;
    assert!(status.is_success(), "{body}");
    for (n, channel) in channels.iter().enumerate() {
        card_in(world, &project, n, *channel).await;
    }
    let shown = || async {
        let (board, statements) = crate::common::count_statements(penfii_core::work::board(
            &world.pool,
            project_id,
            reader,
        ))
        .await;
        let value = serde_json::to_value(board.unwrap()).unwrap();
        (value.to_string(), statements)
    };
    let (board, _) = shown().await;
    for (n, seen) in [true, true, false, false].into_iter().enumerate() {
        assert_eq!(
            board.contains(&format!("card-{n}\"")),
            seen,
            "card-{n}: {board}"
        );
    }
    let (status, _) = api(
        world,
        "GET",
        &reader_cookie,
        &format!("/v1/projects/{project}/board"),
        None,
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK);

    let (_, few) = shown().await;
    for n in 4..20 {
        let channel = channel_in(world, ws, &project, &format!("more-{n}"), "PUBLIC").await;
        card_in(world, &project, n, channel).await;
    }
    let (board, many) = shown().await;
    assert!(board.contains("card-19\""), "{board}");
    assert_eq!(many, few);

    // Out of the Workspace, the same person reads no Board at all.
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE user_id = $1")
        .bind(reader)
        .execute(&world.pool)
        .await
        .unwrap();
    let gone = penfii_core::work::board(&world.pool, project_id, reader).await;
    assert!(
        matches!(gone, Err(penfii_core::CoreError::NotFound)),
        "{gone:?}"
    );
}

async fn channel_in(world: &World, ws: Uuid, project: &str, name: &str, visibility: &str) -> Uuid {
    let (status, body, _) = call(
        &world.app,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        Some(&world.owner_cookie),
        Some(&Uuid::new_v4().to_string()),
        Some(json!({"name": name, "visibility": visibility, "projectId": project})),
    )
    .await;
    assert!(status.is_success(), "{body}");
    body["id"].as_str().unwrap().parse().unwrap()
}

async fn card_in(world: &World, project: &str, n: usize, channel: Uuid) {
    let (status, body) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": format!("card-{n}"), "hierarchyKind": "TASK", "channelId": channel}),
    )
    .await;
    assert!(status.is_success(), "{body}");
}

/// A pool whose connection reports the plan of every statement it runs, with the buffers it touched, as a notice.
async fn explaining_pool(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|connection, _| {
            Box::pin(async move {
                for statement in [
                    "LOAD 'auto_explain'",
                    "SET auto_explain.log_min_duration = 0",
                    "SET auto_explain.log_analyze = on",
                    "SET auto_explain.log_buffers = on",
                    "SET auto_explain.log_timing = off",
                    "SET auto_explain.log_level = notice",
                ] {
                    sqlx::query(statement).execute(&mut *connection).await?;
                }
                Ok(())
            })
        })
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap()
}

/// The shared buffers a plan touched: those of its root node, which include all below it.
fn shared_buffers(plan: &str) -> usize {
    let Some(at) = plan.find("Buffers: shared") else {
        return 0;
    };
    plan[at + "Buffers: shared".len()..]
        .split_whitespace()
        .map_while(|part| {
            let (kind, count) = part.split_once('=')?;
            let digits: String = count.chars().take_while(char::is_ascii_digit).collect();
            matches!(kind, "hit" | "read").then(|| digits.parse::<usize>().unwrap())
        })
        .sum()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_board_of_200_tickets_reads_at_most_4_shared_buffers_a_ticket(pool: PgPool) {
    const TICKETS: usize = 200;
    let world = &World::new(pool).await;
    let (project, _) = new_project(world, world.workspace_id, "Buffers").await;
    let project = Uuid::parse_str(&project.to_string()).unwrap();
    add_tickets(world, project, TICKETS).await;
    // The plans must not depend on whether autovacuum has come by yet.
    sqlx::query("VACUUM (ANALYZE)")
        .execute(&world.pool)
        .await
        .unwrap();
    let explained = explaining_pool(&world.pool).await;
    // Opens the connection, so that only the Board's own statements are captured.
    explained.acquire().await.unwrap().close().await.unwrap();
    let logs = crate::common::capture_logs();
    penfii_core::work::board(&explained, project, world.owner_id)
        .await
        .unwrap();
    let plans: Vec<String> = logs
        .lines()
        .into_iter()
        .filter(|line| line.contains("sqlx::postgres::notice"))
        .collect();
    assert!(!plans.is_empty(), "the plans are reported");
    let total: usize = plans.iter().map(|plan| shared_buffers(plan)).sum();
    assert!(total > 0, "the buffers are reported");
    let costliest = plans
        .iter()
        .max_by_key(|plan| shared_buffers(plan))
        .unwrap();
    println!(
        "{total} shared buffers in {} statements for {TICKETS} Tickets",
        plans.len()
    );
    assert!(
        total <= 4 * TICKETS,
        "{total} shared buffers for {TICKETS} Tickets; the costliest: {costliest}"
    );
}
