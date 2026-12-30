//! A signed-in REST request takes its person's turn (PFI-230). The layer puts an empty place in the request, the
//! session extractor fills it once it knows who asks, and the place is given back when the handler has answered.
//! Live sockets use extractors of their own and the bytes of files and photos get no place, so neither takes a turn.

use std::sync::{Arc, OnceLock};

use axum::extract::{Request, State};
use axum::http::Method;
use axum::http::request::Parts;
use axum::middleware::Next;
use axum::response::Response;
use penfii_core::fairness::{Surface, Turn, UserGates};
use uuid::Uuid;

use crate::error::ApiError;

#[derive(Clone)]
struct Place {
    gates: Arc<UserGates>,
    turn: Arc<OnceLock<Option<Turn>>>,
}

/// The routes whose time is the person's line, not the server's work: the bytes of files and profile photos. Each
/// is named by method and exact path, so that another file route gets no turn only by being added here.
fn carries_a_file(method: &Method, path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    let read = method == Method::GET || method == Method::HEAD;
    match segments.as_slice() {
        ["v1", "files", _, "content"] => read || method == Method::PUT,
        ["v1", "attachments", _, "content"] | ["v1", "users", _, "avatar"] => read,
        ["v1", "me", "avatar"] => method == Method::PUT,
        _ => false,
    }
}

pub(crate) async fn scope(
    State(gates): State<Arc<UserGates>>,
    mut request: Request,
    next: Next,
) -> Response {
    // Held here until the handler has answered: axum drops the request's parts, and the place in them, as soon
    // as the extractors are done. A cancelled request drops this future and the turn with it.
    let turn: Arc<OnceLock<Option<Turn>>> = Arc::default();
    if !carries_a_file(request.method(), request.uri().path()) {
        let place = Place {
            gates,
            turn: turn.clone(),
        };
        request.extensions_mut().insert(place);
    }
    let response = next.run(request).await;
    drop(turn);
    response
}

/// Takes the turn of `user` for this request, once.
pub(crate) async fn enter(parts: &Parts, user: Uuid) -> Result<(), ApiError> {
    if let Some(place) = parts.extensions.get::<Place>()
        && place.turn.get().is_none()
    {
        let turn = place.gates.enter(user, Surface::Web).await?;
        let _ = place.turn.set(turn);
    }
    Ok(())
}
