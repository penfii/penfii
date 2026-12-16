//! Permission-safe projections and revision-bound round trips for Markdown bodies.

use std::{
    collections::{HashMap, HashSet},
    ops::Range,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use pulldown_cmark::{Event, LinkType, Parser, Tag};
use sha2::Sha256;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::{
    error::CoreError,
    mdderive::{self, Internal, RefKind},
    visibility,
};

const MAX_TARGETS: usize = 100;

#[derive(Clone, Copy)]
pub struct Body {
    pub kind: &'static str,
    pub id: Uuid,
    pub revision: i64,
}

impl Body {
    pub fn new(kind: &'static str, id: Uuid, revision: i64) -> Self {
        Self { kind, id, revision }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Target {
    Ticket(Uuid),
    Doc(Uuid),
    Record(Uuid),
    File(Uuid),
}

fn target(internal: Internal) -> Option<Target> {
    match internal {
        Internal::Ref(r) => Some(match r.kind {
            RefKind::Ticket => Target::Ticket(r.id),
            RefKind::Doc => Target::Doc(r.id),
            RefKind::Record => Target::Record(r.id),
        }),
        Internal::File(id) => Some(Target::File(id)),
        _ => None,
    }
}

struct Link {
    span: Range<usize>,
    image: bool,
    kind: LinkType,
    destination: String,
    internal: Internal,
}

struct Parsed {
    links: Vec<Link>,
    definitions: Vec<(Range<usize>, Target)>,
    // Keep the order stable when deciding which distinct targets to check.
    targets: Vec<Target>,
}

impl Parsed {
    fn read(text: &str) -> Self {
        let parser = Parser::new_ext(text, mdderive::options());
        let mut definitions: Vec<_> = parser
            .reference_definitions()
            .iter()
            .filter_map(|(_, definition)| {
                let item = target(mdderive::parse_internal(&definition.dest)?.ok()?)?;
                Some((definition.span.clone(), item))
            })
            .collect();
        definitions.sort_by_key(|(range, _)| range.start);
        let links: Vec<Link> = parser
            .into_offset_iter()
            .filter_map(|(event, mut span)| {
                let (kind, destination, image) = match event {
                    Event::Start(Tag::Link {
                        link_type,
                        dest_url,
                        ..
                    }) => (link_type, dest_url, false),
                    Event::Start(Tag::Image {
                        link_type,
                        dest_url,
                        ..
                    }) => (link_type, dest_url, true),
                    _ => return None,
                };
                if !mdderive::is_link_with_label(kind) {
                    return None;
                }
                let internal = mdderive::parse_internal(&destination)?.ok()?;
                if kind == LinkType::Collapsed && text[span.end..].starts_with("[]") {
                    span.end += 2;
                }
                Some(Link {
                    span,
                    image,
                    kind,
                    destination: destination.into_string(),
                    internal,
                })
            })
            .collect();
        let mut seen = HashSet::new();
        let targets = links
            .iter()
            .filter_map(|link| target(link.internal.clone()))
            .chain(definitions.iter().map(|(_, item)| *item))
            .filter(|item| seen.insert(*item))
            .collect();
        Self {
            links,
            definitions,
            targets,
        }
    }
}

async fn readable(
    conn: &mut PgConnection,
    actor: Uuid,
    targets: impl Iterator<Item = Target>,
) -> Result<HashSet<Target>, CoreError> {
    let (mut tickets, mut docs, mut files) = (Vec::new(), Vec::new(), Vec::new());
    for target in targets {
        match target {
            Target::Ticket(id) => tickets.push(id),
            Target::Doc(id) => docs.push(id),
            Target::File(id) => files.push(id),
            // Databases and their records were removed. Legacy references remain in stored bodies.
            Target::Record(_) => {}
        }
    }
    let mut allowed = HashSet::new();
    allowed.extend(
        visibility::tickets(conn, actor, &tickets)
            .await?
            .into_iter()
            .map(Target::Ticket),
    );
    allowed.extend(
        visibility::docs(conn, actor, &docs)
            .await?
            .into_iter()
            .map(Target::Doc),
    );
    allowed.extend(
        visibility::files(conn, actor, &files)
            .await?
            .into_iter()
            .map(Target::File),
    );
    Ok(allowed)
}

/// The key of the placeholder tokens: HKDF-SHA256 (RFC 5869, empty salt, one block) of the instance key with its own
/// label. The instance key itself is not used for anything else here, so rotating the MFA key invalidates only the
/// placeholders of open editors (no data is lost), and a token never says anything about the MFA key.
fn token_key(instance_key: &[u8]) -> [u8; 32] {
    let extract = |salt: &[u8], data: &[u8]| {
        let mut mac = Hmac::<Sha256>::new_from_slice(salt).expect("HMAC accepts any key length");
        mac.update(data);
        mac.finalize().into_bytes()
    };
    let prk = extract(&[0; 32], instance_key);
    let mut info = b"penfii restricted v1".to_vec();
    info.push(1);
    extract(&prk, &info).into()
}

fn token(key: &[u8], body: Body, actor: Uuid, ordinal: usize) -> String {
    let ordinal = (ordinal as u32).to_be_bytes();
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(b"penfii:restricted:v1\0");
    mac.update(body.kind.as_bytes());
    mac.update(&[0]);
    mac.update(body.id.as_bytes());
    mac.update(&body.revision.to_be_bytes());
    mac.update(actor.as_bytes());
    mac.update(&ordinal);
    let mut bytes = [0; 20];
    bytes[..4].copy_from_slice(&ordinal);
    bytes[4..].copy_from_slice(&mac.finalize().into_bytes()[..16]);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn replace(text: &str, mut edits: Vec<(Range<usize>, String)>) -> String {
    edits.sort_by_key(|(span, _)| (span.start, std::cmp::Reverse(span.end)));
    let mut output = String::with_capacity(text.len());
    let mut at = 0;
    for (span, value) in edits {
        if span.start < at {
            continue;
        }
        output.push_str(&text[at..span.start]);
        output.push_str(&value);
        at = span.end;
    }
    output.push_str(&text[at..]);
    output
}

pub async fn viewer_text(
    conn: &mut PgConnection,
    actor: Uuid,
    body: Body,
    text: &str,
) -> Result<String, CoreError> {
    if !text.contains("penfii:") && !text.contains('&') && !text.contains('\\') {
        return Ok(text.to_owned());
    }
    let parsed = Parsed::read(text);
    let allowed = readable(
        conn,
        actor,
        parsed.targets.iter().take(MAX_TARGETS).copied(),
    )
    .await?;
    if parsed.targets.iter().all(|item| allowed.contains(item)) {
        return Ok(text.to_owned());
    }
    let key = token_key(&crate::identity::mfa::instance_key(conn).await?);
    let mut edits: Vec<_> = parsed
        .links
        .into_iter()
        .enumerate()
        .filter_map(|(ordinal, link)| {
            let item = target(link.internal)?;
            (!allowed.contains(&item)).then(|| {
                let opaque = token(&key, body, actor, ordinal);
                let prefix = if link.image { "!" } else { "" };
                (
                    link.span,
                    format!("{prefix}[restricted](penfii:restricted/{opaque})"),
                )
            })
        })
        .collect();
    edits.extend(
        parsed
            .definitions
            .into_iter()
            .filter_map(|(span, item)| (!allowed.contains(&item)).then_some((span, String::new()))),
    );
    Ok(replace(text, edits))
}

fn invalid_token() -> CoreError {
    CoreError::rule(
        "restricted_token_invalid",
        "a restricted reference was not issued for this revision",
    )
}

/// Validates explicit references before restoring placeholders. The caller checks the expected revision
/// against the locked current row before passing its body here, then validates the restored Markdown.
pub async fn restore(
    conn: &mut PgConnection,
    actor: Uuid,
    existing: Option<(Body, &str)>,
    candidate: &str,
) -> Result<String, CoreError> {
    if !candidate.contains("penfii:") && !candidate.contains('&') && !candidate.contains('\\') {
        return Ok(candidate.to_owned());
    }
    let parsed = Parsed::read(candidate);
    for batch in parsed.targets.chunks(MAX_TARGETS) {
        let allowed = readable(conn, actor, batch.iter().copied()).await?;
        if let Some(item) = batch.iter().find(|item| !allowed.contains(item)) {
            return Err(if matches!(item, Target::File(_)) {
                let index = parsed
                    .links
                    .iter()
                    .position(|link| target(link.internal.clone()).as_ref() == Some(item))
                    .unwrap_or_default();
                crate::mdbody::file_unusable(index as u32)
            } else {
                CoreError::rule(
                    "reference_forbidden",
                    "the text names a reference you cannot read",
                )
            });
        }
    }
    let placeholders: Vec<_> = parsed
        .links
        .into_iter()
        .filter_map(|link| match link.internal {
            Internal::Restricted(value) => Some((value, link.span)),
            _ => None,
        })
        .collect();
    if placeholders.is_empty() {
        return Ok(candidate.to_owned());
    }
    let (body, stored) = existing.ok_or_else(invalid_token)?;
    let key = token_key(&crate::identity::mfa::instance_key(conn).await?);
    let mut originals: HashMap<_, _> = Parsed::read(stored)
        .links
        .into_iter()
        .enumerate()
        .filter(|(_, link)| target(link.internal.clone()).is_some())
        .map(|(ordinal, link)| (token(&key, body, actor, ordinal), link))
        .collect();
    let edits = placeholders
        .into_iter()
        .map(|(value, span)| {
            let original = originals.remove(&value).ok_or_else(invalid_token)?;
            let text = if original.kind == LinkType::Inline {
                stored[original.span].to_owned()
            } else {
                let (prefix, label) = match original.internal {
                    Internal::Ref(r) => ("", r.kind.neutral_label()),
                    _ => (if original.image { "!" } else { "" }, "file"),
                };
                format!("{prefix}[{label}]({})", original.destination)
            };
            Ok((span, text))
        })
        .collect::<Result<Vec<_>, CoreError>>()?;
    Ok(replace(candidate, edits))
}

pub fn expected_version(
    kind: &'static str,
    id: Uuid,
    expected: Option<i64>,
    current: i64,
) -> Result<Option<Body>, CoreError> {
    match expected {
        Some(expected) if expected != current => Err(CoreError::conflict_extra(
            "version_conflict",
            "the comment changed since you opened it",
            serde_json::Map::from_iter([("currentVersion".into(), current.into())]),
        )),
        Some(_) => Ok(Some(Body::new(kind, id, current))),
        None => Ok(None),
    }
}

/// A copy or template can keep readable file labels when stripping links. Remove hidden labels
/// first so a copy cannot turn a permission-protected filename into visible plain text.
pub(crate) async fn remove_hidden_files(
    conn: &mut PgConnection,
    actor: Uuid,
    text: &str,
) -> Result<String, CoreError> {
    let parsed = Parsed::read(text);
    let ids: Vec<_> = parsed
        .targets
        .into_iter()
        .filter_map(|target| match target {
            Target::File(id) => Some(id),
            _ => None,
        })
        .collect();
    let readable = visibility::files(conn, actor, &ids[..ids.len().min(MAX_TARGETS)]).await?;
    if readable.len() == ids.len() {
        return Ok(text.to_owned());
    }
    Ok(crate::mdfiles::strip_selected(
        text,
        |id| !readable.contains(&id),
        false,
    ))
}

/// A viewer-independent index can only carry neutral text for attachments. Search display uses
/// the current viewer projection, including the labels of attachments the person can read.
pub fn index_excerpt(text: &str, max_bytes: usize) -> String {
    let parsed = Parsed::read(text);
    let edits = parsed
        .links
        .into_iter()
        .filter_map(|link| {
            matches!(link.internal, Internal::File(_)).then_some((link.span, String::new()))
        })
        .collect();
    mdderive::index_text(&replace(text, edits), max_bytes)
}

#[cfg(test)]
mod key_tests {
    use super::token_key;

    #[test]
    fn the_token_key_is_a_labelled_hkdf_of_the_instance_key() {
        let key = token_key(&[0x0b; 32]);
        assert_eq!(
            key.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "e2de7838fe197c81455f0075f24bd84600cbaa0ae9fa06a1c2b95e11b8445639"
        );
        assert_ne!(token_key(&[0x0c; 32]), key);
    }
}
