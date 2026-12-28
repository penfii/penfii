//! What the live sockets send. A frame tells that something changed, or that the socket is alive; no content travels
//! on a socket.

use serde::Serialize;
use uuid::Uuid;

/// One frame of a live socket. On the wire it is `{"v":1,"type":…}` and the fields of its kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ServerFrame {
    /// Conversation, Project and Doc sockets: still here.
    #[serde(rename = "heartbeat")]
    Heartbeat { heartbeat_sec: u64 },
    /// Conversation socket: the client reads the conversation again.
    #[serde(rename = "resync_required")]
    ResyncRequired,
    #[serde(rename = "conversation.change")]
    ConversationChange {
        conversation_id: Uuid,
        change_seq: i64,
        message_id: Uuid,
        /// `null` when the change log has none.
        message_version: Option<i64>,
        change_kind: String,
    },
    #[serde(rename = "project.ready")]
    ProjectReady {
        project_id: Uuid,
        head_seq: i64,
        heartbeat_sec: u64,
    },
    #[serde(rename = "project.resync_required")]
    ProjectResyncRequired {
        project_id: Uuid,
        /// The number of the change in the Project's feed, when it took one.
        #[serde(skip_serializing_if = "Option::is_none")]
        change_seq: Option<i64>,
        /// Only on a socket of the session whose write caused the change.
        #[serde(skip_serializing_if = "Option::is_none")]
        write_id: Option<String>,
    },
    #[serde(rename = "project.ticket.change")]
    ProjectTicketChange {
        project_id: Uuid,
        ticket_id: Uuid,
        ticket_revision_no: i64,
        change_kind: String,
        change_seq: i64,
        /// As for `ProjectResyncRequired`.
        #[serde(skip_serializing_if = "Option::is_none")]
        write_id: Option<String>,
    },
    #[serde(rename = "doc.ready")]
    DocReady { doc_id: Uuid, heartbeat_sec: u64 },
    #[serde(rename = "doc.changed")]
    DocChanged { doc_id: Uuid },
    #[serde(rename = "doc.gone")]
    DocGone { doc_id: Uuid },
    #[serde(rename = "user.ready")]
    UserReady {
        heartbeat_sec: u64,
        /// Absent when it could not be read.
        #[serde(skip_serializing_if = "Option::is_none")]
        access_version: Option<String>,
    },
    #[serde(rename = "user.heartbeat")]
    UserHeartbeat {
        heartbeat_sec: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        access_version: Option<String>,
    },
    #[serde(rename = "unread.changed")]
    UnreadChanged {
        /// Absent, with the conversations, when it cannot be said which changed.
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<Uuid>,
        #[serde(skip_serializing_if = "Option::is_none")]
        conversation_ids: Option<Vec<Uuid>>,
    },
    #[serde(rename = "inbox.changed")]
    InboxChanged,
    #[serde(rename = "space.changed")]
    SpaceChanged,
    #[serde(rename = "work.changed")]
    WorkChanged { workspace_id: Uuid },
    #[serde(rename = "docs.changed")]
    DocsChanged { workspace_id: Uuid },
}

impl ServerFrame {
    /// The text that goes on the socket.
    pub fn to_wire(&self) -> serde_json::Result<String> {
        #[derive(Serialize)]
        struct Versioned<'a> {
            v: u8,
            #[serde(flatten)]
            frame: &'a ServerFrame,
        }
        serde_json::to_string(&Versioned { v: 1, frame: self })
    }
}
