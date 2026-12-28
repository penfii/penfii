//! Telling the people whose lists a Ticket can be on that it changed.
//!
//! My Work and Home list the Tickets a person is assigned to, made or follows, across a whole Workspace; no Project
//! socket is open there. This consumer turns `ticket.*` events into a [`ChangeNotice::Work`] for each of those
//! people, for the person a Ticket was taken from, and for the person added to or removed from its watchers, as far
//! as they may read the Ticket where it is now (a trashed one included). Somebody who lost the right to read it is told
//! by the change of their access instead. The notice carries only ids of the person and the Workspace, so publishing
//! twice is harmless and a redelivered event needs no memory.
//!
//! A batch is asked about in one query and sends one notice per Workspace: handled one event at a time, this consumer
//! fell minutes behind steady writes.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use sqlx::PgPool;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::error::CoreError;
use crate::events::{BatchFuture, EventRow, ExternalConsumer, HandlerFuture};
use crate::platform::ChangeNotice;

pub struct WorkLiveConsumer {
    changes: broadcast::Sender<ChangeNotice>,
}

impl WorkLiveConsumer {
    pub fn new(changes: broadcast::Sender<ChangeNotice>) -> Self {
        Self { changes }
    }

    /// Sends what these events tell: one notice per Workspace, with each person once. Nothing is sent on an error.
    async fn tell(&self, pool: &PgPool, events: &[EventRow]) -> Result<(), CoreError> {
        let tickets: Vec<Uuid> = events.iter().map(|event| event.target_id).collect();
        // The person a Ticket had before a change, and the one a watcher change is about, each beside its Ticket.
        let (named_on, named): (Vec<Uuid>, Vec<Uuid>) = events
            .iter()
            .flat_map(|event| {
                [&event.facts["before"]["assigneeId"], &event.facts["userId"]]
                    .into_iter()
                    .filter_map(|id| id.as_str().and_then(|id| Uuid::parse_str(id).ok()))
                    .map(|id| (event.target_id, id))
            })
            .unzip();
        // Every Ticket's followers, filtered in the query that finds them by the set form of
        // `visibility::tickets_in_any_state`.
        let readers: Vec<(Uuid, Uuid)> = sqlx::query_as(&format!(
            "SELECT p.ticket_id, p.user_id FROM (
                 SELECT id AS ticket_id, assignee_id AS user_id FROM penfii.tickets WHERE id = ANY($1)
                 UNION
                 SELECT id, created_by FROM penfii.tickets WHERE id = ANY($1)
                 UNION
                 SELECT target_id, user_id FROM penfii.subscriptions
                   WHERE target_kind = 'TICKET' AND target_id = ANY($1) AND mode <> 'OPT_OUT'
                 UNION
                 SELECT * FROM unnest($2::uuid[], $3::uuid[])
             ) p
             JOIN penfii.tickets t ON t.id = p.ticket_id
             WHERE p.user_id IS NOT NULL AND {readable}",
            readable = crate::visibility::ticket_readable_sql("t", "p.user_id"),
        ))
        .bind(&tickets)
        .bind(&named_on)
        .bind(&named)
        .fetch_all(pool)
        .await?;
        // Every Ticket the query returns is one of `tickets` (`named_on` is taken from the same events), so each has its
        // Workspace here. A Ticket never changes Workspace, so the events of one Ticket agree on it.
        let workspace_of: HashMap<Uuid, Uuid> = events
            .iter()
            .map(|event| (event.target_id, event.workspace_id))
            .collect();
        let mut told: BTreeMap<Uuid, BTreeSet<Uuid>> = BTreeMap::new();
        for (ticket, user) in readers {
            told.entry(workspace_of[&ticket]).or_default().insert(user);
        }
        for (workspace_id, people) in told {
            let _ = self.changes.send(ChangeNotice::Work {
                workspace_id,
                user_ids: people.into_iter().collect::<Vec<_>>().into(),
            });
        }
        Ok(())
    }
}

impl ExternalConsumer for WorkLiveConsumer {
    fn name(&self) -> &'static str {
        "work_live"
    }

    fn accepts(&self, event_kind: &str) -> bool {
        event_kind.starts_with("ticket.")
    }

    fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(self.tell(pool, std::slice::from_ref(event)))
    }

    fn handle_batch<'a>(
        &'a self,
        pool: &'a PgPool,
        events: &'a [EventRow],
    ) -> Option<BatchFuture<'a>> {
        Some(Box::pin(async move {
            let Err(error) = self.tell(pool, events).await else {
                return events.iter().map(|_| Ok(())).collect();
            };
            // One event at a time, so that a failure is its own event's and costs the others nothing.
            tracing::warn!(?error, "a batch of Ticket notices failed");
            let mut results = Vec::with_capacity(events.len());
            for event in events {
                results.push(self.tell(pool, std::slice::from_ref(event)).await);
            }
            results
        }))
    }
}
