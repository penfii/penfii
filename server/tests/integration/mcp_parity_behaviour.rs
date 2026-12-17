//! The behaviour table: one row per tool/route pair, run on both interfaces on the same state, compared by what they
//! mean (owner rule, 2026-12-15): the same refusal family (missing, refused, conflict, invalid), the same business
//! outcome and the same side effects (audit, inbox, activity, domain events, search and realtime outbox), and a keyed
//! create that replays once.
//!
//! A new tool/route pair joins by adding a `Row` to `rows()`; nothing else changes. The schema side of the same table
//! (revision tokens, idempotency keys, text fields, limits, fields, filters) is `crates/mcp/src/parity_table.rs`.
//! Runtime: one test, a few seconds (a database, no browser, no search index).
//!
//! Protocol-specific codes may differ (`validation` on HTTP, `invalid_arguments` in MCP); the family may not.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{
    Env, add_member, modern_call, modern_list, rest, setup, structured, token_for, tool_destructive,
};
use crate::mcp_support::set_policy;

const SCOPES: &str = "workspace:read member:read ticket:read ticket:write project:read project:write \
    conversation:read conversation:write doc:read doc:write file:read file:write team:write plan:read plan:write \
    doc:delete admin:read";

/// What an answer means, whatever its protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Family {
    Ok,
    /// Not there, or not visible to the caller (hidden = missing).
    Missing,
    /// Seen but not allowed.
    Refused,
    /// The revision or version the caller sent is out of date.
    Conflict,
    /// The input itself is wrong.
    Invalid,
    /// Anything else, with its code: two interfaces must still agree on it.
    Other(String),
}

