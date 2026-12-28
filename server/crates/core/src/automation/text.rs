//! The text a rule's actions write (CONTRACT.md 6.4, M14, PFI-066~073).
//!
//! An action that writes text (`comment`, `send_channel_message`, `create_ticket`/`create_subtask` description,
//! `notify_user`) carries `format` in its params:
//!
//! * `plain` (the default, and what the conversion step stamps on every rule saved before the Markdown release): the
//!   whole text, the rule author's words and every variable value, is literal. It is written with
//!   `legacy_markdown::plain_to_markdown` semantics: it can neither format nor mention nor become a reference, and line
//!   breaks are kept.
//! * `markdown` (opt-in): the author's own text is Markdown. Every variable value is still escaped when it is filled in
//!   (`escape_literal`, which also turns `[`, `<` and `\` into literals, so a value can never form a `penfii:` link),
//!   except that `{{search.list}}` keeps the list markers the engine itself makes and escapes only each title.
//!
//! An action never mentions anybody: a `penfii:user/` link in the author's own Markdown is refused when the rule is
//! validated and again when the step runs (`mention_not_allowed`). `notify_user` is the one way a rule tells a person.
//!
//! Messages, comments and ticket descriptions store Markdown now, so [`message_body`] and [`description_body`] return
//! the Markdown that is written.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::actions::StepFailure;
use crate::legacy_markdown::{MarkdownContext, escape_literal, plain_to_markdown};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Format {
    #[default]
    Plain,
    Markdown,
}

impl Format {
    pub fn name(self) -> &'static str {
        match self {
            Format::Plain => "plain",
            Format::Markdown => "markdown",
        }
    }
}

/// The param that holds the text of an action that writes text.
pub fn text_key(kind: &str) -> Option<&'static str> {
    match kind {
        "comment" | "send_channel_message" | "notify_user" => Some("text"),
        "create_ticket" | "create_subtask" | "update_fields" => Some("description"),
        _ => None,
    }
}

/// The `format` of an action's params: missing is `plain`; anything but `plain`/`markdown` is `Err` with the value.
pub fn format_of(params: &Value) -> Result<Format, String> {
    match params.get("format") {
        None | Some(Value::Null) => Ok(Format::Plain),
        Some(Value::String(s)) if s == "plain" => Ok(Format::Plain),
        Some(Value::String(s)) if s == "markdown" => Ok(Format::Markdown),
        Some(other) => Err(other.to_string()),
    }
}

