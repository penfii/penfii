//! Telling the people of a Team's channels that the Team was archived or restored.
//!
//! An archived Team's channels are read-only: nothing is posted, edited, deleted or reacted to, until the Team is
//! restored. Which channels are read-only is not in the channel but in the Team's `archivedAt`, which the person's Space
//! carries. This consumer turns the two events into a [`ChangeNotice::Space`] for each person the change can concern (the
//! Team's members, and everyone in one of its channels), so their client reads the Space again and the open channel
//! page swaps its composer for the read-only notice, or back. Publishing twice is harmless, so a redelivered event needs
//! no memory. The notice carries only the person's id.

use sqlx::PgPool;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::events::{EventRow, ExternalConsumer, HandlerFuture};
use crate::platform::ChangeNotice;

pub struct TeamLiveConsumer {
    changes: broadcast::Sender<ChangeNotice>,
}

impl TeamLiveConsumer {
    pub fn new(changes: broadcast::Sender<ChangeNotice>) -> Self {
        Self { changes }
    }
}

impl ExternalConsumer for TeamLiveConsumer {
    fn name(&self) -> &'static str {
        "team_live"
    }

    fn accepts(&self, event_kind: &str) -> bool {
        matches!(event_kind, "team.archived" | "team.restored")
    }

    fn handle<'a>(&'a self, pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(async move {
            let people: Vec<Uuid> = sqlx::query_scalar(
                "SELECT DISTINCT u.user_id FROM (
                     SELECT tm.user_id FROM penfii.team_members tm WHERE tm.team_id = $1
                     UNION
                     SELECT cm.user_id FROM penfii.channel_members cm
                       JOIN penfii.channels ch ON ch.id = cm.channel_id WHERE ch.team_id = $1
                 ) u
                 JOIN penfii.workspace_members wm
                   ON wm.workspace_id = $2 AND wm.user_id = u.user_id AND wm.state = 'ACTIVE'
                 ORDER BY u.user_id",
            )
            .bind(event.target_id)
            .bind(event.workspace_id)
            .fetch_all(pool)
            .await?;
            for user_id in people {
                let _ = self.changes.send(ChangeNotice::Space { user_id });
            }
            Ok(())
        })
    }
}
