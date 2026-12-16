//! Attachment destination transforms for Markdown ticket copies and templates.

use std::{collections::HashMap, ops::Range};

use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use uuid::Uuid;

use crate::legacy_markdown::escape_literal;

const FILE_SCHEME: &str = "penfii:file/";

fn parser(markdown: &str) -> Parser<'_> {
    Parser::new_ext(
        markdown,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    )
}

fn replacement(destination: &str, ids: &HashMap<Uuid, Uuid>) -> Option<String> {
    let id = destination.strip_prefix(FILE_SCHEME)?;
    if id.len() != 36 {
        return None;
    }
    let id = Uuid::parse_str(id).ok()?;
    let new_id = ids.get(&id)?;
    (*new_id != id).then(|| format!("{FILE_SCHEME}{new_id}"))
}

/// Remap attachments in actual links, images and reference definitions while preserving
/// their spelling outside the destination, including whitespace, brackets and titles.
pub fn replace_file_ids(markdown: &str, ids: &HashMap<Uuid, Uuid>) -> String {
    if ids.is_empty() {
        return markdown.to_owned();
    }
    let parser = parser(markdown);
    let mut edits = Vec::new();
    for (_, definition) in parser.reference_definitions().iter() {
        if let Some(new_dest) = replacement(&definition.dest, ids)
            && let Some(start) = definition_destination_start(&markdown[definition.span.clone()])
        {
            let start = definition.span.start + start;
            edits.push((
                destination_range(markdown, start, definition.span.end),
                new_dest,
            ));
        }
    }

    let mut links = Vec::new();
    let mut previous_end = 0;
    for (event, range) in parser.into_offset_iter() {
        match event {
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
                links.push(if link_type == LinkType::Inline {
                    replacement(&dest_url, ids)
                } else {
                    None
                });
            }
            Event::End(TagEnd::Link | TagEnd::Image) => {
                if let Some(Some(new_dest)) = links.pop() {
                    // The last child ends before the closing bracket. In an empty label
                    // the previous event is the opening tag, whose range covers the link.
                    let label_end = if previous_end == range.end {
                        range.start
                    } else {
                        previous_end
                    };
                    if let Some(close) = markdown[label_end..range.end].find("](") {
                        let start = label_end + close + 2;
                        edits.push((destination_range(markdown, start, range.end), new_dest));
                    }
                }
            }
            _ => {}
        }
        previous_end = range.end;
    }
    splice(markdown, edits)
}

fn definition_destination_start(definition: &str) -> Option<usize> {
    let mut chars = definition.char_indices();
    while let Some((index, ch)) = chars.next() {
        match ch {
            '\\' => {
                chars.next();
            }
            ']' if definition[index..].starts_with("]:") => return Some(index + 2),
            _ => {}
        }
    }
    None
}

// At this point pulldown-cmark has validated the destination as a file UUID. A raw
// space or parenthesis cannot occur in that destination. A continued line may
// start with quote markers, and angle brackets themselves are outside the edit.
fn destination_range(markdown: &str, from: usize, to: usize) -> Range<usize> {
    let tail = &markdown[from..to];
    let dest = tail.trim_start_matches(|ch: char| ch.is_ascii_whitespace() || ch == '>');
    let start = to - dest.len();
    if let Some(inner) = dest.strip_prefix('<') {
        let end = inner.find('>').unwrap_or(inner.len());
        start + 1..start + 1 + end
    } else {
        let end = dest
            .find(|ch: char| ch.is_ascii_whitespace() || ch == ')')
            .unwrap_or(dest.len());
        start..start + end
    }
}

/// Keep the visible label of each file link or image as literal Markdown text.
/// Remove file reference definitions too, including unused ones.
pub fn strip_file_links(markdown: &str) -> String {
    strip_links(
        markdown,
        |destination| destination.starts_with(FILE_SCHEME),
        true,
    )
}

pub(crate) fn strip_selected(
    markdown: &str,
    select: impl Fn(Uuid) -> bool,
    keep_label: bool,
) -> String {
    strip_links(
        markdown,
        |destination| {
            destination
                .strip_prefix(FILE_SCHEME)
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_some_and(&select)
        },
        keep_label,
    )
}

fn strip_links(markdown: &str, selected: impl Fn(&str) -> bool, keep_label: bool) -> String {
    let parser = parser(markdown);
    let mut edits: Vec<_> = parser
        .reference_definitions()
        .iter()
        .filter(|(_, definition)| selected(&definition.dest))
        .map(|(_, definition)| (definition.span.clone(), String::new()))
        .collect();
    let mut label = String::new();
    let mut depth = 0;
    let mut collapsed = false;
    for (event, range) in parser.into_offset_iter() {
        match event {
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
            ) if depth > 0
                || (matches!(
                    link_type,
                    LinkType::Inline
                        | LinkType::Reference
                        | LinkType::Collapsed
                        | LinkType::Shortcut
                ) && selected(&dest_url)) =>
            {
                if depth == 0 {
                    collapsed = link_type == LinkType::Collapsed;
                }
                depth += 1;
            }
            Event::End(TagEnd::Link | TagEnd::Image) if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    // The collapsed event span ends before the trailing [].
                    let end = if collapsed && markdown[range.end..].starts_with("[]") {
                        range.end + 2
                    } else {
                        range.end
                    };
                    let replacement = if keep_label {
                        escape_literal(&label)
                    } else {
                        String::new()
                    };
                    edits.push((range.start..end, replacement));
                    label.clear();
                }
            }
            Event::Text(text) | Event::Code(text) | Event::InlineHtml(text) if depth > 0 => {
                label.push_str(&text);
            }
            Event::SoftBreak | Event::HardBreak if depth > 0 => label.push(' '),
            _ => {}
        }
    }
    splice(markdown, edits)
}

fn splice(markdown: &str, mut edits: Vec<(Range<usize>, String)>) -> String {
    edits.sort_unstable_by_key(|(range, _)| range.start);
    let mut result = String::with_capacity(markdown.len());
    let mut end = 0;
    for (range, replacement) in edits {
        result.push_str(&markdown[end..range.start]);
        result.push_str(&replacement);
        end = range.end;
    }
    result.push_str(&markdown[end..]);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Fixture {
        id: String,
        markdown: String,
        replaced: String,
        stripped: String,
    }

    #[test]
    fn shared_fixtures() {
        let fixtures: Vec<Fixture> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/markdown-fixtures/files-tickets.json"
        )))
        .unwrap();
        let ids = HashMap::from([(Uuid::from_u128(1), Uuid::from_u128(2))]);
        for fixture in fixtures {
            assert_eq!(
                replace_file_ids(&fixture.markdown, &ids),
                fixture.replaced,
                "{}",
                fixture.id
            );
            assert_eq!(
                strip_file_links(&fixture.markdown),
                fixture.stripped,
                "{}",
                fixture.id
            );
        }
    }

    #[test]
    fn remaps_once_with_overlapping_copy_ids() {
        let one = Uuid::from_u128(1);
        let two = Uuid::from_u128(2);
        let three = Uuid::from_u128(3);
        let source = format!("[a]({FILE_SCHEME}{one}) ![]({FILE_SCHEME}{two})");
        assert_eq!(
            replace_file_ids(&source, &HashMap::from([(one, two), (two, three)])),
            format!("[a]({FILE_SCHEME}{two}) ![]({FILE_SCHEME}{three})")
        );
    }
}
