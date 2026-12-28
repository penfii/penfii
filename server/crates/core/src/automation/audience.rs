//! Who will read a step's text, and whether they may read every ticket the text was built from (fix2 step 1).
//!
//! A rule runs as its approver, who may read more than the people its text reaches: a ticket made from a message in a
//! PRIVATE channel is hidden from the rest of its Project. Text built from tickets (the run's `{{ticket.*}}` and
//! `{{event.*}}`, the search's `{{search.*}}`, and the Ticket a `copy_ticket` copies) goes out only when everyone who will read it may read each of those
//! tickets. "Who will read it" and "may read" are the product's own rules, not a copy of them:
//!
//! - a person (a notice): that person;
//! - a channel: everyone the channel read rule admits ([`crate::access::CHANNEL_READABLE`] for each active member of
//!   the Workspace), unless the channel is an accepted disclosure destination (a workspace admin accepted that its
//!   members see the scope's tickets);
//! - a ticket (a comment, a field, a transition, a subtask): everyone who may read that ticket;
//! - a new ticket of a Project (no origin channel): the Project's people (`project_role`).
//!
//! Each of them must read every source by the rule of [`crate::visibility::tickets`], asked of them all in one query
//! ([`crate::visibility::ticket_readable_sql`]); the common case (sources open to their whole Project, a destination
//! inside that Project) is decided without listing anyone. Otherwise the step fails with
//! `audience_cannot_read` and nothing is sent. `{{ticket.id}}` alone carries no content and names no source.

use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::actions::StepFailure;
use super::definition::{self, Scope};
use crate::error::CoreError;

/// Where a step puts its text.
#[derive(Clone, Copy, Debug)]
pub enum Audience {
    Person(Uuid),
    Ticket(Uuid),
    NewTicketIn(Uuid),
    Channel(Uuid),
}

/// Whether `params` (the raw, unrendered step) names the run's ticket or the event.
pub fn uses_run_ticket(params: &Value) -> bool {
    names_variable(params, &|name| {
        (name.starts_with("ticket.") && name != "ticket.id") || name.starts_with("event.")
    })
}

/// Whether a step of `kind` puts the title and description of its target Ticket into a new Ticket, whatever its params
/// say: a copy is that text. Its target is then a text source of the step, like a variable of the run's Ticket in the params.
/// Not in this list, on purpose: `move_ticket` (the same Ticket, no text goes anywhere new: the product's own move
/// changes who reads it, and the approver may do that by hand), and the mirror actions (the mirror's card is shown only
/// to people who read the source, as the product's board lists it).
pub fn copies_target_text(kind: &str) -> bool {
    kind == "copy_ticket"
}

/// Whether `params` fills in `{{created.key}}`: the key carries the Project prefix and number of the ticket an earlier
/// step of the run made, so the readers of the text must be able to read that ticket. `{{created.id}}` is an
/// identifier, not text from the ticket (see docs/automation.md), and names no source.
pub fn uses_created(params: &Value) -> bool {
    names_variable(params, &|name| name == "created.key")
}

fn names_variable(params: &Value, wanted: &dyn Fn(&str) -> bool) -> bool {
    match params {
        Value::String(text) => definition::variables_in(text)
            .iter()
            .any(|r| wanted(r.split('|').next().unwrap_or("").trim())),
        Value::Array(items) => items.iter().any(|v| names_variable(v, wanted)),
        Value::Object(map) => map.values().any(|v| names_variable(v, wanted)),
        _ => false,
    }
}

/// The audience of a step of `kind` with rendered `params`, on `target` (the step's ticket). None: the step writes no
/// text anyone else reads.
pub async fn of_step(
    pool: &PgPool,
    kind: &str,
    params: &Value,
    target: Option<Uuid>,
) -> Result<Option<Audience>, CoreError> {
    let id = |name: &str| {
        params
            .get(name)
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok())
    };
    Ok(match kind {
        "notify_user" => id("recipientId").map(Audience::Person),
        "send_channel_message" => id("channelId").map(Audience::Channel),
        // A copy is a new Ticket in a Project, with a title that may be built from sources, like `create_ticket`.
        "create_ticket" | "copy_ticket" => match id("projectId") {
            Some(project) => Some(Audience::NewTicketIn(project)),
            None => match target {
                Some(ticket) => sqlx::query_scalar::<_, Uuid>(
                    "SELECT project_id FROM penfii.tickets WHERE id=$1",
                )
                .bind(ticket)
                .fetch_optional(pool)
                .await?
                .map(Audience::NewTicketIn),
                None => None,
            },
        },
        "comment" | "update_fields" | "change_status" | "create_subtask" => {
            target.map(Audience::Ticket)
        }
        _ => None,
    })
}

