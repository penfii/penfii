//! L23: how a list (Inbox, Saved) shows a message: its excerpt with the people it mentions by name
//! and the Tickets and Docs it links by key or title, and where it was written. Everything for a
//! whole list is looked up at once, not per row, and only what the reader may see is named.

use std::collections::{HashMap, HashSet};

use penfii_contracts::MessagePlace;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::CoreError;
use crate::mdderive::{Label, RefKind};

/// The names a set of bodies needs, as one reader may see them.
#[derive(Debug, Default)]
pub(crate) struct Labels {
    users: HashMap<Uuid, String>,
    refs: HashMap<Uuid, String>,
}

impl Labels {
    /// Looks up the names `bodies` refer to: people who are active members of `workspace_id`, Tickets by
    /// their key and Docs by their title where `actor` may see them. Three queries at most.
    pub(crate) async fn for_bodies(
        conn: &mut PgConnection,
        actor: Uuid,
        workspace_id: Uuid,
        bodies: &[&str],
    ) -> Result<Self, CoreError> {
        let mut users = HashSet::new();
        let mut tickets = HashSet::new();
        let mut docs = HashSet::new();
        for body in bodies {
            let derived = crate::mdderive::derive(body);
            users.extend(derived.mentions.iter().map(|m| m.user_id));
            for reference in derived.refs {
                match reference.kind {
                    RefKind::Ticket => {
                        tickets.insert(reference.id);
                    }
                    RefKind::Doc => {
                        docs.insert(reference.id);
                    }
                    RefKind::Record => {}
                }
            }
        }
        let mut labels = Self::default();
        if !users.is_empty() {
            let ids: Vec<Uuid> = users.into_iter().collect();
            labels.users = sqlx::query_as(
                "SELECT u.id, u.display_name FROM penfii.users u
                 JOIN penfii.workspace_members w ON w.user_id = u.id AND w.workspace_id = $2 AND w.state = 'ACTIVE'
                 WHERE u.id = ANY($1)",
            )
            .bind(&ids)
            .bind(workspace_id)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .collect();
        }
        if !tickets.is_empty() {
            let ids: Vec<Uuid> = tickets.into_iter().collect();
            let visible: Vec<Uuid> = crate::visibility::tickets(conn, actor, &ids)
                .await?
                .into_iter()
                .collect();
            for row in sqlx::query("SELECT id, public_key FROM penfii.tickets WHERE id = ANY($1)")
                .bind(&visible)
                .fetch_all(&mut *conn)
                .await?
            {
                labels
                    .refs
                    .insert(row.try_get("id")?, row.try_get("public_key")?);
            }
        }
        if !docs.is_empty() {
            let ids: Vec<Uuid> = docs.into_iter().collect();
            let visible: Vec<Uuid> = crate::visibility::docs(conn, actor, &ids)
                .await?
                .into_iter()
                .collect();
            for row in sqlx::query(
                "SELECT id, title FROM penfii.doc_pages WHERE id = ANY($1) AND deleted_at IS NULL",
            )
            .bind(&visible)
            .fetch_all(&mut *conn)
            .await?
            {
                labels
                    .refs
                    .insert(row.try_get("id")?, row.try_get("title")?);
            }
        }
        Ok(labels)
    }

    /// The text search shows snippets from ([`crate::mdderive::index_text`]), named.
    pub(crate) fn index_text(&self, body: &str, max_bytes: usize) -> String {
        crate::mdderive::excerpt_with_labels(body, max_bytes, |label| self.label(label), true)
    }

    fn label(&self, label: Label) -> Option<&str> {
        match label {
            Label::User(id) => self.users.get(&id).map(String::as_str),
            Label::Ref(reference) => self.refs.get(&reference.id).map(String::as_str),
        }
    }

    /// The plain excerpt of `body`, named, cut to `chars` characters.
    pub(crate) fn excerpt(&self, body: &str, chars: usize) -> String {
        crate::mdderive::excerpt_with_labels(
            body,
            4096,
            |label| match label {
                Label::User(id) => self.users.get(&id).map(String::as_str),
                Label::Ref(reference) => self.refs.get(&reference.id).map(String::as_str),
            },
            false,
        )
        .chars()
        .take(chars)
        .collect()
    }
}

/// Where each of `conversations` is, for a reader who may read a message in it: a channel by its
/// name, or a DM. One query.
pub(crate) async fn conversation_places(
    conn: &mut PgConnection,
    actor: Uuid,
    conversations: &[Uuid],
) -> Result<HashMap<Uuid, (String, Option<String>)>, CoreError> {
    // Only what the person may read now is named: a row can outlive their place in a private channel (a file
    // reminder whose file is also on a Ticket they can open), and a channel's name is not theirs to see then.
    let conversations: Vec<Uuid> = crate::visibility::conversations(conn, actor, conversations)
        .await?
        .into_iter()
        .collect();
    if conversations.is_empty() {
        return Ok(HashMap::new());
    }
    let mut out = HashMap::new();
    for row in sqlx::query(
        "SELECT c.id, c.kind, ch.name FROM penfii.conversations c
         LEFT JOIN penfii.channels ch ON ch.id = c.id WHERE c.id = ANY($1)",
    )
    .bind(&conversations)
    .fetch_all(&mut *conn)
    .await?
    {
        out.insert(
            row.try_get("id")?,
            (row.try_get("kind")?, row.try_get("name")?),
        );
    }
    Ok(out)
}

/// The place of a message in `conversation`, `thread` when it is a reply.
pub(crate) fn place(
    places: &HashMap<Uuid, (String, Option<String>)>,
    conversation: Uuid,
    thread: bool,
) -> Option<MessagePlace> {
    places.get(&conversation).map(|(kind, name)| MessagePlace {
        kind: kind.clone(),
        name: if kind == "CHANNEL" {
            name.clone()
        } else {
            None
        },
        thread,
    })
}