/// `(pointer under params, code, textCode, values)` of one problem of an action's text params.
pub type TextProblem = (
    String,
    &'static str,
    &'static str,
    Vec<(&'static str, String)>,
);

/// What is wrong with the text params of one action (empty = fine): a `format` that is not `plain`/`markdown`, and, in
/// Markdown, a person link of the author's own.
pub fn problems(kind: &str, params: &Value) -> Vec<TextProblem> {
    let mut out = Vec::new();
    let Some(key) = text_key(kind) else {
        if params.get("format").is_some() {
            out.push((
                "/format".to_string(),
                "invalid_value",
                "no_format",
                vec![("kind", kind.to_string())],
            ));
        }
        return out;
    };
    match format_of(params) {
        Err(_) => out.push((
            "/format".to_string(),
            "invalid_value",
            "format_value",
            Vec::new(),
        )),
        Ok(Format::Markdown) => {
            if let Some(text) = params.get(key).and_then(Value::as_str)
                && mentions_a_person(text)
            {
                out.push((
                    format!("/{key}"),
                    "mention_not_allowed",
                    "mention",
                    Vec::new(),
                ));
            }
        }
        Ok(Format::Plain) => {}
    }
    out
}

fn mentions_a_person(markdown: &str) -> bool {
    !crate::mdderive::derive(markdown).mentions.is_empty()
}

/// Escapes a variable value that is filled into Markdown text. `search.list` is a list the engine made: its markers
/// stay and only what follows them (the key and the title, which people wrote) is escaped.
pub fn escape_value(variable: &str, value: &str) -> String {
    if variable == "search.list" {
        return value
            .split('\n')
            .map(|line| match line.strip_prefix("- ") {
                Some(rest) => format!("- {}", escape_inline(rest)),
                None => escape_inline(line),
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    escape_literal(value)
}

fn escape_inline(text: &str) -> String {
    // The text is not at the start of a line, so only the inline escapes apply.
    crate::legacy_markdown::escape_text(text)
}

/// The Markdown that is stored for `rendered` (the text with its variables filled in; in `markdown` the values were
/// escaped as they were filled in).
pub fn stored_markdown(format: Format, rendered: &str, context: MarkdownContext) -> String {
    match format {
        Format::Plain => plain_to_markdown(rendered, context),
        Format::Markdown => rendered.to_string(),
    }
}

fn refuse_mention(format: Format, text: &str) -> Result<(), StepFailure> {
    if format == Format::Markdown && mentions_a_person(text) {
        return Err(StepFailure {
            run_state: "FAILED",
            code: "mention_not_allowed".into(),
            retry: false,
        });
    }
    Ok(())
}

fn invalid_text() -> StepFailure {
    StepFailure {
        run_state: "FAILED",
        code: "invalid_text".into(),
        retry: false,
    }
}

/// The Markdown a chat message or ticket comment written by an action stores (CONTRACT 6.4: plain is escaped with
/// line breaks kept; markdown is stored as written after the checks).
pub fn message_body(format: Format, rendered: &str) -> Result<String, StepFailure> {
    refuse_mention(format, rendered)?;
    let stored = stored_markdown(format, rendered, MarkdownContext::Conversation);
    if stored.contains('\0') {
        return Err(invalid_text());
    }
    Ok(stored)
}

/// The Markdown description of a ticket made by an action (same rules as [`message_body`]).
pub fn description_body(format: Format, rendered: &str) -> Result<String, StepFailure> {
    message_body(format, rendered)
}

/// Longest notice text from a Markdown action.
const NOTICE_MAX_BYTES: usize = 2000;

/// The text of a `notify_user` notice. The Inbox shows plain text, so Markdown is reduced to `mdderive::excerpt` (CONTRACT 4.5:
/// syntax removed, a reference shown by its sigil, line breaks collapsed).
pub fn notice_text(format: Format, rendered: &str) -> Result<String, StepFailure> {
    refuse_mention(format, rendered)?;
    Ok(match format {
        Format::Plain => rendered.to_string(),
        Format::Markdown => crate::mdderive::excerpt(rendered, NOTICE_MAX_BYTES),
    })
}

/// Writes `format: "plain"` into the params of every text-writing action that has none, in every stored rule version
/// and in the steps of runs (CONTRACT.md 6.4, M14): the default would give the same result, but a rule must say what it
/// means once Markdown is an option. Called by the release's data step inside its transaction; safe to repeat (an
/// action that has a `format` is left alone). Returns how many actions were stamped.
pub async fn stamp_text_format(tx: &mut PgConnection) -> Result<u64, sqlx::Error> {
    let mut stamped = 0u64;
    let versions = sqlx::query("SELECT id, definition FROM penfii.automation_rule_versions")
        .fetch_all(&mut *tx)
        .await?;
    for row in versions {
        let id: Uuid = row.try_get("id")?;
        let mut definition: Value = row.try_get("definition")?;
        let mut count = 0;
        if let Some(branches) = definition.get_mut("branches").and_then(Value::as_array_mut) {
            for branch in branches {
                if let Some(actions) = branch.get_mut("actions").and_then(Value::as_array_mut) {
                    for action in actions {
                        count += stamp_action(action, "kind", "params");
                    }
                }
            }
        }
        if count > 0 {
            sqlx::query("UPDATE penfii.automation_rule_versions SET definition=$2, definition_hash=$3 WHERE id=$1")
                .bind(id)
                .bind(&definition)
                .bind(super::rules::definition_hash(&definition))
                .execute(&mut *tx)
                .await?;
            stamped += count;
        }
    }
    let steps = sqlx::query("SELECT run_id, step_no, action_kind, params FROM penfii.automation_run_steps WHERE action_kind = ANY($1)")
        .bind(vec!["comment", "send_channel_message", "notify_user", "create_ticket", "create_subtask"])
        .fetch_all(&mut *tx)
        .await?;
    for row in steps {
        let run: Uuid = row.try_get("run_id")?;
        let no: i32 = row.try_get("step_no")?;
        let kind: String = row.try_get("action_kind")?;
        let mut params: Value = row.try_get("params")?;
        if stamp_params(&kind, &mut params) {
            sqlx::query(
                "UPDATE penfii.automation_run_steps SET params=$3 WHERE run_id=$1 AND step_no=$2",
            )
            .bind(run)
            .bind(no)
            .bind(&params)
            .execute(&mut *tx)
            .await?;
            stamped += 1;
        }
    }
    Ok(stamped)
}

fn stamp_action(action: &mut Value, kind_key: &str, params_key: &str) -> u64 {
    let Some(kind) = action
        .get(kind_key)
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return 0;
    };
    let Some(params) = action.get_mut(params_key) else {
        return 0;
    };
    u64::from(stamp_params(&kind, params))
}

fn stamp_params(kind: &str, params: &mut Value) -> bool {
    if text_key(kind).is_none() {
        return false;
    }
    // A field update writes text only when it sets the description (PFI-069 #1).
    if kind == "update_fields" && params.get("description").is_none() {
        return false;
    }
    match params {
        Value::Object(map) if !map.contains_key("format") => {
            map.insert("format".into(), json!("plain"));
            true
        }
        Value::Null => {
            *params = json!({"format": "plain"});
            true
        }
        _ => false,
    }
}

/// The text of an action with its variables filled in, for the format the action declares (used by the runner and by
/// Preview so both show what would be written).
pub fn render_params(
    kind: &str,
    raw: &Value,
    vars: &std::collections::HashMap<String, Value>,
) -> Result<Value, String> {
    let Some(key) = text_key(kind) else {
        return super::actions::render(raw, vars);
    };
    let markdown = format_of(raw) == Ok(Format::Markdown);
    let Value::Object(map) = raw else {
        return super::actions::render(raw, vars);
    };
    let mut out = serde_json::Map::new();
    for (name, value) in map {
        let rendered = match (name.as_str() == key && markdown, value) {
            (true, Value::String(text)) => Value::String(super::actions::render_text_escaped(
                text,
                vars,
                &|variable, value| escape_value(variable, value),
            )?),
            _ => super::actions::render(value, vars)?,
        };
        out.insert(name.clone(), rendered);
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    const WHO: &str = "6f1d2c3a-0000-4000-8000-000000000001";

    fn vars(pairs: &[(&str, &str)]) -> HashMap<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect()
    }

    #[test]
    fn a_missing_format_is_plain_and_anything_else_is_refused() {
        assert_eq!(format_of(&json!({"text": "x"})), Ok(Format::Plain));
        assert_eq!(format_of(&json!({"format": "plain"})), Ok(Format::Plain));
        assert_eq!(
            format_of(&json!({"format": "markdown"})),
            Ok(Format::Markdown)
        );
        assert!(format_of(&json!({"format": "Markdown"})).is_err());
        assert!(format_of(&json!({"format": 1})).is_err());
        assert_eq!(problems("comment", &json!({"format": "html"})).len(), 1);
        assert_eq!(
            problems("assign", &json!({"format": "plain"})).len(),
            1,
            "no text, no format"
        );
        assert!(problems("comment", &json!({"text": "x"})).is_empty());
    }

    #[test]
    fn only_the_text_params_of_a_markdown_action_have_their_values_escaped() {
        let v = vars(&[
            (
                "ticket.title",
                "**big** [x](penfii:user/abc) <b>hi</b>\n# not a heading",
            ),
            ("ticket.key", "PFI-1"),
        ]);
        let raw = json!({"format": "markdown", "text": "**{{ticket.key}}**: {{ticket.title}}", "channelId": "{{ticket.key}}"});
        let out = render_params("send_channel_message", &raw, &v).unwrap();
        let text = out["text"].as_str().unwrap();
        // The author's emphasis stands; the value is literal.
        assert!(text.starts_with("**PFI-1**: "), "{text}");
        assert!(text.contains(r"\*\*big\*\* \[x\]"), "{text}");
        assert!(text.contains(r"\<b>hi\</b>"), "HTML stays text: {text}");
        assert_eq!(
            out["channelId"], "PFI-1",
            "other params are filled in as they were"
        );
        // Nothing in the result can notify.
        assert!(!mentions_a_person(text));
    }

    #[test]
    fn a_plain_action_fills_values_in_as_they_are_because_the_whole_text_is_literal() {
        let v = vars(&[("ticket.title", "**big**")]);
        let out = render_params("comment", &json!({"text": "{{ticket.title}}"}), &v).unwrap();
        assert_eq!(out["text"], "**big**");
        // ... and is written escaped.
        assert_eq!(
            stored_markdown(
                Format::Plain,
                "**big**\nnext",
                MarkdownContext::Conversation
            ),
            "\\*\\*big\\*\\*\nnext"
        );
    }

    #[test]
    fn the_search_list_keeps_its_markers_and_escapes_the_titles() {
        let v = vars(&[(
            "search.list",
            "- PFI-1 *Fix* it\n- PFI-2 [a](penfii:user/x)",
        )]);
        let out = render_params(
            "send_channel_message",
            &json!({"format": "markdown", "text": "Done:\n{{search.list}}"}),
            &v,
        )
        .unwrap();
        let text = out["text"].as_str().unwrap();
        assert!(
            text.contains("\n- PFI-1 \\*Fix\\* it\n- PFI-2 \\[a\\]"),
            "{text}"
        );
    }

    #[test]
    fn a_value_with_a_line_start_marker_stays_text() {
        assert_eq!(escape_value("ticket.title", "# a\n- b"), "\\# a\n\\- b");
        assert_eq!(escape_value("ticket.title", "x"), "x");
    }

    #[test]
    fn an_action_never_mentions_a_person() {
        let link = format!("hello [Ann](penfii:user/{WHO})");
        assert!(mentions_a_person(&link));
        assert_eq!(
            problems("comment", &json!({"format": "markdown", "text": link})).len(),
            1
        );
        // Literal text is allowed to look like one: it is written escaped.
        assert!(problems("comment", &json!({"format": "plain", "text": link})).is_empty());
        assert!(message_body(Format::Markdown, &link).is_err());
        assert!(description_body(Format::Markdown, &link).is_err());
        assert!(notice_text(Format::Markdown, &link).is_err());
        assert!(message_body(Format::Plain, &link).is_ok());
    }

    #[test]
    fn plain_is_written_escaped_with_lines_kept_and_markdown_as_written() {
        assert_eq!(message_body(Format::Plain, "*a*\nb").unwrap(), "\\*a\\*\nb");
        assert_eq!(message_body(Format::Markdown, "**a**").unwrap(), "**a**");
    }

    #[test]
    fn a_notice_shows_what_a_reader_would_see() {
        assert_eq!(notice_text(Format::Plain, "**x**").unwrap(), "**x**");
        assert_eq!(
            notice_text(Format::Markdown, "**x** [y](https://e.org)\nz").unwrap(),
            "x y z"
        );
        assert_eq!(notice_text(Format::Markdown, "a \\*b\\*").unwrap(), "a *b*");
    }

    #[test]
    fn stamping_adds_plain_to_text_actions_only_and_only_once() {
        let mut params = json!({"text": "x"});
        assert!(stamp_params("comment", &mut params));
        assert_eq!(params["format"], "plain");
        assert!(!stamp_params("comment", &mut params));
        let mut other = json!({"statusId": "s"});
        assert!(!stamp_params("change_status", &mut other));
        assert!(other.get("format").is_none());
        let mut markdown = json!({"text": "x", "format": "markdown"});
        assert!(!stamp_params("send_channel_message", &mut markdown));
        assert_eq!(markdown["format"], "markdown");
        let mut empty = Value::Null;
        assert!(stamp_params("create_ticket", &mut empty));
        assert_eq!(empty, json!({"format": "plain"}));
    }
}
