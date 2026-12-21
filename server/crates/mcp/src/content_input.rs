//! The `{format, value}` wrapper of every MCP write tool (CONTRACT.md 6.2), turned into the Markdown that is stored.
//!
//! One helper for all write tools, so a bare string, a plain text and a legacy rich text mean the same everywhere:
//! * `markdown` → stored as sent (validated: no NUL, within the limit);
//! * `plain` → written so that it shows literally (`plain_to_markdown`, which is `escape_plain` plus the newline rule of
//!   the target);
//! * `richtext` → refused with `content_format_removed` since v0.7.0 (PFI-197): it was accepted with the warning
//!   `richtext_deprecated` during v0.6, as announced. Stored legacy content is still converted where it is read;
//! * a **bare string**, or an object that is not a wrapper (a raw rich-text or Doc root), is refused with
//!   `content_format_required` and a hint. It is never read as plain text any more.
//!
//! Pure: no database. What belongs to the object (empty text, files-only, references, ACL) stays with the write path.

use serde_json::{Map, Value};

use penfii_core::legacy_markdown::{self as legacy, Loss, MarkdownContext};

use crate::tools::Failure;

/// `hint` of `content_format_required`.
pub const FORMAT_HINT: &str = "send {\"format\":\"markdown\"|\"plain\",\"value\":\"...\"}";

/// Where the text goes: decides how a newline of a plain or legacy text is written (CONTRACT amendment A1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    /// Doc bodies: a newline in a plain text becomes a hard break.
    Document,
    /// Messages, comments, descriptions: a bare newline stays a newline.
    Conversation,
}

impl Target {
    fn context(self) -> MarkdownContext {
        match self {
            Self::Document => MarkdownContext::Document,
            Self::Conversation => MarkdownContext::Conversation,
        }
    }
}

/// The existing MCP limit for ordinary bodies after conversion, in UTF-8 bytes.
pub(crate) const TEXT_LIMITS: Limits = Limits { max_bytes: 20_000 };

/// The size of a short field after conversion, in UTF-8 bytes; Core's limit of characters (500 or 2000) is the stricter one.
pub(crate) const SHORT_LIMITS: Limits = Limits { max_bytes: 8_000 };

/// Conversion notices for the Markdown fields used by one tool call.
#[derive(Default)]
pub(crate) struct Feedback {
    warnings: std::collections::BTreeSet<&'static str>,
    losses: std::collections::BTreeMap<&'static str, u32>,
}

impl Feedback {
    pub(crate) fn read(
        &mut self,
        value: Option<&Value>,
        name: &str,
        target: Target,
        limits: Limits,
    ) -> Result<Option<String>, Failure> {
        let Some(value) = value.filter(|value| !value.is_null()) else {
            return Ok(None);
        };
        let input = read(value, name, target, limits)?;
        self.warnings.extend(input.warnings);
        for loss in input.losses {
            *self.losses.entry(loss.kind).or_default() += loss.count;
        }
        Ok(Some(input.markdown))
    }

    /// A short Markdown field of a write tool (a goal, a description, a reason): absent leaves it (`None`), `null` clears it
    /// (`Some(None)`). A bare string is plain text and is escaped, so it shows as typed (CONTRACT 6.4); `{format, value}` is
    /// read as everywhere else. The length and the references are checked by Core, which counts the characters.
    pub(crate) fn read_short(
        &mut self,
        args: &Value,
        name: &str,
    ) -> Result<Option<Option<String>>, Failure> {
        match args.get(name) {
            None => Ok(None),
            Some(Value::Null) => Ok(Some(None)),
            Some(Value::String(plain)) => {
                let text = legacy::plain_to_markdown(plain, MarkdownContext::Conversation);
                check_text(&text, name, SHORT_LIMITS)?;
                Ok(Some(Some(text)))
            }
            Some(value) => {
                let input = read(value, name, Target::Conversation, SHORT_LIMITS)?;
                self.warnings.extend(input.warnings);
                for loss in input.losses {
                    *self.losses.entry(loss.kind).or_default() += loss.count;
                }
                Ok(Some(Some(input.markdown)))
            }
        }
    }

    pub(crate) fn apply(self, mut done: crate::tools::Done) -> crate::tools::Done {
        if !self.warnings.is_empty() {
            done.value["warnings"] = serde_json::json!(self.warnings);
        }
        if !self.losses.is_empty() {
            let losses: Vec<_> = self
                .losses
                .into_iter()
                .map(|(kind, count)| serde_json::json!({"kind": kind, "count": count}))
                .collect();
            done.value["losses"] = serde_json::json!(losses);
        }
        done
    }
}

