//! PFI-364: what open sockets ask about a conversation is read once for all that ask at the same moment, and an answer is
//! never older than its question.

use super::board_realtime::{Live, open_user};
use super::{World, channel, invite_member, send};
use crate::common::count_statements;
use axum::http::StatusCode;
use futures_util::{FutureExt, StreamExt};
use penfii_core::ChangeNotice;
use penfii_core::conversation::{Readable, SharedRights, Unknown};
use serde_json::json;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::pin::Pin;
use tokio::time::Duration;
use uuid::Uuid;

fn counted(conversation_id: Uuid) -> Vec<Readable> {
    vec![Readable {
        conversation_id,
        counted: true,
    }]
}

/// Fifty questions that wait at the same time are one statement, and each gets its own person's answer.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn questions_that_wait_together_are_one_read(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let room = channel(world, world.workspace_id, "shared", "PRIVATE").await;
    let (outsider, _) = invite_member(world, world.workspace_id, "MEMBER").await;
    let one = one_connection(&pool).await;
    let rights = SharedRights::default();
    for sockets in [1, 50] {
        // Whoever reads has no connection until every question is asked.
        let held = one.acquire().await.unwrap();
        let mut asked: Vec<_> = (0..sockets)
            .map(|n| {
                let person = if n % 2 == 0 { world.owner_id } else { outsider };
                Box::pin(rights.ask(&one, person, vec![room, Uuid::new_v4()]))
            })
            .collect();
        for question in &mut asked {
            assert!(question.now_or_never().is_none());
        }
        drop(held);
        let (answers, statements) = count_statements(futures_util::future::join_all(asked)).await;
        assert_eq!(statements, 1, "{sockets} sockets");
        for (n, answer) in answers.into_iter().enumerate() {
            let expected = if n % 2 == 0 {
                counted(room)
            } else {
                Vec::new()
            };
            assert_eq!(answer, Ok(expected), "socket {n}");
        }
    }
}

const GATE: i64 = 364;

type Gate = sqlx::pool::PoolConnection<sqlx::Postgres>;

/// The channel of a new Project, and a gate at which reading a Project's people now waits, with the snapshot of the read
/// already taken.
async fn gated_room(world: &World) -> (Uuid, Gate) {
    let (project, _) = super::new_project(world, world.workspace_id, "gate").await;
    let room: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.channels WHERE project_id = $1::uuid LIMIT 1")
            .bind(&project)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    let people: String = sqlx::query_scalar("SELECT pg_get_viewdef('penfii.project_participants')")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION public.gate() RETURNS boolean LANGUAGE plpgsql VOLATILE AS
             $$ BEGIN PERFORM pg_advisory_xact_lock_shared({GATE}); RETURN true; END $$;
         CREATE OR REPLACE VIEW penfii.project_participants AS SELECT v.* FROM ({}) v WHERE public.gate();",
        people.trim_end_matches(';')
    ))
    .execute(&world.pool)
    .await
    .unwrap();
    let mut gate = world.pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(GATE)
        .execute(&mut *gate)
        .await
        .unwrap();
    (room, gate)
}

async fn open(gate: &mut Gate) {
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(GATE)
        .execute(&mut **gate)
        .await
        .unwrap();
}

/// Runs `question` until its read waits at the gate, and says which backend that is.
async fn at_the_gate(mut question: Pin<&mut impl Future>, gate: &mut Gate) -> i32 {
    loop {
        assert!(question.as_mut().now_or_never().is_none(), "it waits");
        let backend: Option<i32> = sqlx::query_scalar(
            "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        )
        .fetch_optional(&mut **gate)
        .await
        .unwrap();
        if let Some(backend) = backend {
            return backend;
        }
    }
}

async fn one_connection(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap()
}

/// One lost connection does not end the sockets that waited for its answer: it is read once more.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_lost_connection_costs_nobody_the_answer(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let (room, mut gate) = gated_room(world).await;
    let one = one_connection(&pool).await;
    let rights = SharedRights::default();
    let held = one.acquire().await.unwrap();
    let mut asked: Vec<_> = (0..6)
        .map(|_| Box::pin(rights.ask(&one, world.owner_id, vec![room])))
        .collect();
    for question in &mut asked {
        assert!(question.now_or_never().is_none());
    }
    drop(held);
    let backend = at_the_gate(asked[0].as_mut(), &mut gate).await;
    sqlx::query("SELECT pg_terminate_backend($1)")
        .bind(backend)
        .execute(&mut *gate)
        .await
        .unwrap();
    let gone = "SELECT NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1)";
    while !sqlx::query_scalar::<_, bool>(gone)
        .bind(backend)
        .fetch_one(&mut *gate)
        .await
        .unwrap()
    {}
    open(&mut gate).await;
    let answers = futures_util::future::join_all(asked).await;
    assert_eq!(answers, vec![Ok(counted(room)); 6]);
}

