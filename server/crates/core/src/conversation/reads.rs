//! Conversation and thread read cursors. Channel reads do not move thread reads.

use penfii_contracts::ReadState;
use serde_json::{Map, Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::Outcome;
use crate::error::CoreError;
use crate::platform;

pub struct UpdateRead {
    pub actor_id: Uuid,
    pub target_id: Uuid,
    pub idempotency_key: String,
    pub generation: i64,
    pub read_through_seq: i64,
    pub scope: String,
    pub observed: bool,
    pub raw: Value,
}

pub struct ManualUnread {
    pub actor_id: Uuid,
    pub target_id: Uuid,
    pub idempotency_key: String,
    pub from_seq: i64,
    pub raw: Value,
}

#[derive(Clone, Copy)]
enum Kind {
    Conversation,
    Thread,
}

impl Kind {
    fn table(self) -> &'static str {
        match self {
            Self::Conversation => "conversation_reads",
            Self::Thread => "thread_reads",
        }
    }

    fn column(self) -> &'static str {
        match self {
            Self::Conversation => "conversation_id",
            Self::Thread => "thread_root_id",
        }
    }

    fn read_kind(self) -> &'static str {
        match self {
            Self::Conversation => "read.update",
            Self::Thread => "thread.read.update",
        }
    }

    fn manual_kind(self) -> &'static str {
        match self {
            Self::Conversation => "read.manual_unread",
            Self::Thread => "thread.read.manual_unread",
        }
    }
}

#[derive(sqlx::FromRow)]
struct ReadRow {
    generation: i64,
    read_through_seq: i64,
    manual_unread_from_seq: Option<i64>,
}

pub async fn get_conversation_read(
    pool: &PgPool,
    user_id: Uuid,
    conversation_id: Uuid,
) -> Result<ReadState, CoreError> {
    let mut tx = pool.begin().await?;
    crate::access::require_read(&mut tx, user_id, conversation_id).await?;
    let state = ensure(&mut tx, Kind::Conversation, conversation_id, user_id).await?;
    tx.commit().await?;
    Ok(state)
}

pub async fn get_thread_read(
    pool: &PgPool,
    user_id: Uuid,
    root_id: Uuid,
) -> Result<ReadState, CoreError> {
    let mut tx = pool.begin().await?;
    super::require_thread_root(&mut tx, user_id, root_id).await?;
    let state = ensure(&mut tx, Kind::Thread, root_id, user_id).await?;
    tx.commit().await?;
    Ok(state)
}

pub async fn update_conversation_read(
    pool: &PgPool,
    cmd: UpdateRead,
) -> Result<Outcome<ReadState>, CoreError> {
    update_read(pool, Kind::Conversation, cmd).await
}

pub async fn update_thread_read(
    pool: &PgPool,
    cmd: UpdateRead,
) -> Result<Outcome<ReadState>, CoreError> {
    update_read(pool, Kind::Thread, cmd).await
}

pub async fn manual_conversation_unread(
    pool: &PgPool,
    cmd: ManualUnread,
) -> Result<Outcome<ReadState>, CoreError> {
    manual_unread(pool, Kind::Conversation, cmd).await
}

pub async fn manual_thread_unread(
    pool: &PgPool,
    cmd: ManualUnread,
) -> Result<Outcome<ReadState>, CoreError> {
    manual_unread(pool, Kind::Thread, cmd).await
}