/// The result of reading one wrapper.
#[derive(Debug, PartialEq, Eq)]
pub struct ContentInput {
    /// The Markdown to store.
    pub markdown: String,
    /// Warnings for the tool result (none at present: the only one was `richtext_deprecated`, PFI-197).
    pub warnings: Vec<&'static str>,
    /// What a conversion lost (presentation only); empty for markdown and plain.
    pub losses: Vec<Loss>,
}

/// What the limit counts: UTF-8 bytes of the stored text (CONTRACT 5.1).
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_bytes: usize,
}

/// Reads the `name` argument of a write tool. `value` is the argument as sent.
pub fn read(
    value: &Value,
    name: &str,
    target: Target,
    limits: Limits,
) -> Result<ContentInput, Failure> {
    let object = match value {
        Value::Object(object) if has_wrapper_keys(object) => object,
        // A bare string, or a raw rich-text / Doc root: both are the old input forms.
        Value::String(_) | Value::Object(_) => return Err(format_required(name)),
        _ => {
            return Err(Failure::invalid(format!(
                "{name} must be an object {{\"format\":...,\"value\":...}}"
            ))
            .with_hint(FORMAT_HINT));
        }
    };
    let (format, value) = parse(object, name)?;
    let (markdown, warnings, losses) = match (format, value) {
        (Format::Markdown, Value::String(text)) => (text.clone(), Vec::new(), Vec::new()),
        (Format::Plain, Value::String(text)) => (
            legacy::plain_to_markdown(text, target.context()),
            Vec::new(),
            Vec::new(),
        ),
        _ => unreachable!("parse() pairs every format with its value type"),
    };
    check_text(&markdown, name, limits)?;
    Ok(ContentInput {
        markdown,
        warnings,
        losses,
    })
}

