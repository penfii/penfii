//! The mail of an invitation and what is recorded about sending it.

use chrono::{DateTime, Utc};
use penfii_contracts::Invitation;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::CoreError;
use crate::invite_link::InviteLinks;
use crate::mail::Mailer;

/// A send without a recorded result is taken for lost after this: the longest SMTP timeout (120 s) and a margin.
pub(crate) const UNRECORDED_AFTER_SECS: f64 = 150.0;

/// The delivery state as people read it. A link whose mail was started and has no result yet is `PENDING`, and
/// `FAILED` once the result can no longer come (the process stopped). `recent` is `None` when no send was started
/// (invitations from before the state was kept).
pub(crate) fn delivery_as_read(
    status: Option<String>,
    recent: Option<bool>,
    error: Option<String>,
) -> (Option<String>, Option<String>) {
    match (status, recent) {
        (None, Some(true)) => (Some("PENDING".into()), None),
        (None, Some(false)) => (
            Some("FAILED".into()),
            Some("the delivery result was not recorded".into()),
        ),
        (status, _) => (status, error),
    }
}

/// A replay has no link because the secret is not kept; re-issuing the invitation gives a new one.
pub(super) const LINK_NOT_RECOVERABLE: &str = "link_not_recoverable";

/// The delivery state a link starts with: already known without e-mail, decided by the send with it.
pub(super) fn initial_email_status(mailer: Option<&Mailer>) -> Option<&'static str> {
    mailer.is_none().then_some("NOT_CONFIGURED")
}

/// An invitation that has just been written, with the secret that only exists now (in memory only).
#[derive(Clone)]
pub(super) struct Issued {
    pub(super) id: Uuid,
    pub(super) workspace_id: Uuid,
    pub(super) email: String,
    pub(super) role: String,
    pub(super) expires_at: DateTime<Utc>,
    pub(super) token: String,
    pub(super) token_hash: Vec<u8>,
    pub(super) team_id: Option<Uuid>,
    pub(super) reissued: bool,
    /// Who sent it (named in the mail) and the lifetime of the link (told in the mail).
    pub(super) actor_id: Uuid,
    pub(super) ttl_seconds: i64,
}

/// The delivery half of an invitation, after its transaction is committed: without e-mail the state
/// is already `NOT_CONFIGURED`; with it the message is sent in the background (one try, bounded by the mailer's
/// timeout) and the outcome is recorded. The answer waits [`Mailer::answer_wait`] for it, then says `PENDING`. Nothing here can undo or fail the invitation, and the
/// outcome is written only while the invitation still has the token that was sent, so a link
/// issued in the meantime keeps its own state.
pub(super) async fn deliver(
    pool: &PgPool,
    mailer: Option<&Mailer>,
    links: &InviteLinks,
    issued: Issued,
) -> Result<Invitation, CoreError> {
    // The link is made from the service address the operator set up, for the mail and for the answer.
    let link = links.link(&issued.token);
    let (email_status, email_error) = match mailer {
        None => ("NOT_CONFIGURED", None),
        Some(mailer) => {
            let (answer, answered) = tokio::sync::oneshot::channel();
            let (pool, sender, issued, link) = (
                pool.clone(),
                mailer.clone(),
                issued.clone(),
                link.clone().ok(),
            );
            mailer.track(async move {
                let outcome = match &link {
                    Some(link) => send_invitation(&pool, &sender, &issued, link).await,
                    // No mail with a link nobody can open: the invitation stays and says what to set up.
                    None => Err("no usable service address for the link"),
                };
                let (status, error) = match outcome {
                    Ok(()) => ("SENT", None),
                    Err(reason) => ("FAILED", Some(reason)),
                };
                let recorded = sqlx::query(
                    "UPDATE penfii.workspace_invitations
                     SET email_status = $3, email_attempted_at = now(), email_error = $4
                     WHERE id = $1 AND token_hash = $2",
                )
                .bind(issued.id)
                .bind(&issued.token_hash)
                .bind(status)
                .bind(error)
                .execute(&pool)
                .await;
                if let Err(error) = recorded {
                    tracing::warn!(%error, invitation = %issued.id, "the delivery state of an invitation was not recorded");
                }
                // The request may have stopped waiting.
                let _ = answer.send((status, error));
            });
            match tokio::time::timeout(mailer.answer_wait(), answered).await {
                Ok(Ok(outcome)) => outcome,
                _ => ("PENDING", None),
            }
        }
    };
    let (invite_link, link_problem) = match link {
        Ok(link) => (Some(link), None),
        Err(problem) => (None, Some(problem.code().to_string())),
    };
    Ok(Invitation {
        id: issued.id,
        workspace_id: issued.workspace_id,
        email: issued.email,
        role: issued.role,
        expires_at: issued.expires_at,
        invite_token: Some(issued.token),
        invite_link,
        link_problem,
        team_id: issued.team_id,
        reissued: issued.reissued,
        email_status: email_status.to_string(),
        email_error: email_error.map(str::to_string),
    })
}

async fn send_invitation(
    pool: &PgPool,
    mailer: &Mailer,
    issued: &Issued,
    link: &str,
) -> Result<(), &'static str> {
    // What the message names, and its language: the invited person's own when they have an account,
    // else the server's default.
    let (workspace, inviter, locale): (String, String, Option<String>) = sqlx::query_as(
        "SELECT w.name, u.display_name,
                COALESCE(NULLIF((SELECT locale FROM penfii.users WHERE email_key = $3), ''),
                         (SELECT default_locale FROM penfii.instance_settings))
         FROM penfii.workspaces w, penfii.users u
         WHERE w.id = $1 AND u.id = $2",
    )
    .bind(issued.workspace_id)
    .bind(issued.actor_id)
    .bind(&issued.email)
    .fetch_one(pool)
    .await
    .map_err(|_| "the message could not be prepared")?;
    let days = ((issued.ttl_seconds + 86_399) / 86_400).max(1);
    let (subject, body) = crate::mail::invitation_message(
        locale.as_deref().unwrap_or("ko-KR"),
        &workspace,
        &inviter,
        link,
        days,
    );
    mailer.send(&issued.email, &subject, body).await
}
