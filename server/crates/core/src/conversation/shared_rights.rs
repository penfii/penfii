//! What the open sockets ask about conversations, answered together.
//!
//! One message makes every open socket of its Workspace ask, at almost the same moment, whether its person may hear of the
//! conversation. Asked one by one that is a query for each socket (PFI-364); here the questions that wait at the same
//! time are one query.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Mutex, PoisonError};

use sqlx::pool::PoolConnection;
use sqlx::{PgPool, Postgres};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;

/// A conversation the person may read now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Readable {
    pub conversation_id: Uuid,
    /// The person's side list counts its unread messages ([`access::CHANNEL_COUNTED`]; every direct conversation).
    pub counted: bool,
}

/// The rights could not be read. It says nothing about them, so nobody is told a conversation because of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unknown;

type Answer = Result<Vec<Readable>, Unknown>;

struct Question {
    user_id: Uuid,
    ids: Vec<Uuid>,
    answer: oneshot::Sender<Answer>,
}

/// The most (person, conversation) pairs one read is asked about; what is left waits for the next one.
const PAIRS: usize = 10_000;

/// Reads the rights for all the questions that wait, one read at a time.
///
/// **A question is only answered by a read that began after it was asked.** A read takes the questions first and is sent
/// to PostgreSQL after that, so its snapshot is younger than each of them; a question that comes while it runs waits for
/// the next read. Nothing is kept: a right taken away before the question is never in its answer, exactly as if the
/// socket had asked for itself.
///
/// So many wait for one statement that one lost connection would end all their sockets at once: a statement that failed is
/// sent once more, on another connection, which only makes its snapshot younger. After that, or without a connection, it is
/// [`Unknown`] to everyone who waited for it.
#[derive(Default)]
pub struct SharedRights {
    waiting: Mutex<Vec<Question>>,
    /// Held by the one who reads, for all.
    turn: tokio::sync::Mutex<()>,
}

impl SharedRights {
    /// Which of these conversations the person may read, as of now: a channel by [`access::CHANNEL_READABLE`] and a direct
    /// conversation of theirs, each in a Workspace they are an active member of ([`access::ConvAccess::can_read`]).
    pub async fn ask(&self, pool: &PgPool, user_id: Uuid, ids: Vec<Uuid>) -> Answer {
        let (answer, mut answered) = oneshot::channel();
        self.waiting().push(Question {
            user_id,
            ids,
            answer,
        });
        let _turn = self.turn.lock().await;
        loop {
            match answered.try_recv() {
                Ok(answer) => return answer,
                Err(oneshot::error::TryRecvError::Empty) => self.read(pool).await,
                // Whoever read for this question was cancelled on the way.
                Err(oneshot::error::TryRecvError::Closed) => return Err(Unknown),
            }
        }
    }

    fn waiting(&self) -> std::sync::MutexGuard<'_, Vec<Question>> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One read, for the questions that wait when it has its connection: waiting for one is over for all of them at once.
    async fn read(&self, pool: &PgPool) {
        let conn = pool.acquire().await;
        let questions = {
            let mut waiting = self.waiting();
            let mut pairs = 0;
            let taken = waiting
                .iter()
                .take_while(|question| {
                    let room = pairs < PAIRS;
                    pairs += question.ids.len();
                    room
                })
                .count();
            // Without a connection nobody is left to wait for the next failure.
            let taken = if conn.is_ok() { taken } else { waiting.len() };
            waiting.drain(..taken).collect::<Vec<_>>()
        };
        let read = match conn {
            Ok(conn) => match readable(conn, &questions).await {
                Err(error) => {
                    tracing::warn!(?error, "the rights of open sockets are read once more");
                    match pool.acquire().await {
                        Ok(conn) => readable(conn, &questions).await,
                        Err(error) => Err(error.into()),
                    }
                }
                read => read,
            },
            Err(error) => Err(error.into()),
        };
        if let Err(error) = &read {
            tracing::warn!(
                ?error,
                sockets = questions.len(),
                "the rights of open sockets could not be read"
            );
        }
        for question in questions {
            let answer = match &read {
                Ok(counted) => Ok(question
                    .ids
                    .iter()
                    .filter_map(|id| {
                        counted
                            .get(&(question.user_id, *id))
                            .map(|counted| Readable {
                                conversation_id: *id,
                                counted: *counted,
                            })
                    })
                    .collect()),
                Err(_) => Err(Unknown),
            };
            // A socket that is gone does not take it.
            let _ = question.answer.send(answer);
        }
    }
}

/// The readable ones among the (person, conversation) pairs asked for, and whether each is counted. The connection is
/// given back at the end.
async fn readable(
    mut conn: PoolConnection<Postgres>,
    questions: &[Question],
) -> Result<HashMap<(Uuid, Uuid), bool>, CoreError> {
    // Two tabs of one person ask the same.
    let pairs: BTreeSet<(Uuid, Uuid)> = questions
        .iter()
        .flat_map(|question| question.ids.iter().map(|id| (question.user_id, *id)))
        .collect();
    let (people, ids): (Vec<Uuid>, Vec<Uuid>) = pairs.into_iter().unzip();
    let sql = format!(
        "WITH asked AS MATERIALIZED (SELECT * FROM unnest($1::uuid[], $2::uuid[]) AS a(user_id, conversation_id))
         SELECT a.user_id, ch.id, COALESCE({counted}, false)
         FROM asked a
         JOIN penfii.channels ch ON ch.id = a.conversation_id
         JOIN penfii.conversations c ON c.id = ch.id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = c.workspace_id AND wm.user_id = a.user_id AND wm.state = 'ACTIVE'
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = a.user_id
         WHERE {readable}
         UNION ALL
         SELECT a.user_id, c.id, true
         FROM asked a
         JOIN penfii.dm_members me ON me.conversation_id = a.conversation_id AND me.user_id = a.user_id
         JOIN penfii.conversations c ON c.id = me.conversation_id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = c.workspace_id AND wm.user_id = a.user_id AND wm.state = 'ACTIVE'",
        counted = access::CHANNEL_COUNTED.replace("$2", "a.user_id"),
        readable = access::CHANNEL_READABLE.replace("$2", "a.user_id"),
    );
    let rows: Vec<(Uuid, Uuid, bool)> = sqlx::query_as(&sql)
        .bind(&people)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(person, id, counted)| ((person, id), counted))
        .collect())
}