/// The read position [`ensure_conversation_read`] made, without its lock.
pub(super) async fn conversation_read(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<ReadState, CoreError> {
    let row = sqlx::query_as::<_, ReadRow>(
        "SELECT generation, read_through_seq, manual_unread_from_seq
         FROM penfii.conversation_reads
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .fetch_one(conn)
    .await?;
    Ok(state_from(row))
}

pub(crate) async fn ensure_conversation_read(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<ReadState, CoreError> {
    ensure(conn, Kind::Conversation, conversation_id, user_id).await
}

async fn update_read(
    pool: &PgPool,
    kind: Kind,
    cmd: UpdateRead,
) -> Result<Outcome<ReadState>, CoreError> {
    if cmd.read_through_seq < 0 {
        return Err(CoreError::validation("readThroughSeq is invalid"));
    }
    if cmd.scope != "auto" && cmd.scope != "explicit" {
        return Err(CoreError::validation("scope must be auto or explicit"));
    }
    let mut tx = pool.begin().await?;
    let workspace_id = resolve_target(&mut tx, kind, cmd.actor_id, cmd.target_id).await?;
    if !cmd.observed {
        return Err(CoreError::conflict(
            "read_not_observed",
            "read was not observed",
        ));
    }
    // Before the read row: the order every path that takes both keeps (see `lock_reader`).
    lock_reader(&mut tx, cmd.actor_id, cmd.target_id, false).await?;
    let current = ensure(&mut tx, kind, cmd.target_id, cmd.actor_id).await?;
    let actor = platform::actor_key(cmd.actor_id);
    let digest = platform::fingerprint(kind.read_kind(), &cmd.raw);
    if let Some(outcome) = platform::replay_outcome::<ReadState>(
        &mut tx,
        workspace_id,
        &actor,
        &cmd.idempotency_key,
        kind.read_kind(),
        &digest,
    )
    .await?
    {
        tx.commit().await?;
        return Ok(outcome);
    }
    let sql = if cmd.scope == "auto" {
        format!(
            "UPDATE penfii.{table}
             SET read_through_seq = GREATEST(read_through_seq, $3)
             WHERE {column} = $1 AND user_id = $2 AND generation = $4
               AND (manual_unread_from_seq IS NULL OR $3 < manual_unread_from_seq)
             RETURNING generation, read_through_seq, manual_unread_from_seq",
            table = kind.table(),
            column = kind.column()
        )
    } else {
        format!(
            "UPDATE penfii.{table}
             SET read_through_seq = GREATEST(read_through_seq, $3),
                 manual_unread_from_seq = NULL,
                 generation = generation + 1
             WHERE {column} = $1 AND user_id = $2 AND generation = $4
             RETURNING generation, read_through_seq, manual_unread_from_seq",
            table = kind.table(),
            column = kind.column()
        )
    };
    let updated = sqlx::query_as::<_, ReadRow>(&sql)
        .bind(cmd.target_id)
        .bind(cmd.actor_id)
        .bind(cmd.read_through_seq)
        .bind(cmd.generation)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = updated else {
        return Err(stale_read(&current));
    };
    let state = state_from(row);
    let mut changes = Vec::new();
    if state.read_through_seq > current.read_through_seq
        && read_inbox_items(
            &mut tx,
            kind,
            cmd.target_id,
            cmd.actor_id,
            state.read_through_seq,
        )
        .await?
            > 0
    {
        changes.push(crate::ChangeNotice::Inbox {
            user_id: cmd.actor_id,
        });
    }
    let body =
        serde_json::to_value(&state).map_err(|error| CoreError::Internal(error.to_string()))?;
    platform::complete(
        &mut tx,
        workspace_id,
        &actor,
        &cmd.idempotency_key,
        200,
        &body,
    )
    .await?;
    tx.commit().await?;
    Ok(Outcome {
        http_status: 200,
        value: state,
        changes,
    })
}

/// M48: once a person has read a DM or a thread up to a message, the Inbox items that only said
/// "a new message" (`dm.message`, `thread.reply`) for that message and the ones before it are read
/// too, in the same transaction as the read. Mentions, replies to the person and assignments stay
/// until they are opened or handled.
///
/// It starts from the person's unread items of those two kinds (so its work is bounded by what is
/// unread, not by the length of the conversation) and looks each message up by its primary key,
/// the second part of the item's logical key (`dm:<message>:<user>`, `thread:<message>:<user>`).
/// The lookup is a subquery on purpose: as a join, the planner hashes every message of the
/// conversation instead (EXPLAIN in the fix1 report).
async fn read_inbox_items(
    conn: &mut PgConnection,
    kind: Kind,
    target_id: Uuid,
    user_id: Uuid,
    read_through_seq: i64,
) -> Result<u64, CoreError> {
    let sql = match kind {
        Kind::Conversation => {
            "UPDATE penfii.inbox_items i SET state = 'READ', version = i.version + 1
             WHERE i.recipient_id = $2 AND i.state = 'UNREAD' AND i.notification_kind = 'dm.message'
               AND (SELECT m.stream_seq FROM penfii.messages m
                    WHERE m.id = split_part(i.logical_key, ':', 2)::uuid
                      AND m.conversation_id = $1 AND m.thread_root_id IS NULL) <= $3"
        }
        Kind::Thread => {
            "UPDATE penfii.inbox_items i SET state = 'READ', version = i.version + 1
             WHERE i.recipient_id = $2 AND i.state = 'UNREAD'
               AND i.notification_kind IN ('thread.reply', 'dm.message')
               AND (SELECT m.stream_seq FROM penfii.messages m
                    WHERE m.id = split_part(i.logical_key, ':', 2)::uuid
                      AND m.thread_root_id = $1) <= $3"
        }
    };
    let done = sqlx::query(sql)
        .bind(target_id)
        .bind(user_id)
        .bind(read_through_seq)
        .execute(&mut *conn)
        .await?;
    Ok(done.rows_affected())
}

/// R1: a person's read of a conversation (or a thread) and the delivery of a new-message item to
/// them for it take this lock first, so one of the two always sees what the other did: a read that
/// commits first is seen by the delivery (which then makes the item already read), and a delivery
/// that commits first is seen by the read (which then reads the item). `target_id` is the
/// conversation, or the thread root for a reply.
///
/// A read takes it exclusively, before its read row; a delivery takes it shared. The Inbox handles
/// a batch of events in one transaction, so a delivery may hold several of these locks until the
/// batch commits: shared, two deliveries never wait for each other, and a read holds only its own
/// and waits for no row a delivery writes (deliveries only insert), so the two cannot deadlock.
pub(crate) async fn lock_reader(
    conn: &mut PgConnection,
    user_id: Uuid,
    target_id: Uuid,
    delivery: bool,
) -> Result<(), CoreError> {
    crate::locks::read_marker(conn, user_id, target_id, delivery).await?;
    Ok(())
}

/// Whether `user_id` has already read `message_id` where it is shown: its thread for a reply, its
/// conversation otherwise. A message from where the person marked "unread from here" is not read.
pub(crate) async fn has_read(
    conn: &mut PgConnection,
    user_id: Uuid,
    message_id: Uuid,
) -> Result<bool, CoreError> {
    let covered: Option<bool> = sqlx::query_scalar(
        "SELECT CASE WHEN m.thread_root_id IS NULL
                    THEN COALESCE(r.read_through_seq >= m.stream_seq
                                  AND (r.manual_unread_from_seq IS NULL OR m.stream_seq < r.manual_unread_from_seq), false)
                    ELSE COALESCE(t.read_through_seq >= m.stream_seq
                                  AND (t.manual_unread_from_seq IS NULL OR m.stream_seq < t.manual_unread_from_seq), false)
                END
         FROM penfii.messages m
         LEFT JOIN penfii.conversation_reads r
           ON m.thread_root_id IS NULL AND r.conversation_id = m.conversation_id AND r.user_id = $1
         LEFT JOIN penfii.thread_reads t
           ON m.thread_root_id IS NOT NULL AND t.thread_root_id = m.thread_root_id AND t.user_id = $1
         WHERE m.id = $2",
    )
    .bind(user_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(covered.unwrap_or(false))
}

async fn manual_unread(
    pool: &PgPool,
    kind: Kind,
    cmd: ManualUnread,
) -> Result<Outcome<ReadState>, CoreError> {
    if cmd.from_seq < 0 {
        return Err(CoreError::validation("fromSeq is invalid"));
    }
    let mut tx = pool.begin().await?;
    let workspace_id = resolve_target(&mut tx, kind, cmd.actor_id, cmd.target_id).await?;
    ensure(&mut tx, kind, cmd.target_id, cmd.actor_id).await?;
    let actor = platform::actor_key(cmd.actor_id);
    let digest = platform::fingerprint(kind.manual_kind(), &cmd.raw);
    if let Some(outcome) = platform::replay_outcome::<ReadState>(
        &mut tx,
        workspace_id,
        &actor,
        &cmd.idempotency_key,
        kind.manual_kind(),
        &digest,
    )
    .await?
    {
        tx.commit().await?;
        return Ok(outcome);
    }
    let sql = format!(
        "UPDATE penfii.{table}
         SET manual_unread_from_seq = $3, generation = generation + 1
         WHERE {column} = $1 AND user_id = $2
         RETURNING generation, read_through_seq, manual_unread_from_seq",
        table = kind.table(),
        column = kind.column()
    );
    let row = sqlx::query_as::<_, ReadRow>(&sql)
        .bind(cmd.target_id)
        .bind(cmd.actor_id)
        .bind(cmd.from_seq)
        .fetch_one(&mut *tx)
        .await?;
    let state = state_from(row);
    let body =
        serde_json::to_value(&state).map_err(|error| CoreError::Internal(error.to_string()))?;
    platform::complete(
        &mut tx,
        workspace_id,
        &actor,
        &cmd.idempotency_key,
        200,
        &body,
    )
    .await?;
    tx.commit().await?;
    Ok(Outcome {
        http_status: 200,
        value: state,
        changes: Vec::new(),
    })
}

async fn resolve_target(
    conn: &mut PgConnection,
    kind: Kind,
    user_id: Uuid,
    target_id: Uuid,
) -> Result<Uuid, CoreError> {
    let access = match kind {
        Kind::Conversation => crate::access::require_read(conn, user_id, target_id).await?,
        Kind::Thread => super::require_thread_root(conn, user_id, target_id).await?,
    };
    Ok(access.workspace_id)
}

async fn ensure(
    conn: &mut PgConnection,
    kind: Kind,
    target_id: Uuid,
    user_id: Uuid,
) -> Result<ReadState, CoreError> {
    let insert = format!(
        "INSERT INTO penfii.{table} ({column}, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        table = kind.table(),
        column = kind.column()
    );
    sqlx::query(&insert)
        .bind(target_id)
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    let select = format!(
        "SELECT generation, read_through_seq, manual_unread_from_seq
         FROM penfii.{table}
         WHERE {column} = $1 AND user_id = $2
         FOR UPDATE",
        table = kind.table(),
        column = kind.column()
    );
    let row = sqlx::query_as::<_, ReadRow>(&select)
        .bind(target_id)
        .bind(user_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(state_from(row))
}

fn state_from(row: ReadRow) -> ReadState {
    ReadState {
        generation: row.generation,
        read_through_seq: row.read_through_seq,
        manual_unread_from_seq: row.manual_unread_from_seq,
    }
}

fn stale_read(current: &ReadState) -> CoreError {
    let mut extra = Map::new();
    extra.insert("generation".into(), json!(current.generation));
    extra.insert(
        "manualUnread".into(),
        json!(current.manual_unread_from_seq.is_some()),
    );
    CoreError::conflict_extra("stale_read", "stale read", extra)
}