fn family(code: &str) -> Family {
    match code {
        "not_found" => Family::Missing,
        "forbidden" | "policy_denied" => Family::Refused,
        "validation" | "invalid_arguments" => Family::Invalid,
        c if c.contains("conflict") => Family::Conflict,
        c if c.contains("invalid") || c.ends_with("_empty") => Family::Invalid,
        other => Family::Other(other.to_string()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Actor {
    Owner,
    /// A Workspace MEMBER with no grant on anything of the fixture.
    Outsider,
}

/// What the fixture made; ids and current revisions the rows address.
struct Fx {
    workspace: String,
    owner: String,
    project: String,
    ticket: String,
    ticket_rev: i64,
    hidden_ticket: String,
    doc: String,
    doc_rev: i64,
    hidden_doc: String,
    /// A Doc the delete and visibility rows use up.
    spare_doc: String,
    channel: String,
    private_channel: String,
    message: String,
    message_version: i64,
    /// A message in the private Channel.
    private_message: String,
}

/// The two calls of a row, built for one text (rows with `text` run again for each bad text).
struct Call {
    args: Value,
    body: Option<Value>,
}

struct Row {
    name: &'static str,
    tool: &'static str,
    method: &'static str,
    path: fn(&Fx) -> String,
    actor: Actor,
    /// The family both interfaces must answer with.
    expect: Family,
    build: fn(&Fx, &str) -> Call,
    /// The row has a text field: it is also run with texts that both interfaces must refuse the same way.
    text: bool,
    /// A create that takes an idempotency key: the tool's second call with the same key replays (no new rows).
    keyed: bool,
}

fn md(text: &str) -> Value {
    json!({"format": "markdown", "value": text})
}

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", &Uuid::new_v4().to_string()[..8])
}

#[allow(clippy::too_many_lines)]
fn rows() -> Vec<Row> {
    vec![
        // ---- reads: hidden = missing, on both interfaces
        Row {
            name: "a hidden Ticket is missing to read",
            tool: "ticket_get",
            method: "GET",
            path: |fx| format!("/v1/tickets/{}", fx.hidden_ticket),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, _| Call {
                args: json!({"ticketId": fx.hidden_ticket}),
                body: None,
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "a restricted Doc is missing to read",
            tool: "doc_get",
            method: "GET",
            path: |fx| format!("/v1/docs/{}", fx.hidden_doc),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, _| Call {
                args: json!({"docId": fx.hidden_doc}),
                body: None,
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "a private Channel's messages are missing to read",
            tool: "message_list",
            method: "GET",
            path: |fx| format!("/v1/conversations/{}/messages", fx.private_channel),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, _| Call {
                args: json!({"conversationId": fx.private_channel}),
                body: None,
            },
            text: false,
            keyed: false,
        },
        // ---- writes the caller may not make: the same refusal
        Row {
            name: "commenting a hidden Ticket is missing",
            tool: "ticket_comment",
            method: "POST",
            path: |fx| format!("/v1/tickets/{}/comments", fx.hidden_ticket),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, text| Call {
                args: json!({"ticketId": fx.hidden_ticket, "body": md(text)}),
                body: Some(json!({"bodyMd": text})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "updating a hidden Ticket is missing",
            tool: "ticket_update",
            method: "PATCH",
            path: |fx| format!("/v1/tickets/{}", fx.hidden_ticket),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, _| Call {
                args: json!({"ticketId": fx.hidden_ticket, "expectedRevision": 1, "title": "x"}),
                body: Some(json!({"expectedRevision": 1, "title": "x"})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "commenting a restricted Doc is missing",
            tool: "doc_comment_create",
            method: "POST",
            path: |fx| format!("/v1/docs/{}/comments", fx.hidden_doc),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, text| Call {
                args: json!({"docId": fx.hidden_doc, "body": md(text)}),
                body: Some(json!({"bodyMd": text})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "saving a restricted Doc is missing",
            tool: "doc_save",
            method: "PUT",
            path: |fx| format!("/v1/docs/{}/content", fx.hidden_doc),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, text| Call {
                args: json!({"docId": fx.hidden_doc, "expectedRevision": 1, "title": "t", "content": md(text)}),
                body: Some(json!({"expectedRevisionNo": 1, "title": "t", "contentMd": text})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "sending into a private Channel is missing",
            tool: "message_send",
            method: "POST",
            path: |fx| format!("/v1/conversations/{}/messages", fx.private_channel),
            actor: Actor::Outsider,
            expect: Family::Missing,
            build: |fx, text| Call {
                args: json!({"conversationId": fx.private_channel, "body": md(text)}),
                body: Some(json!({"bodyMd": text})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "editing someone else's message is refused the same way",
            tool: "message_edit",
            method: "PATCH",
            path: |fx| format!("/v1/messages/{}", fx.message),
            actor: Actor::Outsider,
            expect: Family::Other(String::new()), // filled from the route: any family, but the same on both
            build: |fx, _| Call {
                args: json!({"messageId": fx.message, "expectedVersion": fx.message_version, "body": md("mine now")}),
                body: Some(json!({"expectedVersion": fx.message_version, "bodyMd": "mine now"})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "deleting someone else's message is refused the same way",
            tool: "message_delete",
            method: "DELETE",
            path: |fx| format!("/v1/messages/{}", fx.message),
            actor: Actor::Outsider,
            expect: Family::Other(String::new()),
            build: |fx, _| Call {
                args: json!({"messageId": fx.message}),
                body: None,
            },
            text: false,
            keyed: false,
        },
        // ---- a stale revision is a conflict, not an invalid input
        Row {
            name: "a stale Ticket revision conflicts",
            tool: "ticket_update",
            method: "PATCH",
            path: |fx| format!("/v1/tickets/{}", fx.ticket),
            actor: Actor::Owner,
            expect: Family::Conflict,
            build: |fx, _| Call {
                args: json!({"ticketId": fx.ticket, "expectedRevision": fx.ticket_rev + 40, "title": "stale"}),
                body: Some(json!({"expectedRevision": fx.ticket_rev + 40, "title": "stale"})),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "a stale Doc revision conflicts",
            tool: "doc_save",
            method: "PUT",
            path: |fx| format!("/v1/docs/{}/content", fx.doc),
            actor: Actor::Owner,
            expect: Family::Conflict,
            build: |fx, _| Call {
                args: json!({"docId": fx.doc, "expectedRevision": fx.doc_rev + 40, "title": "t", "content": md("x")}),
                body: Some(
                    json!({"expectedRevisionNo": fx.doc_rev + 40, "title": "t", "contentMd": "x"}),
                ),
            },
            text: false,
            keyed: false,
        },
        Row {
            name: "a stale message version conflicts",
            tool: "message_edit",
            method: "PATCH",
            path: |fx| format!("/v1/messages/{}", fx.message),
            actor: Actor::Owner,
            expect: Family::Conflict,
            build: |fx, _| Call {
                args: json!({"messageId": fx.message, "expectedVersion": fx.message_version + 40, "body": md("stale")}),
                body: Some(json!({"expectedVersion": fx.message_version + 40, "bodyMd": "stale"})),
            },
            text: false,
            keyed: false,
        },
        // ---- text fields with bad text: refused alike (the same limits are in the parity table's schema check)
        Row {
            name: "a Ticket description with bad text",
            tool: "ticket_update",
            method: "PATCH",
            path: |fx| format!("/v1/tickets/{}", fx.ticket),
            actor: Actor::Owner,
            expect: Family::Invalid,
            build: |fx, text| Call {
                args: json!({"ticketId": fx.ticket, "expectedRevision": fx.ticket_rev, "description": md(text)}),
                body: Some(json!({"expectedRevision": fx.ticket_rev, "descriptionMd": text})),
            },
            text: true,
            keyed: false,
        },
        Row {
            name: "a Doc's content with bad text",
            tool: "doc_save",
            method: "PUT",
            path: |fx| format!("/v1/docs/{}/content", fx.doc),
            actor: Actor::Owner,
            expect: Family::Invalid,
            build: |fx, text| Call {
                args: json!({"docId": fx.doc, "expectedRevision": fx.doc_rev, "title": "t", "content": md(text)}),
                body: Some(
                    json!({"expectedRevisionNo": fx.doc_rev, "title": "t", "contentMd": text}),
                ),
            },
            text: true,
            keyed: false,
        },
        Row {
            name: "an edited message with bad text",
            tool: "message_edit",
            method: "PATCH",
            path: |fx| format!("/v1/messages/{}", fx.message),
            actor: Actor::Owner,
            expect: Family::Invalid,
            build: |fx, text| Call {
                args: json!({"messageId": fx.message, "expectedVersion": fx.message_version, "body": md(text)}),
                body: Some(json!({"expectedVersion": fx.message_version, "bodyMd": text})),
            },
            text: true,
            keyed: false,
        },
        // ---- creates: the same outcome and side effects, and a keyed create replays once
        Row {
            name: "a Ticket comment",
            tool: "ticket_comment",
            method: "POST",
            path: |fx| format!("/v1/tickets/{}/comments", fx.ticket),
            actor: Actor::Owner,
            expect: Family::Ok,
            build: |fx, text| Call {
                args: json!({"ticketId": fx.ticket, "body": md(text), "idempotencyKey": unique("tc")}),
                body: Some(json!({"bodyMd": text})),
            },
            text: true,
            keyed: true,
        },
        Row {
            name: "a Doc comment",
            tool: "doc_comment_create",
            method: "POST",
            path: |fx| format!("/v1/docs/{}/comments", fx.doc),
            actor: Actor::Owner,
            expect: Family::Ok,
            build: |fx, text| Call {
                args: json!({"docId": fx.doc, "body": md(text), "idempotencyKey": unique("dc")}),
                body: Some(json!({"bodyMd": text})),
            },
            text: true,
            keyed: true,
        },
        Row {
            name: "a message in a Channel",
            tool: "message_send",
            method: "POST",
            path: |fx| format!("/v1/conversations/{}/messages", fx.channel),
            actor: Actor::Owner,
            expect: Family::Ok,
            build: |fx, text| Call {
                args: json!({"conversationId": fx.channel, "body": md(text), "idempotencyKey": unique("ms")}),
                body: Some(json!({"bodyMd": text})),
            },
            text: true,
            keyed: true,
        },
        Row {
            name: "a Label",
            tool: "label_create",
            method: "POST",
            path: |fx| format!("/v1/projects/{}/labels", fx.project),
            actor: Actor::Owner,
            expect: Family::Ok,
            build: |fx, _| {
                let name = unique("lbl");
                Call {
                    args: json!({"projectId": fx.project, "name": name, "idempotencyKey": unique("lb")}),
                    body: Some(json!({"name": name})),
                }
            },
            text: false,
            keyed: true,
        },
    ]
}

/// A row with no text and no key: the shape of most of the table.
fn plain(
    name: &'static str,
    tool: &'static str,
    method: &'static str,
    path: fn(&Fx) -> String,
    actor: Actor,
    expect: Family,
    build: fn(&Fx, &str) -> Call,
) -> Row {
    Row {
        name,
        tool,
        method,
        path,
        actor,
        expect,
        build,
        text: false,
        keyed: false,
    }
}

/// A read of a Ticket the actor cannot see: `args` is the tool's argument object for that Ticket.
fn hidden_ticket_read(name: &'static str, tool: &'static str, path: fn(&Fx) -> String) -> Row {
    plain(
        name,
        tool,
        "GET",
        path,
        Actor::Outsider,
        Family::Missing,
        |fx, _| Call {
            args: json!({"ticketId": fx.hidden_ticket}),
            body: None,
        },
    )
}

fn hidden_doc_read(name: &'static str, tool: &'static str, path: fn(&Fx) -> String) -> Row {
    plain(
        name,
        tool,
        "GET",
        path,
        Actor::Outsider,
        Family::Missing,
        |fx, _| Call {
            args: json!({"docId": fx.hidden_doc}),
            body: None,
        },
    )
}

/// Rows added with the sweep of 2026-12-15: reads and writes of the other areas, by the same rule.
fn more_rows() -> Vec<Row> {
    vec![
        hidden_ticket_read(
            "a hidden Ticket's comments are missing",
            "ticket_comments_list",
            |fx| format!("/v1/tickets/{}/comments", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's activity is missing",
            "ticket_activity_list",
            |fx| format!("/v1/tickets/{}/activity", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's revisions are missing",
            "ticket_revisions_list",
            |fx| format!("/v1/tickets/{}/revisions", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's children are missing",
            "ticket_children_list",
            |fx| format!("/v1/tickets/{}/children", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's child candidates are missing",
            "ticket_child_candidates",
            |fx| format!("/v1/tickets/{}/child-candidates", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's references are missing",
            "ticket_references_list",
            |fx| format!("/v1/tickets/{}/references", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's attachments are missing",
            "ticket_attachment_list",
            |fx| format!("/v1/tickets/{}/attachments", fx.hidden_ticket),
        ),
        hidden_ticket_read(
            "a hidden Ticket's dependencies are missing",
            "dependency_list",
            |fx| format!("/v1/tickets/{}/dependencies", fx.hidden_ticket),
        ),
        hidden_doc_read(
            "a restricted Doc's comments are missing",
            "doc_comment_list",
            |fx| format!("/v1/docs/{}/comments", fx.hidden_doc),
        ),
        hidden_doc_read(
            "a restricted Doc's versions are missing",
            "doc_version_list",
            |fx| format!("/v1/docs/{}/versions", fx.hidden_doc),
        ),
        hidden_doc_read(
            "a restricted Doc's participants are missing",
            "doc_participants",
            |fx| format!("/v1/docs/{}/participants", fx.hidden_doc),
        ),
        plain(
            "a private Channel is missing to read",
            "conversation_get",
            "GET",
            |fx| format!("/v1/conversations/{}", fx.private_channel),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"conversationId": fx.private_channel}),
                body: None,
            },
        ),
        plain(
            "a private Channel's members are missing",
            "channel_members_list",
            "GET",
            |fx| format!("/v1/channels/{}/members", fx.private_channel),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"channelId": fx.private_channel}),
                body: None,
            },
        ),
        // Writes on what the actor cannot see.
        plain(
            "a hidden Ticket's trash command is missing",
            "ticket_trash",
            "POST",
            |fx| format!("/v1/tickets/{}/commands/trash", fx.hidden_ticket),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"ticketId": fx.hidden_ticket}),
                body: Some(json!({})),
            },
        ),
        plain(
            "a dependency on a hidden Ticket is missing",
            "dependency_add",
            "POST",
            |fx| format!("/v1/tickets/{}/dependencies", fx.hidden_ticket),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"ticketId": fx.hidden_ticket, "predecessorId": fx.ticket}),
                body: Some(json!({"predecessorId": fx.ticket})),
            },
        ),
        plain(
            "changing a restricted Doc's visibility is missing",
            "doc_set_visibility",
            "PUT",
            |fx| format!("/v1/docs/{}/visibility", fx.hidden_doc),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| Call {
                args: json!({"docId": fx.hidden_doc, "visibility": "WORKSPACE"}),
                body: Some(json!({"visibility": "WORKSPACE"})),
            },
        ),
        plain(
            "deleting a restricted Doc is missing",
            "doc_delete",
            "DELETE",
            |fx| format!("/v1/docs/{}", fx.hidden_doc),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"docId": fx.hidden_doc}),
                body: None,
            },
        ),
        plain(
            "reacting in a private Channel is missing",
            "message_react",
            "PUT",
            |fx| format!("/v1/messages/{}/reactions", fx.private_message),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"messageId": fx.private_message, "emoji": "👍"}),
                body: Some(json!({"emoji": "👍"})),
            },
        ),
        plain(
            "a message history in a private Channel is missing",
            "message_history",
            "GET",
            |fx| format!("/v1/messages/{}/history", fx.private_message),
            Actor::Outsider,
            Family::Missing,
            |fx, _| Call {
                args: json!({"messageId": fx.private_message}),
                body: None,
            },
        ),
        // Writes the owner may make, each on its own fixture: the same outcome and the same side effects.
        plain(
            "a Ticket update",
            "ticket_update",
            "PATCH",
            |fx| format!("/v1/tickets/{}", fx.ticket),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"ticketId": fx.ticket, "expectedRevision": fx.ticket_rev, "title": "Renamed", "priority": "HIGH"}),
                body: Some(
                    json!({"expectedRevision": fx.ticket_rev, "title": "Renamed", "priority": "HIGH"}),
                ),
            },
        ),
        plain(
            "a Doc save",
            "doc_save",
            "PUT",
            |fx| format!("/v1/docs/{}/content", fx.doc),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"docId": fx.doc, "expectedRevision": fx.doc_rev, "title": "Saved", "content": md("new text")}),
                body: Some(
                    json!({"expectedRevisionNo": fx.doc_rev, "title": "Saved", "contentMd": "new text"}),
                ),
            },
        ),
        plain(
            "a message edit",
            "message_edit",
            "PATCH",
            |fx| format!("/v1/messages/{}", fx.message),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"messageId": fx.message, "expectedVersion": fx.message_version, "body": md("edited")}),
                body: Some(json!({"expectedVersion": fx.message_version, "bodyMd": "edited"})),
            },
        ),
        plain(
            "a reaction",
            "message_react",
            "PUT",
            |fx| format!("/v1/messages/{}/reactions", fx.message),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"messageId": fx.message, "emoji": "👍"}),
                body: Some(json!({"emoji": "👍"})),
            },
        ),
        plain(
            "a Project change",
            "project_update",
            "PATCH",
            |fx| format!("/v1/projects/{}", fx.project),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"projectId": fx.project, "estimateUnit": "POINTS"}),
                body: Some(json!({"estimateUnit": "POINTS"})),
            },
        ),
        plain(
            "a Channel change",
            "channel_update",
            "PATCH",
            |fx| format!("/v1/channels/{}", fx.channel),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"channelId": fx.channel, "allowMemberInvites": true}),
                body: Some(json!({"allowMemberInvites": true})),
            },
        ),
        plain(
            "a Milestone",
            "milestone_create",
            "POST",
            |fx| format!("/v1/projects/{}/milestones", fx.project),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"projectId": fx.project, "name": "M1"}),
                body: Some(json!({"name": "M1"})),
            },
        ),
        plain(
            "a Ticket sent to the archive",
            "ticket_archive",
            "POST",
            |fx| format!("/v1/tickets/{}/commands/archive", fx.ticket),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"ticketId": fx.ticket}),
                body: Some(json!({})),
            },
        ),
        plain(
            "a Ticket moved to the trash",
            "ticket_trash",
            "POST",
            |fx| format!("/v1/tickets/{}/commands/trash", fx.ticket),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"ticketId": fx.ticket}),
                body: Some(json!({})),
            },
        ),
        plain(
            "a Doc's visibility",
            "doc_set_visibility",
            "PUT",
            |fx| format!("/v1/docs/{}/visibility", fx.spare_doc),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"docId": fx.spare_doc, "visibility": "RESTRICTED"}),
                body: Some(json!({"visibility": "RESTRICTED"})),
            },
        ),
        plain(
            "a Doc deleted",
            "doc_delete",
            "DELETE",
            |fx| format!("/v1/docs/{}", fx.spare_doc),
            Actor::Owner,
            Family::Ok,
            |fx, _| Call {
                args: json!({"docId": fx.spare_doc}),
                body: None,
            },
        ),
        // Writes the actor can see but may not make: any refusal, but the same on both interfaces.
        plain(
            "a Project change without the right",
            "project_update",
            "PATCH",
            |fx| format!("/v1/projects/{}", fx.project),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| Call {
                args: json!({"projectId": fx.project, "estimateUnit": "POINTS"}),
                body: Some(json!({"estimateUnit": "POINTS"})),
            },
        ),
        plain(
            "a Label without the right",
            "label_create",
            "POST",
            |fx| format!("/v1/projects/{}/labels", fx.project),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| {
                let name = unique("nolbl");
                Call {
                    args: json!({"projectId": fx.project, "name": name}),
                    body: Some(json!({"name": name})),
                }
            },
        ),
        plain(
            "a Milestone without the right",
            "milestone_create",
            "POST",
            |fx| format!("/v1/projects/{}/milestones", fx.project),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| Call {
                args: json!({"projectId": fx.project, "name": "M"}),
                body: Some(json!({"name": "M"})),
            },
        ),
        plain(
            "a Channel change without the right",
            "channel_update",
            "PATCH",
            |fx| format!("/v1/channels/{}", fx.channel),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| Call {
                args: json!({"channelId": fx.channel, "allowMemberInvites": true}),
                body: Some(json!({"allowMemberInvites": true})),
            },
        ),
        plain(
            "a Doc's title change by a member of the Workspace",
            "doc_update",
            "PATCH",
            |fx| format!("/v1/docs/{}", fx.doc),
            Actor::Outsider,
            Family::Ok,
            |fx, _| {
                let title = unique("mine");
                Call {
                    args: json!({"docId": fx.doc, "title": title}),
                    body: Some(json!({"title": title})),
                }
            },
        ),
    ]
}

