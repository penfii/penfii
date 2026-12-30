//! Which Boards show a changed Ticket as a Mirror card, read once for all open sockets, and the sending of notices.

use std::collections::HashSet;
use std::sync::Arc;

use sqlx::PgPool;
use tokio::sync::{OnceCell, broadcast};
use uuid::Uuid;

use super::ChangeNotice;

/// The Projects that hold a Mirror of the Tickets of one batch of notices. The first socket that needs it reads it for
/// every socket and every notice of the batch, so the cost does not grow with the open connections; with no Board of
/// another Project open nothing is read. Notices are sent after the commit, so the read comes after it too: a Mirror
/// placed later than the read shows the Ticket as committed, and its own notice tells its Board. The default knows
/// nothing.
#[derive(Debug, Clone, Default)]
pub struct ShownIn(Option<Arc<Placements>>);

#[derive(Debug)]
struct Placements {
    tickets: Vec<Uuid>,
    /// (Ticket, Project); `None` when the read failed. That is kept too: with no connection to be had, whoever waits for
    /// this read must not wait for one after the other.
    placed: OnceCell<Option<HashSet<(Uuid, Uuid)>>>,
}

impl ShownIn {
    /// Whether the Board of `project_id` may show `ticket_id`. `true` also when that is not known (nothing was asked for,
    /// or the read failed): the socket then asks for itself.
    pub async fn may_include(&self, pool: &PgPool, ticket_id: Uuid, project_id: Uuid) -> bool {
        let Some(batch) = &self.0 else { return true };
        let placed = batch.placed.get_or_init(|| async {
            sqlx::query_as::<_, (Uuid, Uuid)>(
                "SELECT ticket_id, project_id FROM penfii.ticket_mirrors WHERE ticket_id = ANY($1)",
            )
            .bind(&batch.tickets)
            .fetch_all(pool)
            .await
            .ok()
            .map(HashSet::from_iter)
        });
        placed
            .await
            .as_ref()
            .is_none_or(|placed| placed.contains(&(ticket_id, project_id)))
    }
}

/// Tells the open sockets, and whoever else listens in this process, what one command changed. Call it after the commit.
/// Nobody listening is not an error.
pub fn send_changes(
    changes: &broadcast::Sender<ChangeNotice>,
    notices: impl IntoIterator<Item = ChangeNotice>,
) {
    let mut notices: Vec<ChangeNotice> = notices.into_iter().collect();
    let tickets: Vec<Uuid> = notices
        .iter()
        .filter_map(|notice| match notice {
            ChangeNotice::Ticket { ticket_id, .. } => Some(*ticket_id),
            _ => None,
        })
        .collect();
    if !tickets.is_empty() {
        let batch = ShownIn(Some(Arc::new(Placements {
            tickets,
            placed: OnceCell::new(),
        })));
        for notice in &mut notices {
            if let ChangeNotice::Ticket { shown_in, .. } = notice {
                shown_in.clone_from(&batch);
            }
        }
    }
    for notice in notices {
        let _ = changes.send(notice);
    }
}
