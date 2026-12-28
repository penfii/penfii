//! UI-1-S-15: the neighbour of a placement is the next rank as a number. Read as text, "9728" came after "17408".

use super::access::grant_project;
use super::tickets::{board_json, column_keys, state_id};
use super::{World, call, make_ticket, new_project, viewer_cookie};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

const COUNT: usize = 14;

#[derive(Clone, Copy, Debug)]
enum To {
    First,
    Last,
    Before(usize),
    After(usize),
}

impl To {
    fn body(self, ids: &[String]) -> Value {
        match self {
            Self::First => json!({"position":"first"}),
            Self::Last => json!({"position":"last"}),
            Self::Before(at) => json!({"beforeId":ids[at]}),
            Self::After(at) => json!({"afterId":ids[at]}),
        }
    }

    /// The same move on the list a person reads.
    fn apply(self, order: &mut Vec<usize>, mover: usize) {
        order.retain(|n| *n != mover);
        let find = |order: &[usize], n| order.iter().position(|x| *x == n).unwrap();
        let at = match self {
            Self::First => 0,
            Self::Last => order.len(),
            Self::Before(n) => find(order, n),
            Self::After(n) => find(order, n) + 1,
        };
        order.insert(at, mover);
    }
}

/// Every kind of move between many pairs of the `COUNT` cards, the same list each run.
fn moves() -> impl Iterator<Item = (usize, To)> {
    (0..160).filter_map(|i| {
        let mover = (i * 5 + 3) % COUNT;
        let anchor = (i * 3 + i / COUNT + 1) % COUNT;
        let to = match i % 4 {
            0 => To::Before(anchor),
            1 => To::After(anchor),
            2 if i % 8 == 2 => To::First,
            2 => To::Before(anchor),
            _ if i % 8 == 3 => To::Last,
            _ => To::After(anchor),
        };
        (anchor != mover || matches!(to, To::First | To::Last)).then_some((mover, to))
    })
}

struct Board<'a> {
    world: &'a World,
    project: String,
    todo: String,
    ids: Vec<String>,
    keys: Vec<String>,
}

impl Board<'_> {
    async fn send(&self, cookie: &str, mover: usize, to: To, key: &str) {
        let (status, value, _) = call(
            &self.world.app,
            "POST",
            &format!("/v1/tickets/{}/commands/move", self.ids[mover]),
            Some(cookie),
            Some(key),
            Some(to.body(&self.ids)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
    }

    async fn shown(&self) -> Vec<String> {
        column_keys(&board_json(self.world, &self.project).await, &self.todo)
    }

    fn expected(&self, order: &[usize]) -> Vec<String> {
        order.iter().map(|n| self.keys[*n].clone()).collect()
    }
}

async fn board(world: &World) -> Board<'_> {
    let (project, workflow) = new_project(world, world.workspace_id, "Ranks").await;
    let todo = state_id(&workflow, "NOT_STARTED");
    let (mut ids, mut keys) = (Vec::new(), Vec::new());
    for n in 0..COUNT {
        let (status, ticket) = make_ticket(
            world,
            &project,
            &format!("r-{n}"),
            json!({"title":format!("T{n}")}),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{ticket}");
        ids.push(ticket["id"].as_str().unwrap().to_owned());
        keys.push(ticket["key"].as_str().unwrap().to_owned());
    }
    Board {
        world,
        project,
        todo,
        ids,
        keys,
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_card_goes_where_it_is_put_whatever_the_ranks_look_like(pool: PgPool) {
    let world = &World::new(pool).await;
    let board = board(world).await;
    // Ranks on both sides of zero and of each change in the number of digits.
    let ranks = [
        "-1000", "-999", "-2", "0.5", "9", "10", "99", "100", "999", "1000", "9216", "9728.5",
        "10240", "100000",
    ];
    for (n, rank) in ranks.iter().enumerate() {
        sqlx::query(
            "UPDATE penfii.project_ticket_order SET sort_key=$2::numeric WHERE ticket_id=$1::uuid",
        )
        .bind(&board.ids[n])
        .bind(rank)
        .execute(&world.pool)
        .await
        .unwrap();
    }
    let mut order: Vec<usize> = (0..COUNT).collect();
    assert_eq!(board.shown().await, board.expected(&order));
    for (step, (mover, to)) in moves().enumerate() {
        board
            .send(&world.owner_cookie, mover, to, &format!("m-{step}"))
            .await;
        to.apply(&mut order, mover);
        assert_eq!(
            board.shown().await,
            board.expected(&order),
            "step {step}: {mover} {to:?}"
        );
    }

    // The same gap split again and again, until the ranks are spread out anew.
    let version = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT version::int8 FROM penfii.project_ticket_order WHERE ticket_id=$1::uuid",
        )
        .bind(&board.ids[order[0]])
        .fetch_one(&world.pool)
        .await
        .unwrap()
    };
    let (still, a, b) = (order[3], order[4], order[5]);
    let before = version().await;
    let mut now = order.clone();
    for step in 0..50 {
        let mover = if step % 2 == 0 { b } else { a };
        let to = To::After(still);
        board
            .send(&world.owner_cookie, mover, to, &format!("h-{step}"))
            .await;
        to.apply(&mut now, mover);
        assert_eq!(board.shown().await, board.expected(&now), "halving {step}");
    }
    assert!(version().await > before, "the ranks were never spread out");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn two_people_moving_cards_at_once_each_land_next_to_their_neighbour(pool: PgPool) {
    let world = &World::new(pool).await;
    let board = board(world).await;
    let editor = viewer_cookie(world, world.workspace_id, "second@example.com").await;
    grant_project(world, &board.project, "second@example.com", "EDITOR").await;
    let mut order: Vec<usize> = (0..COUNT).collect();
    // 9216 is the ninth rank and 10240 the tenth: both moves look for a neighbour across that line.
    for round in 0..6 {
        let (first, second) = (order[COUNT - 1], order[0]);
        let (one, two) = (To::Before(order[9]), To::After(order[8]));
        let (a, b) = (format!("a-{round}"), format!("b-{round}"));
        tokio::join!(
            board.send(&world.owner_cookie, first, one, &a),
            board.send(&editor, second, two, &b),
        );
        let either = [[(first, one), (second, two)], [(second, two), (first, one)]].map(|turns| {
            let mut after = order.clone();
            for (mover, to) in turns {
                to.apply(&mut after, mover);
            }
            after
        });
        let shown = board.shown().await;
        let held = either.into_iter().find(|o| board.expected(o) == shown);
        order = held.unwrap_or_else(|| panic!("round {round}: {shown:?}"));
    }
}