/// Fails the step when its audience may not read every source ticket.
pub async fn check(
    pool: &PgPool,
    scope: &Scope,
    audience: &Audience,
    sources: &[Uuid],
) -> Result<(), StepFailure> {
    if sources.is_empty() {
        return Ok(());
    }
    let allowed = allowed(pool, scope, audience, sources)
        .await
        .map_err(|e| super::actions::classify(&e))?;
    if allowed {
        Ok(())
    } else {
        Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "audience_cannot_read".into(),
            retry: false,
        })
    }
}

async fn allowed(
    pool: &PgPool,
    scope: &Scope,
    audience: &Audience,
    sources: &[Uuid],
) -> Result<bool, CoreError> {
    let mut pooled = pool.acquire().await?;
    let mut conn = crate::db::read_snapshot(&mut pooled).await?;
    allowed_in(&mut conn, &scope.disclosure_channel_ids, audience, sources).await
}

/// [`allowed`] on a connection the caller holds, so that it can be asked inside the transaction of the write.
async fn allowed_in(
    conn: &mut PgConnection,
    disclosure_channel_ids: &[Uuid],
    audience: &Audience,
    sources: &[Uuid],
) -> Result<bool, CoreError> {
    if let Audience::Channel(channel) = audience
        && disclosure_channel_ids.contains(channel)
    {
        return Ok(true);
    }
    let mut sources = sources.to_vec();
    sources.sort_unstable();
    sources.dedup();
    // The text is about the very ticket it goes on: whoever reads it reads its source.
    if let Audience::Ticket(ticket) = audience
        && sources == [*ticket]
    {
        return Ok(true);
    }
    if open_to_the_destination_project(conn, audience, &sources).await? {
        return Ok(true);
    }
    no_reader_lacks_a_source(conn, audience, &sources).await
}

/// The audience check, asked again by each write of the step inside its own transaction (see
/// [`crate::platform::StepGuard`]). A refusal is remembered, so that the step can fail with `audience_cannot_read`
/// whatever the write path made of the error.
pub struct StepAudience {
    disclosure_channel_ids: Vec<Uuid>,
    approver: Uuid,
    audience: Audience,
    sources: Vec<Uuid>,
    refused: std::sync::atomic::AtomicBool,
    approver_refused: std::sync::atomic::AtomicBool,
}