/// Administrative tools of the table (a destructive one is read from the tool list): the MCP layer also records every
/// destructive or administrative call, denied or not, in the Audit model (`mcp.<tool>`), which a route does not.
const ADMINISTRATIVE: &[&str] = &[];

/// Rows of the Workspace-level creates: the same outcome and the same side effects, a keyed create replays once,
/// and a person without the right is refused alike.
fn workspace_rows() -> Vec<Row> {
    fn keyed(
        name: &'static str,
        tool: &'static str,
        path: fn(&Fx) -> String,
        actor: Actor,
        expect: Family,
        build: fn(&Fx, &str) -> Call,
    ) -> Row {
        Row {
            keyed: expect == Family::Ok,
            ..plain(name, tool, "POST", path, actor, expect, build)
        }
    }
    vec![
        keyed(
            "a Team",
            "team_create",
            |fx| format!("/v1/workspaces/{}/teams", fx.workspace),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let name = unique("team");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name, "members": [{"userId": fx.owner, "role": "MANAGER"}], "idempotencyKey": unique("k")}),
                    body: Some(
                        json!({"name": name, "members": [{"userId": fx.owner, "role": "MANAGER"}]}),
                    ),
                }
            },
        ),
        keyed(
            "a Team without the right",
            "team_create",
            |fx| format!("/v1/workspaces/{}/teams", fx.workspace),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| {
                let name = unique("team");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name, "members": [{"userId": fx.owner, "role": "MANAGER"}]}),
                    body: Some(
                        json!({"name": name, "members": [{"userId": fx.owner, "role": "MANAGER"}]}),
                    ),
                }
            },
        ),
        keyed(
            "a Department",
            "department_create",
            |fx| format!("/v1/workspaces/{}/departments", fx.workspace),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let name = unique("dept");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name, "idempotencyKey": unique("k")}),
                    body: Some(json!({"name": name})),
                }
            },
        ),
        keyed(
            "a Department without the right",
            "department_create",
            |fx| format!("/v1/workspaces/{}/departments", fx.workspace),
            Actor::Outsider,
            Family::Other(String::new()),
            |fx, _| {
                let name = unique("dept");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name}),
                    body: Some(json!({"name": name})),
                }
            },
        ),
        keyed(
            "a Project",
            "project_create",
            |fx| format!("/v1/workspaces/{}/projects", fx.workspace),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let name = unique("proj");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name, "teamIds": [], "idempotencyKey": unique("k")}),
                    body: Some(json!({"name": name, "teamIds": []})),
                }
            },
        ),
        keyed(
            "a Channel",
            "channel_create",
            |fx| format!("/v1/workspaces/{}/channels", fx.workspace),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let name = unique("chan");
                Call {
                    args: json!({"workspaceId": fx.workspace, "name": name, "visibility": "PUBLIC", "idempotencyKey": unique("k")}),
                    body: Some(json!({"name": name, "visibility": "PUBLIC"})),
                }
            },
        ),
        Row {
            text: true,
            ..keyed(
                "a Ticket",
                "ticket_create",
                |fx| format!("/v1/projects/{}/tickets", fx.project),
                Actor::Owner,
                Family::Ok,
                |fx, text| {
                    let title = unique("tick");
                    Call {
                        args: json!({"projectId": fx.project, "title": title, "hierarchyKind": "TASK", "description": md(text), "idempotencyKey": unique("k")}),
                        body: Some(
                            json!({"title": title, "hierarchyKind": "TASK", "descriptionMd": text, "fileIds": []}),
                        ),
                    }
                },
            )
        },
        keyed(
            "a Sprint",
            "sprint_create",
            |fx| format!("/v1/projects/{}/sprints", fx.project),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let name = unique("sprint");
                Call {
                    args: json!({"projectId": fx.project, "name": name, "startsOn": "2030-01-07", "endsOn": "2030-01-20", "idempotencyKey": unique("k")}),
                    body: Some(
                        json!({"name": name, "startsOn": "2030-01-07", "endsOn": "2030-01-20"}),
                    ),
                }
            },
        ),
        keyed(
            "a Doc",
            "doc_create",
            |fx| format!("/v1/workspaces/{}/docs", fx.workspace),
            Actor::Owner,
            Family::Ok,
            |fx, _| {
                let title = unique("doc");
                Call {
                    args: json!({"workspaceId": fx.workspace, "title": title, "visibility": "WORKSPACE", "content": md("body"), "idempotencyKey": unique("k")}),
                    body: Some(
                        json!({"title": title, "visibility": "WORKSPACE", "contentMd": "body"}),
                    ),
                }
            },
        ),
    ]
}

