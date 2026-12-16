//! The browser's mark of one write, `X-Penfii-Write-Id`.
//!
//! A tab that changes something reads the affected screens again once the answer is in. The Project socket announces
//! the same change a moment later, and a tab that read again on that frame too would cancel its own reads (a second
//! invalidation of a query in flight cancels it and starts it over). So the web client marks each write with a random
//! id; the change notices that request publishes carry it, bound to the request's session ([`crate::AppState`]'s
//! `publish`), and the Project socket passes it on as `writeId` only on the frames it sends to that same session.
//! Every other recipient (another person, another session of the same person) gets the frame it always got, without
//! a mark, and so does everyone for a write without a mark or without a session (MCP, another client, a job).
//!
//! The mark is not trusted for anything: it names no person and no record. A reused or forged one reaches only the
//! session that sent it, where it can only make that session's own tab skip a read. What is not a mark (too long,
//! other characters) is ignored.

use std::future::Future;

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use penfii_core::platform::WriteId;

pub(crate) const HEADER: &str = "x-penfii-write-id";

/// The longest mark taken (a UUID is 36 characters).
const MAX_LEN: usize = 64;

tokio::task_local! {
    static CURRENT: Option<WriteId>;
}

/// The mark of the request being answered, if it carried a valid one.
pub(crate) fn current() -> Option<WriteId> {
    CURRENT.try_with(Clone::clone).ok().flatten()
}

fn parse(value: &[u8]) -> Option<std::sync::Arc<str>> {
    let valid = !value.is_empty()
        && value.len() <= MAX_LEN
        && value
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-');
    // Only ASCII is accepted above, so the bytes are text.
    valid.then(|| std::sync::Arc::from(std::str::from_utf8(value).unwrap_or_default()))
}

/// Holds the request's mark, bound to its session, while its handler runs, so a notice published by the handler
/// carries it. A request without a session cookie has no mark.
pub(crate) async fn scope(request: Request, next: Next) -> Response {
    let mark = request
        .headers()
        .get(HEADER)
        .and_then(|value| parse(value.as_bytes()))
        .zip(crate::extract::session_token(request.headers()))
        .map(|(id, session)| WriteId::new(id, &session));
    within(mark, next.run(request)).await
}

fn within<F: Future>(mark: Option<WriteId>, work: F) -> impl Future<Output = F::Output> {
    CURRENT.scope(mark, work)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_is_a_short_token_of_letters_digits_and_dashes() {
        assert_eq!(
            parse(b"0b6c0c8e-6d3a-4f43-9a8e-2f0d2b1c6a11").as_deref(),
            Some("0b6c0c8e-6d3a-4f43-9a8e-2f0d2b1c6a11")
        );
        assert_eq!(parse(&[b'a'; 64]).as_deref(), Some("a".repeat(64).as_str()));
        for refused in [
            &b""[..],
            &[b'a'; 65],
            b"a b",
            b"a\"b",
            b"<script>",
            "가".as_bytes(),
            b"a\nb",
        ] {
            assert_eq!(
                parse(refused),
                None,
                "{:?}",
                String::from_utf8_lossy(refused)
            );
        }
    }

    #[tokio::test]
    async fn the_mark_is_seen_while_the_request_is_answered_and_not_after() {
        assert_eq!(current(), None);
        let mark = parse(b"w-1").map(|id| WriteId::new(id, "session-a"));
        let seen = within(mark, async { current() }).await;
        assert_eq!(
            seen.as_ref().and_then(|m| m.for_session("session-a")),
            Some("w-1")
        );
        assert_eq!(current(), None);
        assert_eq!(within(None, async { current() }).await, None);
    }

    #[test]
    fn a_mark_is_shown_only_to_the_session_that_sent_it() {
        let mark = WriteId::new("w-2", "session-a");
        assert_eq!(mark.for_session("session-a"), Some("w-2"));
        // Another person's session, another session of the same person, a socket without one: no mark.
        assert_eq!(mark.for_session("session-b"), None);
        assert_eq!(mark.for_session(""), None);
        // The same id sent from another session is another mark.
        assert_eq!(
            WriteId::new("w-2", "session-b").for_session("session-a"),
            None
        );
        // The session is not printed.
        assert_eq!(format!("{mark:?}"), r#"WriteId("w-2")"#);
    }
}
