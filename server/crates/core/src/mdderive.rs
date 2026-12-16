//! Markdown bodies (PFI-097, `CONTRACT.md` sections 2, 5 and 8): the one place that reads what a stored
//! Markdown text names. Everything here is a pure function of the text.
//!
//! * [`derive`] finds the mentions, references, files and Doc links a body carries. Anything inside code is
//!   inert. An internal `penfii:` link that is not well formed is reported in [`Derived::invalid`]; the
//!   writer refuses it, a reader shows its label as text.
//! * [`excerpt`] is the plain text search, quotes and notifications show.
//! * [`normalise_references`] is the only rewriting a stored body ever gets: the label of a well-formed
//!   user, Ticket, Doc or record link becomes the neutral label and its id lower case. It splices exact byte
//!   ranges of the source, so the rest of the text is byte-identical.
//!
//! The grammar is shared with the client through `contracts/markdown-fixtures/derive.json`.

use std::collections::BTreeSet;

use pulldown_cmark::{CodeBlockKind, Event, LinkType, Options, Parser, Tag, TagEnd};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RefKind {
    Ticket,
    Doc,
    Record,
}

impl RefKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RefKind::Ticket => "ticket",
            RefKind::Doc => "doc",
            RefKind::Record => "record",
        }
    }

    /// The label a stored reference carries (never a title or a name).
    pub fn neutral_label(self) -> &'static str {
        match self {
            RefKind::Ticket => "#",
            RefKind::Doc => "doc",
            RefKind::Record => "record",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    /// Position of the user link among the user links of the body, in document order.
    pub ordinal: u32,
    pub user_id: Uuid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Ref {
    pub kind: RefKind,
    pub id: Uuid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidReason {
    /// `penfii:` followed by something that is not `<kind>/<id>` of a known kind.
    Malformed,
    /// An image may only show a file.
    ImageNotFile,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidRef {
    /// Position among all `penfii:` links of the body, in document order.
    pub index: u32,
    pub reason: InvalidReason,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Derived {
    pub mentions: Vec<Mention>,
    /// Distinct references, in order of first appearance.
    pub refs: Vec<Ref>,
    pub files: BTreeSet<Uuid>,
    pub file_links: Vec<(u32, Uuid)>,
    /// Docs linked by an in-app URL `/w/<workspace>/docs?doc=<id>` (counted for back-references only).
    pub doc_links: BTreeSet<Uuid>,
    pub invalid: Vec<InvalidRef>,
    /// Opaque placeholder tokens (`penfii:restricted/<token>`) in document order.
    pub restricted: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Internal {
    User(Uuid),
    Ref(Ref),
    File(Uuid),
    Restricted(String),
}

fn parse_uuid(text: &str) -> Option<Uuid> {
    if text.len() != 36 {
        return None;
    }
    Uuid::parse_str(text).ok()
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 64
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `None` when the destination is not an internal link at all; `Some(Err(()))` when it is one but is not
/// well formed.
pub(crate) fn parse_internal(dest: &str) -> Option<Result<Internal, ()>> {
    let rest = dest.strip_prefix("penfii:")?;
    let parsed = (|| {
        let (kind, id) = rest.split_once('/')?;
        match kind {
            "user" => parse_uuid(id).map(Internal::User),
            "ticket" => parse_uuid(id).map(|id| {
                Internal::Ref(Ref {
                    kind: RefKind::Ticket,
                    id,
                })
            }),
            "doc" => parse_uuid(id).map(|id| {
                Internal::Ref(Ref {
                    kind: RefKind::Doc,
                    id,
                })
            }),
            "record" => parse_uuid(id).map(|id| {
                Internal::Ref(Ref {
                    kind: RefKind::Record,
                    id,
                })
            }),
            "file" => parse_uuid(id).map(Internal::File),
            "restricted" => valid_token(id).then(|| Internal::Restricted(id.to_string())),
            _ => None,
        }
    })();
    Some(parsed.ok_or(()))
}

/// The origin (`scheme://host[:port]`) of the instance's public URL, compared with absolute links. Set once at
/// startup ([`configure_public_origin`]); a process that never set it reads `PENFII_PUBLIC_URL` once.
static PUBLIC_ORIGIN: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

/// Sets the instance's public URL for counting absolute in-app Doc links (CONTRACT 2.2 rule 5). The first call wins.
pub fn configure_public_origin(public_url: Option<&str>) {
    let _ = PUBLIC_ORIGIN.set(public_url.and_then(origin_of));
}

fn public_origin() -> Option<&'static str> {
    PUBLIC_ORIGIN
        .get_or_init(|| {
            crate::config::get(&crate::config::process_env, "PENFII_PUBLIC_URL")
                .as_deref()
                .and_then(origin_of)
        })
        .as_deref()
}

/// The origin of an absolute http(s) URL, as the browser writes it (lower-case host, default port left out).
fn origin_of(value: &str) -> Option<String> {
    let url = url::Url::parse(value.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// The Doc an in-app link opens (a fragment is ignored): `/w/<uuid>/docs?...doc=<uuid>...` or
/// `/w/<uuid>/projects/<uuid>/docs?...doc=<uuid>...`, or either path on the instance's own `origin`.
fn doc_link_target(dest: &str, origin: Option<&str>) -> Option<Uuid> {
    let path = if dest.starts_with('/') {
        dest.to_string()
    } else {
        let url = url::Url::parse(dest).ok()?;
        let origin = origin?;
        if url.origin().ascii_serialization() != origin {
            return None;
        }
        match url.query() {
            Some(query) => format!("{}?{query}", url.path()),
            None => url.path().to_string(),
        }
    };
    let rest = path.strip_prefix("/w/")?;
    let rest = rest.split('#').next().unwrap_or(rest);
    let (workspace, tail) = rest.split_once('/')?;
    parse_uuid(workspace)?;
    let tail = match tail.strip_prefix("projects/") {
        Some(project) => {
            let (project, tail) = project.split_once('/')?;
            parse_uuid(project)?;
            tail
        }
        None => tail,
    };
    let query = tail.strip_prefix("docs?")?;
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix("doc=").and_then(parse_uuid))
}

pub(crate) fn options() -> Options {
    Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS
}

pub(crate) fn is_link_with_label(kind: LinkType) -> bool {
    matches!(
        kind,
        LinkType::Inline | LinkType::Reference | LinkType::Collapsed | LinkType::Shortcut
    )
}

/// [`derive_with`] with the instance's public origin.
pub fn derive(markdown: &str) -> Derived {
    derive_with(markdown, public_origin())
}

/// What `markdown` names; an absolute Doc link counts only when its origin is `origin`.
pub fn derive_with(markdown: &str, origin: Option<&str>) -> Derived {
    let mut out = Derived::default();
    let mut seen_refs = BTreeSet::new();
    let mut internal_index = 0u32;
    let mut ordinal = 0u32;
    let mut code_depth = 0usize;
    for event in Parser::new_ext(markdown, options()) {
        match event {
            Event::Start(Tag::CodeBlock(_)) => code_depth += 1,
            Event::End(TagEnd::CodeBlock) => code_depth = code_depth.saturating_sub(1),
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) if code_depth == 0 => {
                if link_type == LinkType::Autolink && dest_url.starts_with("penfii:") {
                    // `<penfii:...>` has no label to replace: it is no reference, and it is not allowed.
                    out.invalid.push(InvalidRef {
                        index: internal_index,
                        reason: InvalidReason::Malformed,
                    });
                    internal_index += 1;
                    continue;
                }
                if !is_link_with_label(link_type) {
                    continue;
                }
                match parse_internal(&dest_url) {
                    None => {
                        if let Some(doc) = doc_link_target(&dest_url, origin) {
                            out.doc_links.insert(doc);
                        }
                    }
                    Some(parsed) => {
                        let index = internal_index;
                        internal_index += 1;
                        match parsed {
                            Err(()) => out.invalid.push(InvalidRef {
                                index,
                                reason: InvalidReason::Malformed,
                            }),
                            Ok(Internal::User(user_id)) => {
                                out.mentions.push(Mention { ordinal, user_id });
                                ordinal += 1;
                            }
                            Ok(Internal::Ref(reference)) => {
                                if seen_refs.insert(reference) {
                                    out.refs.push(reference);
                                }
                            }
                            Ok(Internal::File(id)) => {
                                out.files.insert(id);
                                out.file_links.push((index, id));
                            }
                            Ok(Internal::Restricted(token)) => out.restricted.push(token),
                        }
                    }
                }
            }
            Event::Start(Tag::Image {
                link_type,
                dest_url,
                ..
            }) if code_depth == 0 => {
                if !is_link_with_label(link_type) {
                    continue;
                }
                if let Some(parsed) = parse_internal(&dest_url) {
                    let index = internal_index;
                    internal_index += 1;
                    match parsed {
                        Ok(Internal::File(id)) => {
                            out.files.insert(id);
                            out.file_links.push((index, id));
                        }
                        Ok(Internal::Restricted(token)) => out.restricted.push(token),
                        _ => out.invalid.push(InvalidRef {
                            index,
                            reason: if parsed.is_ok() {
                                InvalidReason::ImageNotFile
                            } else {
                                InvalidReason::Malformed
                            },
                        }),
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Docs the body counts as pointing at (PFI-095): Doc references and in-app Doc links.
pub fn backref_targets(markdown: &str) -> BTreeSet<Uuid> {
    backref_targets_for(markdown, public_origin())
}

/// [`backref_targets`] for an instance whose public origin is `origin`.
pub fn backref_targets_for(markdown: &str, origin: Option<&str>) -> BTreeSet<Uuid> {
    let derived = derive_with(markdown, origin);
    let mut out = derived.doc_links;
    out.extend(
        derived
            .refs
            .iter()
            .filter(|r| r.kind == RefKind::Doc)
            .map(|r| r.id),
    );
    out
}

/// Plain text of a body: syntax removed, code blocks left out, references shown by their sigil, a restricted
/// reference shown as nothing, whitespace collapsed, cut to `max_bytes` on a character boundary with `…`.
pub fn excerpt(markdown: &str, max_bytes: usize) -> String {
    excerpt_with_mentions(markdown, max_bytes, |_| None)
}

/// The text search indexes and shows snippets from: [`excerpt`], except that the text of code blocks stays, so a
/// command or an identifier written in code is found.
pub fn index_text(markdown: &str, max_bytes: usize) -> String {
    excerpt_inner(markdown, max_bytes, |_| None, true)
}

pub(crate) fn excerpt_with_mentions<'a>(
    markdown: &str,
    max_bytes: usize,
    mention_name: impl Fn(Uuid) -> Option<&'a str>,
) -> String {
    excerpt_with_labels(
        markdown,
        max_bytes,
        |label| match label {
            Label::User(id) => mention_name(id),
            Label::Ref(_) => None,
        },
        false,
    )
}

/// What a reference in a body points at, for [`excerpt_with_labels`] to name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Label {
    User(Uuid),
    Ref(Ref),
}

/// [`excerpt`] with references named (L23): a person as `@name`, a Ticket or Doc by the label
/// `label` gives it. Without a label (unknown, or not for this reader) the sigil alone is shown.
pub(crate) fn excerpt_with_labels<'a>(
    markdown: &str,
    max_bytes: usize,
    label: impl Fn(Label) -> Option<&'a str>,
    keep_code: bool,
) -> String {
    excerpt_inner(markdown, max_bytes, label, keep_code)
}

fn excerpt_inner<'a>(
    markdown: &str,
    max_bytes: usize,
    label: impl Fn(Label) -> Option<&'a str>,
    keep_code: bool,
) -> String {
    let mut text = String::new();
    let mut code_block = false;
    // Hidden links and images contribute neither their label nor anything nested inside it.
    let mut skip = Vec::new();
    for event in Parser::new_ext(markdown, options()) {
        let image_open = matches!(event, Event::Start(Tag::Image { .. }));
        match event {
            Event::Start(Tag::CodeBlock(kind)) => {
                let _ = matches!(kind, CodeBlockKind::Fenced(_));
                code_block = true;
            }
            Event::End(TagEnd::CodeBlock) => {
                code_block = false;
                text.push(' ');
            }
            Event::Start(
                Tag::Link {
                    link_type,
                    dest_url,
                    ..
                }
                | Tag::Image {
                    link_type,
                    dest_url,
                    ..
                },
            ) => {
                let parent_hidden = skip.last().copied().unwrap_or(false);
                let is_image = image_open;
                let internal = if parent_hidden || !is_link_with_label(link_type) {
                    None
                } else {
                    // An image may only show a file: any other penfii: target in image form is invalid text.
                    parse_internal(&dest_url)
                        .and_then(Result::ok)
                        .filter(|i| !is_image || matches!(i, Internal::File(_)))
                };
                match internal {
                    Some(Internal::User(id)) => {
                        text.push('@');
                        if let Some(name) = label(Label::User(id)) {
                            text.push_str(name);
                        }
                    }
                    Some(Internal::Ref(reference)) => match label(Label::Ref(reference)) {
                        Some(name) => text.push_str(name),
                        None => text.push('#'),
                    },
                    _ => {}
                }
                skip.push(
                    parent_hidden
                        || matches!(
                            internal,
                            Some(Internal::User(_) | Internal::Ref(_) | Internal::Restricted(_))
                        ),
                );
            }
            Event::End(TagEnd::Link | TagEnd::Image) => {
                skip.pop();
            }
            Event::Text(t) | Event::Code(t)
                if (keep_code || !code_block) && !skip.last().copied().unwrap_or(false) =>
            {
                text.push_str(&t)
            }
            Event::SoftBreak | Event::HardBreak => text.push(' '),
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::Item
                | TagEnd::TableCell
                | TagEnd::TableRow
                | TagEnd::TableHead
                | TagEnd::BlockQuote(_),
            ) => text.push(' '),
            Event::Rule => text.push(' '),
            _ => {}
        }
    }
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() <= max_bytes {
        return collapsed;
    }
    let mut end = max_bytes;
    while !collapsed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &collapsed[..end])
}

struct Edit {
    start: usize,
    end: usize,
    text: String,
}

/// The one rewriting of a stored body (CONTRACT 2.2 rule 1): well-formed user, Ticket, Doc and record links
/// get the neutral label, and an id written in upper case in the link itself becomes lower case. Nothing else
/// changes; a body without such a link comes back byte-identical.
pub fn normalise_references(markdown: &str) -> String {
    let mut edits: Vec<Edit> = Vec::new();
    // (link start, label start, label end, link end, neutral label) of the link being read.
    let mut open: Option<(usize, Option<usize>, Option<usize>, &'static str)> = None;
    let mut code_depth = 0usize;
    for (event, range) in Parser::new_ext(markdown, options()).into_offset_iter() {
        match event {
            Event::Start(Tag::CodeBlock(_)) => code_depth += 1,
            Event::End(TagEnd::CodeBlock) => code_depth = code_depth.saturating_sub(1),
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) if code_depth == 0 && is_link_with_label(link_type) => {
                let label = match parse_internal(&dest_url) {
                    Some(Ok(Internal::User(_))) => Some("@"),
                    Some(Ok(Internal::Ref(r))) => Some(r.kind.neutral_label()),
                    _ => None,
                };
                open = label.map(|label| (range.start, None, None, label));
            }
            Event::End(TagEnd::Link) => {
                if let Some((start, first, last, label)) = open.take() {
                    let link_end = range.end;
                    let (label_start, label_end) = match (first, last) {
                        (Some(a), Some(b)) => (a, b),
                        // `[](…)`: the label is empty and sits right after the bracket.
                        _ => (start + 1, start + 1),
                    };
                    if label_start <= label_end
                        && label_end <= link_end
                        && markdown.is_char_boundary(label_start)
                        && markdown.is_char_boundary(label_end)
                        && &markdown[label_start..label_end] != label
                    {
                        edits.push(Edit {
                            start: label_start,
                            end: label_end,
                            text: label.to_string(),
                        });
                    }
                    if let Some(edit) = lowered_id(markdown, label_end, link_end) {
                        edits.push(edit);
                    }
                }
            }
            _ => {
                if let Some((_, first, last, _)) = open.as_mut()
                    && !matches!(event, Event::Start(Tag::Link { .. }))
                {
                    if first.is_none() {
                        *first = Some(range.start);
                    }
                    *last = Some(range.end);
                }
            }
        }
    }
    edits.sort_by_key(|edit| edit.start);
    let mut out = markdown.to_string();
    for edit in edits.into_iter().rev() {
        out.replace_range(edit.start..edit.end, &edit.text);
    }
    out
}

/// An upper-case id inside `](penfii:kind/ID…` of an inline link. Reference-style links keep their
/// definition as written (the definition is far from the link); the id is lower-cased when derived.
fn lowered_id(markdown: &str, from: usize, to: usize) -> Option<Edit> {
    let tail = markdown.get(from..to)?;
    let at = tail.find("penfii:")?;
    let after = &tail[at + "penfii:".len()..];
    let (_, id_part) = after.split_once('/')?;
    let id = id_part.get(..36)?;
    if parse_uuid(id).is_none() || id == id.to_ascii_lowercase() {
        return None;
    }
    let id_start = from + tail.len() - id_part.len();
    Some(Edit {
        start: id_start,
        end: id_start + 36,
        text: id.to_ascii_lowercase(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn fixtures() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/markdown-fixtures/derive.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("derive.json")).expect("json")
    }

    fn derived_json(d: &Derived) -> Value {
        json!({
            "mentions": d.mentions.iter().map(|m| json!({"ordinal": m.ordinal, "userId": m.user_id.to_string()})).collect::<Vec<_>>(),
            "refs": d.refs.iter().map(|r| json!({"kind": r.kind.as_str(), "id": r.id.to_string()})).collect::<Vec<_>>(),
            "files": d.files.iter().map(|f| f.to_string()).collect::<Vec<_>>(),
            "docLinks": d.doc_links.iter().map(|f| f.to_string()).collect::<Vec<_>>(),
            "invalid": d.invalid.len(),
        })
    }

    #[test]
    fn every_fixture_derives_what_it_says() {
        let fixtures = fixtures();
        let default_max = fixtures["defaults"]["excerptMax"].as_u64().unwrap() as usize;
        // The instance's public URL the absolute Doc link cases are written for (CONTRACT 2.2 rule 5).
        let origin = fixtures["defaults"]["publicOrigin"].as_str();
        let cases = fixtures["cases"].as_array().unwrap();
        assert!(cases.len() >= 30);
        let mut failures = Vec::new();
        for case in cases {
            let id = case["id"].as_str().unwrap();
            let markdown = case["markdown"].as_str().unwrap();
            let want = &case["derived"];
            let got = derived_json(&derive_with(markdown, origin));
            for key in ["mentions", "refs", "invalid"] {
                if got[key] != want[key] {
                    failures.push(format!("{id}: {key}: got {} want {}", got[key], want[key]));
                }
            }
            let sorted = |v: &Value| {
                let mut items: Vec<String> = v
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_str().unwrap().to_string())
                    .collect();
                items.sort();
                items
            };
            for key in ["files", "docLinks"] {
                if sorted(&got[key]) != sorted(&want[key]) {
                    failures.push(format!("{id}: {key}: got {} want {}", got[key], want[key]));
                }
            }
            let mut back: Vec<String> = backref_targets_for(markdown, origin)
                .iter()
                .map(|u| u.to_string())
                .collect();
            back.sort();
            if back != sorted(&want["backrefDocs"]) {
                failures.push(format!("{id}: backrefDocs: got {back:?}"));
            }
            let max = case["excerptMax"]
                .as_u64()
                .map_or(default_max, |m| m as usize);
            let excerpt = excerpt(markdown, max);
            if excerpt != want["excerpt"].as_str().unwrap() {
                failures.push(format!(
                    "{id}: excerpt: got {excerpt:?} want {:?}",
                    want["excerpt"]
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    const U: &str = "11111111-1111-4111-8111-111111111111";
    const T: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn normalising_changes_only_labels_and_upper_case_ids() {
        let upper = U.to_ascii_uppercase().replace('1', "A");
        let _ = upper;
        let body = format!(
            "  Hi [Mina Kim](penfii:user/{U}) and [Fix the bug](penfii:ticket/{T}) \n\n`x`  "
        );
        assert_eq!(
            normalise_references(&body),
            format!("  Hi [@](penfii:user/{U}) and [#](penfii:ticket/{T}) \n\n`x`  ")
        );
        let mixed = "[x](penfii:user/ABCDEFAB-CDEF-4BCD-8BCD-EFABCDEFABCD)";
        assert_eq!(
            normalise_references(mixed),
            "[@](penfii:user/abcdefab-cdef-4bcd-8bcd-efabcdefabcd)"
        );
        assert_eq!(
            normalise_references(&format!("[](penfii:doc/{T})")),
            format!("[doc](penfii:doc/{T})")
        );
    }

    #[test]
    fn a_body_without_internal_links_is_returned_unchanged() {
        for body in [
            "",
            "  x  \n\n",
            "a\r\nb\r\n",
            &format!("`[a](penfii:user/{U})`"),
            &format!("```\n[a](penfii:user/{U})\n```"),
            &format!("![a](penfii:file/{U})"),
            "[a](https://example.com)",
            "<details>\n<summary>x</summary>\n\n$$a$$\n</details>\n",
        ] {
            assert_eq!(normalise_references(body), body);
        }
    }

    #[test]
    fn normalising_is_idempotent() {
        let body = format!(
            "[**who**](penfii:user/{U}) [t](penfii:ticket/{T} \"x\") [@][m]\n\n[m]: penfii:user/{U}"
        );
        let once = normalise_references(&body);
        assert_eq!(normalise_references(&once), once);
        assert_eq!(derive(&once), derive(&body));
    }

    #[test]
    fn restricted_tokens_are_listed_and_never_a_reference() {
        let d =
            derive("[restricted](penfii:restricted/AbC_-123) ![restricted](penfii:restricted/x)");
        assert_eq!(d.restricted, vec!["AbC_-123".to_string(), "x".to_string()]);
        assert!(d.refs.is_empty() && d.mentions.is_empty() && d.invalid.is_empty());
        assert_eq!(derive("[x](penfii:restricted/a.b)").invalid.len(), 1);
    }

    #[test]
    fn an_excerpt_names_references_it_has_a_label_for_and_keeps_the_sigil_otherwise() {
        let ticket = Uuid::from_u128(1);
        let doc = Uuid::from_u128(2);
        let person = Uuid::from_u128(3);
        let body = format!(
            "see [#](penfii:ticket/{ticket}) and [#](penfii:doc/{doc}), ask [@](penfii:user/{person})"
        );
        let named = excerpt_with_labels(
            &body,
            1024,
            |label| match label {
                Label::Ref(r) if r.id == ticket => Some("PFI-12"),
                Label::User(id) if id == person => Some("Mina"),
                _ => None,
            },
            false,
        );
        assert_eq!(named, "see PFI-12 and #, ask @Mina");
        assert_eq!(excerpt(&body, 1024), "see # and #, ask @");
    }
}
