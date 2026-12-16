//! The text of an incoming webhook post (CONTRACT 6.5, PFI-051): what is stored for it and what it may name.
//!
//! * No `format` (or `plain`): the text is literal. It is stored as [`legacy_markdown::escape_plain`] of what was sent, so
//!   it can neither format nor mention nor become a reference or a shortcode.
//! * `markdown`: stored as sent (only the neutral label and lower-case id of a well-formed `penfii:` link are
//!   normalised), after the same write checks as every Markdown body. A webhook author has no right to mention anybody
//!   and no scope to name Tickets, Docs, records or files, so a post carrying one of those is refused whole
//!   (`reference_forbidden`, `file_unusable`); a person link stays in the text and notifies nobody; a malformed
//!   `penfii:` link is `reference_invalid`; a restricted token was never issued for a post: `restricted_token_invalid`.
//!
//! Pure functions of the text: no database, no I/O.

use serde_json::{Map, json};

use crate::error::CoreError;
use crate::legacy_markdown::escape_plain;
use crate::mdderive::{self, InvalidReason};

/// How the `text` of a post is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextFormat {
    Plain,
    Markdown,
}

/// A post that passed the checks. `markdown` is what a Markdown body store takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    pub markdown: String,
}

fn rule(code: &'static str, message: &str, index: Option<usize>) -> CoreError {
    let mut extra = Map::new();
    if let Some(index) = index {
        extra.insert("index".into(), json!(index));
    }
    CoreError::rule_extra(code, message, extra)
}