/// The texts the two interfaces must treat alike: a NUL (always refused), and only blanks (refused or taken, but alike).
const BAD_TEXTS: &[&str] = &["a\u{0}b", "   "];

// ---------------------------------------------------------------------------------------------

async fn web_ok(
    env: &Env,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: Option<Value>,
) -> Value {
    let reply = rest(env, method, path, &env.owner_cookie, key, body).await;
    assert!(
        reply.status.is_success(),
        "{method} {path}: {} {}",
        reply.status,
        reply.body
    );
    reply.body
}

async fn fixture(env: &Env, tag: &str) -> Fx {
    let ws = env.workspace_id;
    let project = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        None,
        Some(json!({"name": format!("Behaviour {tag}"), "teamIds": []})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let private_channel = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        None,
        Some(json!({"name": format!("behaviour-private-{tag}"), "visibility": "PRIVATE", "projectId": project})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let channel = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        None,
        Some(json!({"name": format!("behaviour-public-{tag}"), "visibility": "PUBLIC"})),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ticket = web_ok(
        env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        Some(&format!("fx-t-{tag}")),
        Some(json!({"title": "Visible", "hierarchyKind": "TASK", "fileIds": []})),
    )
    .await;
    let hidden_ticket = web_ok(
        env,
        "POST",
        &format!("/v1/projects/{project}/tickets"),
        Some(&format!("fx-h-{tag}")),
        Some(json!({"title": "Hidden", "hierarchyKind": "TASK", "channelId": private_channel})),
    )
    .await;
    let doc = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/docs"),
        None,
        Some(json!({"title": "Open", "visibility": "WORKSPACE", "contentMd": "text"})),
    )
    .await;
    let spare_doc = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/docs"),
        None,
        Some(json!({"title": "Spare", "visibility": "WORKSPACE", "contentMd": "text"})),
    )
    .await;
    let hidden_doc = web_ok(
        env,
        "POST",
        &format!("/v1/workspaces/{ws}/docs"),
        None,
        Some(json!({"title": "Closed", "visibility": "RESTRICTED", "contentMd": "text"})),
    )
    .await;
    let message = web_ok(
        env,
        "POST",
        &format!("/v1/conversations/{channel}/messages"),
        Some(&format!("fx-m-{tag}")),
        Some(json!({"bodyMd": "first"})),
    )
    .await;
    let private_message = web_ok(
        env,
        "POST",
        &format!("/v1/conversations/{private_channel}/messages"),
        Some(&format!("fx-pm-{tag}")),
        Some(json!({"bodyMd": "secret"})),
    )
    .await;
    Fx {
        workspace: ws.to_string(),
        owner: env.owner_id.to_string(),
        private_message: private_message["id"].as_str().unwrap().to_string(),
        project,
        ticket: ticket["id"].as_str().unwrap().to_string(),
        ticket_rev: ticket["revisionNo"].as_i64().unwrap_or(1),
        hidden_ticket: hidden_ticket["id"].as_str().unwrap().to_string(),
        doc: doc["id"].as_str().unwrap().to_string(),
        doc_rev: doc["revisionNo"].as_i64().unwrap_or(1),
        spare_doc: spare_doc["id"].as_str().unwrap().to_string(),
        hidden_doc: hidden_doc["id"].as_str().unwrap().to_string(),
        channel,
        private_channel,
        message: message["id"].as_str().unwrap().to_string(),
        message_version: message["version"].as_i64().unwrap_or(1),
    }
}

