//! PFI-228: what a large Project costs to read. The web draws only the first cards of a column, so the answer itself
//! must stay small for each card, and the number of statements must not grow with the Tickets.

use serde_json::json;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

use super::{World, call, new_project};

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