/// The socket that reads for the others goes away in the middle: they are told that nothing is known instead of waiting
/// for ever, and the next question is read as usual.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_reader_that_goes_away_leaves_nobody_waiting(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let (room, mut gate) = gated_room(world).await;
    let one = one_connection(&pool).await;
    let rights = SharedRights::default();
    let held = one.acquire().await.unwrap();
    let mut reader = Box::pin(rights.ask(&one, world.owner_id, vec![room]));
    let mut other = Box::pin(rights.ask(&one, world.owner_id, vec![room]));
    assert!(reader.as_mut().now_or_never().is_none());
    assert!(other.as_mut().now_or_never().is_none());
    drop(held);
    at_the_gate(reader.as_mut(), &mut gate).await;
    drop(reader);
    assert_eq!(other.await, Err(Unknown));
    open(&mut gate).await;
    assert_eq!(
        rights.ask(&one, world.owner_id, vec![room]).await,
        Ok(counted(room))
    );
}

/// The right is taken away while a read is under way: the question asked before may still get it, the one asked after
/// may not, although it waited for that read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_question_is_never_answered_by_a_read_that_began_before_it(pool: PgPool) {
    let world = &World::new(pool.clone()).await;
    let (room, mut gate) = gated_room(world).await;
    let rights = SharedRights::default();
    let mut before = Box::pin(rights.ask(&pool, world.owner_id, vec![room]));
    at_the_gate(before.as_mut(), &mut gate).await;
    sqlx::query("UPDATE penfii.workspace_members SET state = 'INACTIVE' WHERE user_id = $1")
        .bind(world.owner_id)
        .execute(&mut *gate)
        .await
        .unwrap();
    let mut after = Box::pin(rights.ask(&pool, world.owner_id, vec![room]));
    assert!(after.as_mut().now_or_never().is_none());
    open(&mut gate).await;
    let (before, after) = tokio::join!(before, after);
    assert_eq!(before, Ok(counted(room)), "asked while it was theirs");
    assert_eq!(after, Ok(Vec::new()), "asked after it was taken away");
}

/// Neither a connection that cannot be had nor a statement that fails lets anybody hear of a conversation, and nobody
/// waits for one failure after the other.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_failed_read_is_unknown_to_everyone_who_waited(pool: PgPool) {
    const WAIT: Duration = Duration::from_secs(10);
    let world = &World::new(pool.clone()).await;
    let room = channel(world, world.workspace_id, "failing", "PRIVATE").await;
    let one = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(WAIT)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let rights = SharedRights::default();
    let ask_all = || {
        futures_util::future::join_all((0..6).map(|_| rights.ask(&one, world.owner_id, vec![room])))
    };
    let held = one.acquire().await.unwrap();
    tokio::time::pause();
    let start = tokio::time::Instant::now();
    let answers = ask_all().await;
    let waits = start.elapsed().as_secs_f64() / WAIT.as_secs_f64();
    tokio::time::resume();
    assert_eq!(answers, vec![Err(Unknown); 6]);
    assert_eq!(waits.round(), 1.0, "{waits}");
    drop(held);

    sqlx::query("ALTER TABLE penfii.channels RENAME TO gone")
        .execute(&pool)
        .await
        .unwrap();
    let held = one.acquire().await.unwrap();
    let mut asked = Box::pin(ask_all());
    assert!(asked.as_mut().now_or_never().is_none());
    drop(held);
    let (answers, statements) = count_statements(asked).await;
    assert_eq!(answers, vec![Err(Unknown); 6]);
    assert_eq!(statements, 2, "read once more, and not for each of them");
    sqlx::query("ALTER TABLE penfii.gone RENAME TO channels")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        ask_all().await,
        vec![Ok(counted(room)); 6],
        "a failure is not kept"
    );
}

/// One message with twelve user sockets and four of the conversation open: every one is told, for fewer statements than
/// there are sockets.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_message_costs_no_read_for_each_open_socket(pool: PgPool) {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMessage;
    let world = &World::new(pool).await;
    let room = channel(world, world.workspace_id, "many", "PRIVATE").await;
    let (status, message) = send(world, &world.owner_cookie, room, "one", None, None).await;
    assert_eq!(status, StatusCode::CREATED, "{message}");
    let live = Live::start(world, 64).await;
    let mut people = Vec::new();
    for _ in 0..12 {
        people.push(open_user(&live, &world.owner_cookie).await);
    }
    let mut readers = Vec::new();
    for _ in 0..4 {
        let path = format!("/v1/ws?conversationId={room}");
        let mut ws = super::board_realtime::connect(&live, &world.owner_cookie, &path).await;
        let hello = json!({"v": 1, "type": "hello", "afterChangeSeq": 0}).to_string();
        ws.send(WsMessage::Text(hello.into())).await.unwrap();
        // The stored message, after which the socket listens.
        ws.next().await.unwrap().unwrap();
        readers.push(ws);
    }
    let ((), statements) = count_statements(async {
        live.changes
            .send(ChangeNotice::Conversation {
                conversation_id: room,
                workspace_id: world.workspace_id,
                change_seq: 2,
                message_id: Uuid::new_v4(),
                message_version: 1,
                change_kind: "message.created".into(),
            })
            .unwrap();
        for (sockets, kind) in [
            (&mut readers, "conversation.change"),
            (&mut people, "unread.changed"),
        ] {
            for ws in sockets {
                let frame = super::board_realtime::next_frame(ws)
                    .await
                    .expect("a frame");
                assert_eq!(frame["type"], kind, "{frame}");
            }
        }
    })
    .await;
    assert!((1..12).contains(&statements), "{statements} statements");
    live.stop();
}