/// What core has written so far: domain events by kind, and the number of audit, inbox, activity and outbox rows.
async fn events(env: &Env) -> BTreeMap<String, i64> {
    let mut all: BTreeMap<String, i64> = sqlx::query_as::<_, (String, i64)>(
        "SELECT 'event:' || event_kind, count(*) FROM penfii.domain_events GROUP BY event_kind",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap()
    .into_iter()
    .collect();
    for table in ["audit_entries", "inbox_items", "activity_entries", "outbox"] {
        let n: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM penfii.{table}"))
            .fetch_one(&env.pool)
            .await
            .unwrap();
        all.insert(table.to_string(), n);
    }
    all
}

fn delta(before: &BTreeMap<String, i64>, after: &BTreeMap<String, i64>) -> BTreeMap<String, i64> {
    after
        .iter()
        .filter_map(|(kind, n)| {
            let change = n - before.get(kind).copied().unwrap_or(0);
            (change != 0).then(|| (kind.clone(), change))
        })
        .collect()
}

/// The Audit row that the MCP layer writes for a destructive or administrative call is not a side effect of the
/// operation; take exactly one away (a missing one is also a difference).
fn without_call_audit(mut changes: BTreeMap<String, i64>, audited: bool) -> BTreeMap<String, i64> {
    if audited {
        match changes.get("audit_entries").copied() {
            Some(1) => {
                changes.remove("audit_entries");
            }
            Some(n) => {
                changes.insert("audit_entries".into(), n - 1);
            }
            None => {
                changes.insert("audit_entries".into(), -1);
            }
        }
    }
    changes
}

/// One call on the route; the answer's family and the body.
async fn over_http(env: &Env, row: &Row, fx: &Fx, call: &Call, cookie: &str) -> (Family, Value) {
    let key = Uuid::new_v4().to_string();
    let reply = rest(
        env,
        row.method,
        &(row.path)(fx),
        cookie,
        Some(&key),
        call.body.clone(),
    )
    .await;
    if reply.status.is_success() {
        (Family::Ok, reply.body)
    } else {
        (
            family(reply.body["code"].as_str().unwrap_or_default()),
            reply.body,
        )
    }
}

/// One call on the tool; the answer's family and its structured content.
async fn over_mcp(env: &Env, row: &Row, call: &Call, token: &str) -> (Family, Value) {
    let reply = modern_call(&env.app, token, row.tool, call.args.clone()).await;
    if reply.body["result"]["isError"] == false {
        (Family::Ok, structured(&reply).clone())
    } else {
        let code = structured(&reply)["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        (family(&code), structured(&reply).clone())
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn every_tool_and_its_route_mean_the_same_on_the_same_state(pool: PgPool) {
    let env = setup(pool).await;
    set_policy(&env, true, true, true).await;
    let outsider_cookie = add_member(&env, "behaviour-member@penfii.test", "MEMBER").await;
    let owner_token = token_for(&env, &env.owner_cookie, SCOPES).await;
    let outsider_token = token_for(&env, &outsider_cookie, SCOPES).await;
    // Two fixtures of the same shape: the route works on one, the tool on the other, so that a write with a revision
    // can succeed on both.
    let fx = fixture(&env, "web").await;
    let fx_tool = fixture(&env, "mcp").await;
    let tools = modern_list(&env.app, &owner_token).await;

    let mut failures: Vec<String> = Vec::new();
    for row in rows()
        .into_iter()
        .chain(more_rows())
        .chain(workspace_rows())
    {
        let (cookie, token) = match row.actor {
            Actor::Owner => (env.owner_cookie.clone(), owner_token.clone()),
            Actor::Outsider => (outsider_cookie.clone(), outsider_token.clone()),
        };
        // An update with a revision is run with the NUL only: a text both accept (blanks clear a description) would
        // change the state and make the second call stale. Creates take every text.
        let texts: Vec<&str> = match (row.text, &row.expect) {
            (true, Family::Invalid) => vec![BAD_TEXTS[0]],
            (true, _) => [&["same text"][..], BAD_TEXTS].concat(),
            _ => vec!["same text"],
        };
        for text in texts {
            let bad = text == BAD_TEXTS[0];
            let label = format!(
                "{} [{} / {} {}] text={text:?}",
                row.name,
                row.tool,
                row.method,
                (row.path)(&fx)
            );
            // The route first, then the tool, on the same state; a refusal changes nothing, a create makes two rows.
            // The control of a "missing" row: the owner, who sees everything, is not told "missing" (a wrong path or
            // body would be missing for everyone and the row would pass for the wrong reason). A command that changes
            // the state (trash, delete) is exempt.
            if row.expect == Family::Missing && !matches!(row.tool, "ticket_trash" | "doc_delete") {
                let control = (row.build)(&fx, text);
                let (owner_family, owner_body) =
                    over_http(&env, &row, &fx, &control, &env.owner_cookie).await;
                if owner_family == Family::Missing {
                    failures.push(format!("{label}: the owner is told missing too, so the row proves nothing: {owner_body}"));
                    continue;
                }
            }
            let call = (row.build)(&fx, text);
            let before = events(&env).await;
            let (http_family, http_body) = over_http(&env, &row, &fx, &call, &cookie).await;
            let mid = events(&env).await;
            let call = (row.build)(&fx_tool, text);
            let (mcp_family, mcp_body) = over_mcp(&env, &row, &call, &token).await;
            let after = events(&env).await;

            if http_family != mcp_family {
                failures.push(format!(
                    "{label}: route says {http_family:?}, tool says {mcp_family:?}"
                ));
                continue;
            }
            if bad {
                if http_family == Family::Ok {
                    failures.push(format!("{label}: both accepted a text they must refuse"));
                }
                continue;
            }
            if text != "same text" {
                // Blanks: refused or taken, as long as both did the same (checked above, with the side effects below).
                let web_delta = delta(&before, &mid);
                let mcp_delta = without_call_audit(
                    delta(&mid, &after),
                    tool_destructive(&tools, row.tool) || ADMINISTRATIVE.contains(&row.tool),
                );
                if web_delta != mcp_delta {
                    failures.push(format!(
                        "{label}: side effects differ, route {web_delta:?}, tool {mcp_delta:?}"
                    ));
                }
                continue;
            }
            // A row that names a family says what both must be; `Other("")` only asks that they agree (and refuse).
            match &row.expect {
                Family::Other(_) => {
                    if http_family == Family::Ok {
                        failures.push(format!("{label}: both accepted what the actor may not do"));
                    }
                }
                expect if *expect != http_family => {
                    failures.push(format!(
                        "{label}: both said {http_family:?}, the row expects {expect:?}"
                    ));
                }
                _ => {}
            }
            let web_delta = delta(&before, &mid);
            let mcp_delta = without_call_audit(
                delta(&mid, &after),
                tool_destructive(&tools, row.tool) || ADMINISTRATIVE.contains(&row.tool),
            );
            if web_delta != mcp_delta {
                failures.push(format!(
                    "{label}: side effects differ, route {web_delta:?}, tool {mcp_delta:?}"
                ));
            }
            if row.keyed && http_family == Family::Ok {
                // The tool's key replays: the same answer and no new rows.
                let (again_family, again_body) = over_mcp(&env, &row, &call, &token).await;
                let replay = delta(&after, &events(&env).await);
                if again_family != Family::Ok
                    || !replay.is_empty()
                    || again_body["id"] != mcp_body["id"]
                {
                    failures.push(format!(
                        "{label}: a second call with the same idempotencyKey is {again_family:?}, new rows {replay:?}, ids {} / {}",
                        mcp_body["id"], again_body["id"]
                    ));
                }
                let _ = &http_body;
            }
        }
    }
    assert!(
        failures.is_empty(),
        "tool and route differ:\n{}",
        failures.join("\n")
    );
}
