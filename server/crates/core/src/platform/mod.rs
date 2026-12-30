//! What commands and write paths share: what a write tells the open screens ([`ChangeNotice`]), command receipts, the
//! context of an Automation step and the Workspace's permission gate.

use sha2::{Digest, Sha256};
use uuid::Uuid;

mod automation_step;
mod permission_gate;
mod receipts;
mod shown_in;
pub use automation_step::{
    STEP_GATE_WAIT, StepGuard, guarded, in_automation_step, in_step, step_gate, step_guard,
};
pub(crate) use permission_gate::permission_admin_gate_of_account;
pub use permission_gate::{
    ChangeOf, access_changed, access_version, permission_admin_gate, permission_admin_lock,
    permission_change_gate, permission_change_lock,
};
pub use receipts::{Claim, actor_key, canonical_json, claim, complete, fingerprint, replay_error};
pub(crate) use receipts::{
    Companion, completed_result, finish, replay, replay_outcome, with_companion, write_companion,
};
pub use shown_in::{ShownIn, send_changes};

#[derive(Debug, Clone)]
pub enum ChangeNotice {
    Conversation {
        conversation_id: Uuid,
        /// The Workspace of the conversation: a user socket drops the notices of Workspaces its person is not in before any query.
        workspace_id: Uuid,
        change_seq: i64,
        message_id: Uuid,
        message_version: i64,
        change_kind: String,
    },
    /// A person's Inbox changed; the user socket tells their client to look again.
    Inbox { user_id: Uuid },
    /// A person lost (or may have lost) access: sockets they hold close, and reopen only if the
    /// next access check passes.
    Access { user_id: Uuid },
    /// A web session of this person ended (signed out, signed out from another device, a changed password, two-step sign-in
    /// turned on, the account disabled). Every open socket of the person looks at its own session at once instead of at
    /// its next timed check; the ones whose session is still live stay. It carries only the person's id.
    Session { user_id: Uuid },
    /// What a person can see changed: the channels (they were put into one, or left one) or the
    /// Docs they take part in (added to or removed from a page's participants). The user socket
    /// tells their client to read its Space and the titles of what it shows again.
    Space { user_id: Uuid },
    /// Many Tickets of a Project changed at once (a Sprint's finished work was archived): the board
    /// of that Project looks again. It carries nobody's data, so it is checked like a Project change.
    Project {
        project_id: Uuid,
        /// The number of this change in the Project's change feed (`project_ticket_changes`) when it took one, like a Mirror
        /// placement does. The Project socket passes it on, so a client that reads the Project again can also move its own
        /// position in the feed past it; without it the next Ticket change would look like a gap. `None` for a change that
        /// has no record in the feed (a Sprint, a workflow or a calendar change): its number is never invented.
        change_seq: Option<i64>,
        /// The browser's mark of the write that caused this (`X-Penfii-Write-Id`), when a request carried one: the
        /// Project socket passes it on, so the tab that wrote, and read again after the answer, can tell its own echo.
        write_id: Option<WriteId>,
    },
    /// A Ticket that can be on these people's lists (My Work, Home) changed. The user socket tells their client to read
    /// the lists again; it carries no Ticket.
    /// One notice for all the people of one event: a bulk change must not fill the channel and make every socket lag.
    Work {
        workspace_id: Uuid,
        user_ids: std::sync::Arc<[Uuid]>,
    },
    /// The Doc tree of a Workspace changed at these pages (made, renamed, moved, trashed, restored). Each user socket
    /// tells its client only when the person may read one of them, live or in the trash.
    DocTree {
        workspace_id: Uuid,
        page_ids: std::sync::Arc<[Uuid]>,
    },
    /// A Doc page changed in a way a reader of it sees (its saved content or title, its width, who may read it, its
    /// Versions, or that it was deleted). It carries nothing of the page: the socket of an open page tells the client
    /// to read it again, and the read is the permission check.
    Doc { page_id: Uuid },
    Ticket {
        project_id: Uuid,
        change_seq: i64,
        ticket_id: Uuid,
        ticket_revision_no: i64,
        change_kind: String,
        /// As for `Project`.
        write_id: Option<WriteId>,
        /// The other Projects whose Boards show this Ticket; [`send_changes`] fills it.
        shown_in: ShownIn,
    },
}

/// A browser tab's random mark of one write (`X-Penfii-Write-Id`), bound to the session that sent it. It names no
/// person or record. The Project socket shows it only on the frames it sends to that same session ([`Self::for_session`]):
/// the frames every other recipient gets are the frames without a mark. Shown to everyone, a member who saw another
/// person's mark could send it with a write of their own and make that person's tab take the change for its own echo,
/// so that its screen would not read it.
#[derive(Clone, PartialEq, Eq)]
pub struct WriteId {
    id: std::sync::Arc<str>,
    /// SHA-256 of the session token. It never leaves the server.
    session: [u8; 32],
}

impl WriteId {
    /// The mark `id` of a request made with the session `session_token`.
    pub fn new(id: impl Into<std::sync::Arc<str>>, session_token: &str) -> Self {
        Self {
            id: id.into(),
            session: session_key(session_token),
        }
    }

    /// The mark as a socket opened with `session_token` may show it: only to the session that sent it.
    pub fn for_session(&self, session_token: &str) -> Option<&str> {
        (!session_token.is_empty() && self.session == session_key(session_token))
            .then_some(&*self.id)
    }
}

impl std::fmt::Debug for WriteId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("WriteId").field(&self.id).finish()
    }
}

fn session_key(session_token: &str) -> [u8; 32] {
    Sha256::digest(session_token.as_bytes()).into()
}