impl StepAudience {
    pub fn new(scope: &Scope, approver: Uuid, audience: Audience, sources: &[Uuid]) -> Self {
        Self {
            disclosure_channel_ids: scope.disclosure_channel_ids.clone(),
            approver,
            audience,
            sources: sources.to_vec(),
            refused: std::sync::atomic::AtomicBool::new(false),
            approver_refused: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Whether a write was refused because the approver may no longer read a source the text was built from.
    pub fn approver_refused(&self) -> bool {
        self.approver_refused
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Whether a write was refused because its audience may not read a source.
    pub fn refused(&self) -> bool {
        self.refused.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl crate::platform::StepGuard for StepAudience {
    fn check<'a>(
        &'a self,
        conn: &'a mut PgConnection,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), CoreError>> + Send + 'a>>
    {
        Box::pin(async move {
            if self.sources.is_empty() {
                return Ok(());
            }
            // PFI-119: the text was built at the start of the run from what the approver could read then. It is written
            // only while the approver still reads every source (M64, the approver's current permission).
            let mut wanted = self.sources.clone();
            wanted.sort();
            wanted.dedup();
            if crate::visibility::tickets(conn, self.approver, &wanted)
                .await?
                .len()
                != wanted.len()
            {
                self.approver_refused
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                return Err(CoreError::forbidden("approver_cannot_read"));
            }
            if allowed_in(
                conn,
                &self.disclosure_channel_ids,
                &self.audience,
                &self.sources,
            )
            .await?
            {
                return Ok(());
            }
            self.refused
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Err(CoreError::forbidden("audience_cannot_read"))
        })
    }
}

/// The common case, decided without listing people (one query): every source is live, in one Project P, and open to
/// all of P's people (no origin channel, or a PUBLIC channel of no Team that belongs to P or to no Project, which
/// `CHANNEL_READABLE` opens to everyone in P); and everyone who reads the destination is one of P's people (a ticket
/// of P, a new ticket of P, a channel of P: `CHANNEL_READABLE` asks `in_share_scope(P, ...)` of every reader).
async fn open_to_the_destination_project(
    conn: &mut PgConnection,
    audience: &Audience,
    sources: &[Uuid],
) -> Result<bool, CoreError> {
    let destination = match audience {
        Audience::Person(_) => return Ok(false),
        Audience::Ticket(ticket) => {
            sqlx::query_scalar::<_, Uuid>("SELECT project_id FROM penfii.tickets WHERE id=$1")
                .bind(ticket)
                .fetch_optional(&mut *conn)
                .await?
        }
        Audience::NewTicketIn(project) => Some(*project),
        Audience::Channel(channel) => sqlx::query_scalar::<_, Option<Uuid>>(
            "SELECT project_id FROM penfii.channels WHERE id=$1",
        )
        .bind(channel)
        .fetch_optional(&mut *conn)
        .await?
        .flatten(),
    };
    let Some(project) = destination else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT count(*) = cardinality($1::uuid[]) FROM penfii.tickets t
         WHERE t.id = ANY($1) AND t.trashed_at IS NULL AND t.purged_at IS NULL AND t.project_id = $2
           AND (t.channel_id IS NULL OR EXISTS(
                SELECT 1 FROM penfii.channels ch JOIN penfii.conversations c ON c.id = ch.id AND c.kind = 'CHANNEL'
                WHERE ch.id = t.channel_id AND ch.visibility = 'PUBLIC' AND ch.team_id IS NULL
                  AND (ch.project_id IS NULL OR ch.project_id = t.project_id)))",
    )
    .bind(sources)
    .bind(project)
    .fetch_one(&mut *conn)
    .await?)
}

/// Every other case, in one set-based query that stops at the first reader who may not read a source: the
/// destination's readers by the product's own rules, each asked [`crate::visibility::ticket_readable_sql`] of every
/// source. A source that is gone or in the trash is readable by nobody.
async fn no_reader_lacks_a_source(
    conn: &mut PgConnection,
    audience: &Audience,
    sources: &[Uuid],
) -> Result<bool, CoreError> {
    let (readers, destination) = match audience {
        Audience::Person(person) => ("SELECT $2::uuid AS user_id".to_owned(), *person),
        Audience::Channel(channel) => (
            format!(
                "SELECT wm.user_id FROM penfii.channels ch
                 JOIN penfii.conversations c ON c.id = ch.id AND c.kind = 'CHANNEL'
                 JOIN penfii.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.state = 'ACTIVE'
                 LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = wm.user_id
                 WHERE ch.id = $2 AND COALESCE({}, false)",
                crate::access::CHANNEL_READABLE.replace("$2", "wm.user_id")
            ),
            *channel,
        ),
        Audience::Ticket(ticket) => (
            format!(
                "SELECT wm.user_id FROM penfii.tickets d
                 JOIN penfii.workspace_members wm ON wm.workspace_id = d.workspace_id AND wm.state = 'ACTIVE'
                 WHERE d.id = $2 AND d.trashed_at IS NULL AND d.purged_at IS NULL AND {}",
                crate::visibility::ticket_readable_sql("d", "wm.user_id")
            ),
            *ticket,
        ),
        Audience::NewTicketIn(project) => (
            "SELECT wm.user_id FROM penfii.projects p
             JOIN penfii.workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.state = 'ACTIVE'
             WHERE p.id = $2 AND penfii.in_share_scope(p.id, NULL, wm.user_id)"
                .to_owned(),
            *project,
        ),
    };
    Ok(sqlx::query_scalar::<_, bool>(&format!(
        "WITH readers AS ({readers}),
              src AS (SELECT t.* FROM penfii.tickets t
                      WHERE t.id = ANY($1) AND t.trashed_at IS NULL AND t.purged_at IS NULL)
         SELECT (SELECT count(*) FROM src) = cardinality($1::uuid[])
            AND NOT EXISTS(SELECT 1 FROM readers r CROSS JOIN src t WHERE NOT {readable})",
        readable = crate::visibility::ticket_readable_sql("t", "r.user_id"),
    ))
    .bind(sources)
    .bind(destination)
    .fetch_one(&mut *conn)
    .await?)
}

/// Runs the step's effect with the audience check made again by each write, inside its own transaction and before it
/// writes (the check before the step stays as the early answer). A write refused that way is the step's
/// `audience_cannot_read`, nothing written.
pub async fn execute_guarded(
    ctx: &super::actions::StepContext<'_>,
    kind: &str,
    params: &Value,
    audience: Option<Audience>,
    sources: &[Uuid],
) -> Result<Value, StepFailure> {
    // Boxed: the step's future is large, and it is awaited from the runner's, itself deep. `in_step` makes each write
    // path take the Workspace's permission gate before it reads a permission (PFI-119).
    let effect = Box::pin(crate::platform::in_step(
        ctx.workspace_id,
        ctx.approver,
        super::actions::execute(ctx, kind, params),
    ));
    let Some(audience) = audience.filter(|_| !sources.is_empty()) else {
        return effect.await;
    };
    let guard = std::sync::Arc::new(StepAudience::new(
        ctx.scope,
        ctx.approver,
        audience,
        sources,
    ));
    let outcome = crate::platform::guarded(guard.clone(), effect).await;
    match outcome {
        Err(_) if guard.approver_refused() => Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "approver_cannot_read".into(),
            retry: false,
        }),
        Err(_) if guard.refused() => Err(StepFailure {
            run_state: "BLOCKED_PERMISSION",
            code: "audience_cannot_read".into(),
            retry: false,
        }),
        other => other,
    }
}