/// NUL and the size limit of the stored text (CONTRACT 5.1). Other control characters are kept.
pub fn check_text(text: &str, name: &str, limits: Limits) -> Result<(), Failure> {
    if text.contains('\0') {
        return Err(Failure::new(
            "body_invalid_character",
            format!("{name} must not contain the NUL character"),
        ));
    }
    if text.len() > limits.max_bytes {
        return Err(Failure::new(
            "body_too_large",
            format!("{name} is longer than {} bytes", limits.max_bytes),
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format {
    Markdown,
    Plain,
}

fn has_wrapper_keys(object: &Map<String, Value>) -> bool {
    object.contains_key("format") || object.contains_key("value")
}

fn format_removed(name: &str) -> Failure {
    Failure::new(
        "content_format_removed",
        format!(
            "{name}.format richtext was removed in v0.7.0: send the text as markdown (or plain) instead"
        ),
    )
    .with_hint(FORMAT_HINT)
}

fn format_required(name: &str) -> Failure {
    Failure::new(
        "content_format_required",
        format!(
            "{name} needs a format: a bare text is no longer read as plain text, and a document object is not a format"
        ),
    )
    .with_hint(FORMAT_HINT)
}

/// Exactly the keys `format` and `value`; a lower-case format; a value of the type the format needs.
fn parse<'a>(object: &'a Map<String, Value>, name: &str) -> Result<(Format, &'a Value), Failure> {
    if let Some(extra) = object
        .keys()
        .find(|key| *key != "format" && *key != "value")
    {
        return Err(Failure::invalid(format!(
            "{name} has the key {extra}: an input object has exactly format and value"
        )));
    }
    let format = match object.get("format") {
        Some(Value::String(format)) => match format.as_str() {
            "markdown" => Format::Markdown,
            "plain" => Format::Plain,
            // Announced in v0.6.0 for v0.7 (PFI-197): nothing is written.
            "richtext" => return Err(format_removed(name)),
            _ => {
                return Err(Failure::invalid(format!(
                    "{name}.format must be markdown or plain (lower case)"
                )));
            }
        },
        // `{"value": "text"}` or a non-string format: the caller did not choose one.
        None => return Err(format_required(name)),
        Some(_) => {
            return Err(Failure::invalid(format!(
                "{name}.format must be markdown or plain"
            )));
        }
    };
    let value = match object.get("value") {
        None | Some(Value::Null) => {
            return Err(Failure::invalid(format!("{name}.value is required")));
        }
        Some(value) => value,
    };
    if !value.is_string() {
        return Err(Failure::invalid(format!(
            "{name}.value must be a string for this format"
        )));
    }
    Ok((format, value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const LIMITS: Limits = Limits { max_bytes: 100 };

    fn read_conv(value: Value) -> Result<ContentInput, Failure> {
        read(&value, "body", Target::Conversation, LIMITS)
    }

    #[test]
    fn markdown_is_stored_as_sent() {
        let text = "  # a  \r\n\r\n*b* [x](penfii:ticket/22222222-2222-4222-8222-222222222222)\n\n";
        let input = read_conv(json!({"format": "markdown", "value": text})).unwrap();
        assert_eq!(input.markdown, text);
        assert!(input.warnings.is_empty() && input.losses.is_empty());
    }

    #[test]
    fn plain_is_written_literally_and_per_target() {
        let input = read_conv(json!({"format": "plain", "value": "*a* [b](c) @x\nnext"})).unwrap();
        assert_eq!(input.markdown, "\\*a\\* \\[b\\](c) @x\nnext");
        let doc = read(
            &json!({"format": "plain", "value": "one\ntwo"}),
            "content",
            Target::Document,
            LIMITS,
        )
        .unwrap();
        assert_eq!(doc.markdown, "one\\\ntwo");
        // A plain text can never become a mention link.
        let forged = read_conv(
            json!({"format": "plain", "value": "[@](penfii:user/22222222-2222-4222-8222-222222222222)"}),
        )
        .unwrap();
        assert!(!forged.markdown.contains("](penfii:"));
    }

    #[test]
    fn a_bare_string_or_a_raw_root_is_refused_with_a_hint() {
        for bad in [
            json!("hello"),
            json!(""),
            json!({"type": "doc", "content": []}),
            json!({"schema": "penfii.doc", "version": 1, "blocks": []}),
            json!({"value": "a"}),
        ] {
            let failure = read_conv(bad.clone()).unwrap_err();
            assert_eq!(failure.code, "content_format_required", "{bad}");
            assert_eq!(failure.hint, Some(FORMAT_HINT), "{bad}");
        }
    }

    #[test]
    fn richtext_is_refused_since_v0_7() {
        let root = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "a"}]}]});
        let doc = json!({"schema": "penfii.doc", "version": 1, "blocks": []});
        for bad in [
            json!({"format": "richtext", "value": root}),
            json!({"format": "richtext", "value": doc}),
            json!({"format": "richtext", "value": "text"}),
            json!({"format": "richtext", "value": {"nothing": true}}),
        ] {
            let failure = read_conv(bad.clone()).unwrap_err();
            assert_eq!(failure.code, "content_format_removed", "{bad}");
            assert_eq!(failure.hint, Some(FORMAT_HINT), "{bad}");
        }
    }

    #[test]
    fn the_wrapper_is_strict() {
        for bad in [
            json!({"format": "markdown"}),
            json!({"format": "markdown", "value": null}),
            json!({"format": "Markdown", "value": "a"}),
            json!({"format": "html", "value": "a"}),
            json!({"format": 1, "value": "a"}),
            json!({"format": "markdown", "value": {"type": "doc"}}),
            json!({"format": "plain", "value": 3}),
            json!({"format": "markdown", "value": "a", "extra": 1}),
            json!({"type": "doc", "format": "markdown", "value": "a"}),
            json!(3),
            json!(null),
            json!(["a"]),
        ] {
            let failure = read_conv(bad.clone()).unwrap_err();
            assert_eq!(failure.code, "invalid_arguments", "{bad}");
        }
    }

    #[test]
    fn nul_and_size_are_checked_on_the_stored_text() {
        let failure = read_conv(json!({"format": "markdown", "value": "a\u{0}b"})).unwrap_err();
        assert_eq!(failure.code, "body_invalid_character");
        // 100 bytes fit; a plain text that grows by escaping is counted after escaping.
        assert!(read_conv(json!({"format": "markdown", "value": "x".repeat(100)})).is_ok());
        let failure =
            read_conv(json!({"format": "markdown", "value": "x".repeat(101)})).unwrap_err();
        assert_eq!(failure.code, "body_too_large");
        let failure = read_conv(json!({"format": "plain", "value": "*".repeat(60)})).unwrap_err();
        assert_eq!(failure.code, "body_too_large");
        // Other control characters are kept; bytes, not characters, are counted.
        assert!(read_conv(json!({"format": "markdown", "value": "a\u{7}\tb"})).is_ok());
        let failure =
            read_conv(json!({"format": "markdown", "value": "한".repeat(34)})).unwrap_err();
        assert_eq!(failure.code, "body_too_large");
    }
}