/// Checks a post and returns the text to store. `max_bytes` is the message body limit.
pub fn prepare(text: &str, format: TextFormat, max_bytes: usize) -> Result<Prepared, CoreError> {
    if text.contains('\0') {
        return Err(CoreError::validation("text contains a NUL character"));
    }
    if text.trim().is_empty() {
        return Err(CoreError::validation("message body is empty"));
    }
    let stored = match format {
        TextFormat::Plain => escape_plain(text),
        TextFormat::Markdown => text.to_string(),
    };
    if stored.len() > max_bytes {
        return Err(CoreError::validation(
            "message body exceeds the configured maximum",
        ));
    }
    if format == TextFormat::Plain {
        return Ok(Prepared { markdown: stored });
    }
    let derived = mdderive::derive(&stored);
    if let Some(bad) = derived.invalid.first() {
        let message = match bad.reason {
            InvalidReason::Malformed => "an internal link is not well formed",
            InvalidReason::ImageNotFile => "an image may only show a file",
        };
        return Err(rule("reference_invalid", message, Some(bad.index as usize)));
    }
    if !derived.restricted.is_empty() {
        return Err(rule(
            "restricted_token_invalid",
            "a restricted reference was not issued for this text",
            None,
        ));
    }
    if !derived.refs.is_empty() {
        return Err(rule(
            "reference_forbidden",
            "a webhook post cannot reference Tickets, Docs or records",
            None,
        ));
    }
    if !derived.files.is_empty() {
        // A post attaches nothing, and a file is only usable when it is attached or listed with the request.
        return Err(rule(
            "file_unusable",
            "a webhook post cannot use files",
            None,
        ));
    }
    Ok(Prepared {
        markdown: mdderive::normalise_references(&stored),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const U: &str = "11111111-1111-4111-8111-111111111111";
    const T: &str = "22222222-2222-4222-8222-222222222222";
    const D: &str = "33333333-3333-4333-8333-333333333333";
    const F: &str = "44444444-4444-4444-8444-444444444444";
    const MAX: usize = 1000;

    fn code(error: CoreError) -> &'static str {
        match error {
            CoreError::Rule { code, .. } => code,
            CoreError::Validation(_) => "validation",
            other => panic!("{other:?}"),
        }
    }

    fn md(text: &str) -> Result<String, CoreError> {
        prepare(text, TextFormat::Markdown, MAX).map(|p| p.markdown)
    }

    #[test]
    fn plain_text_is_stored_escaped_so_it_cannot_format_or_mention() {
        let sent = format!(
            "# not a heading\n- not a list\n**bold** `code` [@](penfii:user/{U}) :tada: <b>x</b> @alice\nhttps://example.com"
        );
        let stored = prepare(&sent, TextFormat::Plain, MAX).unwrap().markdown;
        assert_eq!(stored, escape_plain(&sent));
        // Rendered, it is derived to nothing: no mention, reference, file or link of the Penfii kind.
        let derived = mdderive::derive(&stored);
        assert!(
            derived.mentions.is_empty()
                && derived.refs.is_empty()
                && derived.files.is_empty()
                && derived.invalid.is_empty()
        );
        assert!(!stored.contains("](penfii:user") || stored.contains("\\["));
        assert!(
            stored.contains("@alice"),
            "@ is not syntax and stays: {stored}"
        );
    }

    #[test]
    fn a_plain_address_opens_exactly_as_sent() {
        // PFI-050's example: the `_` of the address must not get a backslash (it would show and enter the link).
        let url = "https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969";
        let stored = prepare(&format!("배포 완료: {url}를 확인"), TextFormat::Plain, MAX)
            .unwrap()
            .markdown;
        assert_eq!(stored, format!("배포 완료: <{url}>를 확인"));
        let derived = mdderive::derive(&stored);
        assert!(
            derived.mentions.is_empty() && derived.refs.is_empty() && derived.invalid.is_empty()
        );
    }

    #[test]
    fn markdown_is_stored_as_sent_apart_from_the_neutral_label() {
        let sent = "**a**  \n\n- item\n\n```rust\nlet x = [1];\n```\n<script>alert(1)</script>\n";
        assert_eq!(md(sent).unwrap(), sent);
        assert_eq!(
            md(&format!("hi [Mina Kim](penfii:user/{})", U.to_uppercase())).unwrap(),
            format!("hi [@](penfii:user/{U})")
        );
    }

    #[test]
    fn a_person_link_is_kept_and_derives_a_mention_the_post_path_must_not_use() {
        let stored = md(&format!("fyi [@](penfii:user/{U})")).unwrap();
        // The text keeps it (so a reader sees the name), the derivation knows it; `post_webhook` passes no mentions on.
        assert_eq!(mdderive::derive(&stored).mentions.len(), 1);
    }

    #[test]
    fn tickets_docs_records_files_and_hidden_references_refuse_the_post() {
        assert_eq!(
            code(md(&format!("[#](penfii:ticket/{T})")).unwrap_err()),
            "reference_forbidden"
        );
        assert_eq!(
            code(md(&format!("[doc](penfii:doc/{D})")).unwrap_err()),
            "reference_forbidden"
        );
        assert_eq!(
            code(md(&format!("[record](penfii:record/{D})")).unwrap_err()),
            "reference_forbidden"
        );
        assert_eq!(
            code(md(&format!("![shot](penfii:file/{F})")).unwrap_err()),
            "file_unusable"
        );
        assert_eq!(
            code(md(&format!("[a.pdf](penfii:file/{F})")).unwrap_err()),
            "file_unusable"
        );
        assert_eq!(
            code(md("[x](penfii:restricted/AbCdEf123456)").unwrap_err()),
            "restricted_token_invalid"
        );
        assert_eq!(
            code(md("[x](penfii:user/not-a-uuid)").unwrap_err()),
            "reference_invalid"
        );
        assert_eq!(
            code(md(&format!("![x](penfii:user/{U})")).unwrap_err()),
            "reference_invalid"
        );
    }

    #[test]
    fn nothing_in_code_or_an_ordinary_link_counts() {
        let sent = format!(
            "`[#](penfii:ticket/{T})`\n\n```\n![x](penfii:file/{F})\n```\n\n[site](https://example.com) [n](/w/1/docs?doc={D})"
        );
        assert_eq!(md(&sent).unwrap(), sent);
    }

    #[test]
    fn size_blank_and_nul_follow_the_message_rules() {
        assert_eq!(code(md("   \n").unwrap_err()), "validation");
        assert_eq!(
            code(prepare("", TextFormat::Plain, MAX).unwrap_err()),
            "validation"
        );
        assert_eq!(code(md("a\0b").unwrap_err()), "validation");
        assert_eq!(
            code(prepare(&"x".repeat(1001), TextFormat::Markdown, MAX).unwrap_err()),
            "validation"
        );
        // Escaping can make plain text longer: the limit is on what is stored.
        assert_eq!(
            code(prepare(&"*".repeat(600), TextFormat::Plain, MAX).unwrap_err()),
            "validation"
        );
        // Emoji count their four bytes (a ZWJ sequence all of its own): limit-1, the limit, and one over.
        for format in [TextFormat::Plain, TextFormat::Markdown] {
            let at = |n: usize| format!("{}{}", "a".repeat(n % 4), "😀".repeat(n / 4));
            assert_eq!(
                prepare(&at(MAX - 1), format, MAX).unwrap().markdown,
                at(MAX - 1)
            );
            assert_eq!(prepare(&at(MAX), format, MAX).unwrap().markdown, at(MAX));
            assert_eq!(
                code(prepare(&at(MAX + 1), format, MAX).unwrap_err()),
                "validation"
            );
            let zwj = "👩‍💻";
            assert_eq!(zwj.len(), 11);
            let fits = format!("{}{zwj}", "a".repeat(MAX - 11));
            assert!(prepare(&fits, format, MAX).is_ok());
            // One byte more and the sequence is refused whole: never cut to fit.
            let over = format!("{}{zwj}", "a".repeat(MAX - 10));
            assert_eq!(code(prepare(&over, format, MAX).unwrap_err()), "validation");
        }
        assert!(prepare(&"한".repeat(333), TextFormat::Markdown, MAX).is_ok());
        assert_eq!(
            code(prepare(&"한".repeat(334), TextFormat::Markdown, MAX).unwrap_err()),
            "validation"
        );
    }
}
