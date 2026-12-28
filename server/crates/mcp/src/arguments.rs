//! The shape check of a tool call's arguments against the input schema the tool advertises.
//!
//! The gateway used to read arguments leniently: a missing required argument or one of the wrong
//! type was treated as absent. For `doc_set_participants` without `participants` that emptied a
//! page's participant list; for `sprint_complete` with a malformed `carryToSprintId` it completed the
//! Sprint and sent the open work to the backlog. HTTP answers 400 in both cases.
//!
//! Only the shape is checked here: `required`, the JSON type, `enum`, `format: uuid`, nested
//! `properties` and `items`, `anyOf`, and `additionalProperties: false`. Lengths, ranges, and every
//! rule that depends on stored data stay with core, which owns them for HTTP as well. A Markdown
//! text field (`{format, value}`) is left to `content_input`, which has its own refusals
//! (`content_format_required`).

use serde_json::Value;

/// The tools whose handler refuses the retired `markdown` text argument with a message that says what to send instead
/// (`tools::reject_markdown_argument`).
const GUIDES_MARKDOWN: &[&str] = &[
    "ticket_create",
    "ticket_update",
    "ticket_comment",
    "ticket_comment_edit",
    "message_send",
    "message_edit",
    "doc_comment_create",
    "doc_comment_edit",
    "doc_create",
    "doc_save",
    "doc_template_update",
];

/// The arguments to check: the call's own, without the one key its tool answers with a guided message of its own. The key is
/// left out of the check and nothing else is: every other argument is still checked, so a retired key cannot be used to
/// switch the check off. `representation` is guided by `doc_get` (`representation_removed`), the OWNER/ADMIN `role` of an
/// invitation by `invitation_create` (`web_only`); a retired tool (`doc_blocks_edit`) answers every call itself.
fn guided_key(tool: &str) -> Option<&'static str> {
    match tool {
        "doc_get" => Some("representation"),
        "invitation_create" => Some("role"),
        t if GUIDES_MARKDOWN.contains(&t) => Some("markdown"),
        _ => None,
    }
}

fn without_guided_keys(tool: &str, args: &Value) -> Option<Value> {
    if tool == "doc_blocks_edit" {
        return None;
    }
    let mut kept = args.clone();
    if let (Some(key), Some(map)) = (guided_key(tool), kept.as_object_mut()) {
        map.remove(key);
    }
    Some(kept)
}

/// `Err` names the field path and what is wrong with it.
pub(crate) fn check(tool: &str, schema: &Value, args: &Value) -> Result<(), String> {
    match without_guided_keys(tool, args) {
        Some(checked) => node(schema, &checked, "", Nulls::of(schema)),
        None => Ok(()),
    }
}

/// How a `null` for an optional argument is read, decided once per tool.
///
/// An argument of the tool whose schema allows `null` means "clear this field" (`ticket_update` `assigneeId`). A client that
/// fills every optional field of a strict function schema with `null` for the ones it does not use would clear those fields
/// in the same call, so in a tool that has any such argument a `null` for another optional property is refused, loudly, and
/// the answer says to leave it out. A tool with no such argument has nothing to clear: there `null` is absent (a create
/// tool, or one that sets a whole state). Nullable properties nested inside an argument are values of that argument, so
/// they do not make a tool strict, and they stay accepted where they are declared.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Nulls {
    /// Optional `null` is absent (the tool has no property that clears).
    Absent,
    /// Optional `null` is refused unless the property itself allows `null`.
    Refused,
}

impl Nulls {
    pub(crate) fn of(schema: &Value) -> Self {
        if clearing_arguments(schema).is_empty() {
            Self::Absent
        } else {
            Self::Refused
        }
    }
}

/// The schema says `null` is a value of this node (`"type": [.., "null"]`, an `anyOf` option, a `null` enum member).
fn declares_null(schema: &Value) -> bool {
    let in_type = match schema.get("type") {
        Some(Value::String(one)) => one == "null",
        Some(Value::Array(many)) => many.iter().any(|t| t == "null"),
        _ => false,
    };
    in_type
        || schema
            .get("enum")
            .and_then(Value::as_array)
            .is_some_and(|values| values.contains(&Value::Null))
        || ["anyOf", "oneOf"].iter().any(|key| {
            schema
                .get(key)
                .and_then(Value::as_array)
                .is_some_and(|options| options.iter().any(declares_null))
        })
}

/// A node that puts no constraint on its value accepts `null` too.
fn accepts_null(schema: &Value) -> bool {
    declares_null(schema)
        || ["type", "anyOf", "oneOf", "enum", "const"]
            .iter()
            .all(|key| schema.get(key).is_none())
}

/// The top-level arguments of a tool that clear a field when sent as `null`, in the schema's order.
pub(crate) fn clearing_arguments(schema: &Value) -> Vec<String> {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .map(|properties| {
            properties
                .iter()
                .filter(|(_, child)| declares_null(child))
                .map(|(name, _)| name.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// The sentence a tool that clears fields adds to its description, so a client knows before it calls.
pub(crate) fn null_note(schema: &Value) -> Option<String> {
    let names = clearing_arguments(schema);
    if names.is_empty() {
        return None;
    }
    Some(format!(
        " Send only the arguments you mean to use: `null` clears {}, and any other argument sent as `null` is refused (`invalid_arguments`), so leave an unused argument out.",
        names.join(", ")
    ))
}

fn at(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_string()
    } else {
        format!("{path}.{key}")
    }
}

fn refused_null(path: &str) -> String {
    format!(
        "{} is null: leave out an argument you do not use. null is accepted only where it clears a field (the arguments this tool lists as nullable), not for this one",
        describe(path)
    )
}

fn describe(path: &str) -> String {
    if path.is_empty() {
        "the arguments".to_string()
    } else {
        format!("`{path}`")
    }
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn matches_type(wanted: &str, value: &Value) -> bool {
    match wanted {
        "integer" => value.is_i64() || value.is_u64(),
        // A whole-valued float such as 3.0 is not accepted as an integer here: the handlers read integers with `as_i64`, which
        // refuses it, so accepting it in the shape check would only move the refusal. A number is any number.
        "number" => value.is_number(),
        other => type_name(value) == other,
    }
}

/// A Markdown text field: `{format, value}`. `content_input` reads it and has its own refusals.
fn is_markdown_input(schema: &Value) -> bool {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .is_some_and(|p| p.contains_key("format") && p.contains_key("value"))
}

fn node(schema: &Value, value: &Value, path: &str, nulls: Nulls) -> Result<(), String> {
    if is_markdown_input(schema) {
        return Ok(());
    }
    if let Some(options) = schema.get("anyOf").and_then(Value::as_array) {
        let mut first = None;
        for option in options {
            match node(option, value, path, nulls) {
                Ok(()) => return Ok(()),
                Err(reason) => {
                    first.get_or_insert(reason);
                }
            }
        }
        return Err(first.unwrap_or_else(|| format!("{} has an unexpected value", describe(path))));
    }
    if let Some(wanted) = schema.get("type") {
        let types: Vec<&str> = match wanted {
            Value::String(one) => vec![one.as_str()],
            Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !types.is_empty() && !types.iter().any(|t| matches_type(t, value)) {
            return Err(format!(
                "{} must be {} but is {}",
                describe(path),
                types.join(" or "),
                type_name(value)
            ));
        }
    }
    if let Some(allowed) = schema.get("enum").and_then(Value::as_array)
        && !allowed.contains(value)
    {
        let names: Vec<String> = allowed
            .iter()
            .map(|a| a.as_str().map_or_else(|| a.to_string(), str::to_string))
            .collect();
        return Err(format!(
            "{} must be one of {}",
            describe(path),
            names.join(", ")
        ));
    }
    if schema.get("format").and_then(Value::as_str) == Some("uuid")
        && let Some(text) = value.as_str()
        && uuid::Uuid::parse_str(text).is_err()
    {
        return Err(format!("{} must be a UUID", describe(path)));
    }
    match value {
        Value::Object(map) => {
            if let Some(required) = schema.get("required").and_then(Value::as_array) {
                for name in required.iter().filter_map(Value::as_str) {
                    if !map.contains_key(name) {
                        return Err(format!("{} is required", at(path, name)));
                    }
                }
            }
            let properties = schema.get("properties").and_then(Value::as_object);
            let required: Vec<&str> = schema
                .get("required")
                .and_then(Value::as_array)
                .map(|names| names.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            for (key, item) in map {
                // An optional property sent as null: absent where the tool has nothing that clears (clients that fill every
                // optional field of a strict function schema send null for the ones they do not use), a refusal where it
                // has, because the same client would clear the fields that do accept null. A property that accepts null is
                // checked as any other value; so is a required one.
                if item.is_null() && !required.contains(&key.as_str()) {
                    match properties.and_then(|p| p.get(key)) {
                        // Accepts null: it is a value (it clears), checked like any other.
                        Some(child) if accepts_null(child) => {}
                        Some(_) | None if nulls == Nulls::Absent => continue,
                        Some(_) => return Err(refused_null(&at(path, key))),
                        // Not an argument of this tool: the check below names it.
                        None => {}
                    }
                }
                match properties.and_then(|p| p.get(key)) {
                    Some(child) => node(child, item, &at(path, key), nulls)?,
                    None if schema.get("additionalProperties") == Some(&Value::Bool(false)) => {
                        return Err(format!("{} is not an argument of this tool", at(path, key)));
                    }
                    None => {}
                }
            }
        }
        Value::Array(items) => {
            if let Some(child) = schema.get("items") {
                for (index, item) in items.iter().enumerate() {
                    node(child, item, &format!("{path}[{index}]"), nulls)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog;
    use serde_json::json;

    /// A value that satisfies the schema node, built from the schema alone.
    fn example(schema: &Value) -> Value {
        if is_markdown_input(schema) {
            return json!({"format": "markdown", "value": "text"});
        }
        if let Some(options) = schema.get("anyOf").and_then(Value::as_array) {
            return example(&options[0]);
        }
        if let Some(allowed) = schema.get("enum").and_then(Value::as_array) {
            return allowed[0].clone();
        }
        let kind = match schema.get("type") {
            Some(Value::String(one)) => one.as_str(),
            Some(Value::Array(many)) => many
                .iter()
                .filter_map(Value::as_str)
                .find(|t| *t != "null")
                .unwrap_or("null"),
            _ => "object",
        };
        match kind {
            "string" => match schema.get("format").and_then(Value::as_str) {
                Some("uuid") => json!("00000000-0000-4000-8000-000000000001"),
                Some("date") => json!("2026-01-01"),
                Some("date-time") => json!("2026-01-01T00:00:00Z"),
                Some("email") => json!("a@example.test"),
                _ => json!("x"),
            },
            "integer" => json!(1),
            "number" => json!(1.5),
            "boolean" => json!(true),
            "null" => Value::Null,
            "array" => match schema.get("items") {
                Some(item) => json!([example(item)]),
                None => json!([]),
            },
            _ => {
                let mut map = serde_json::Map::new();
                if let Some(props) = schema.get("properties").and_then(Value::as_object) {
                    for (key, child) in props {
                        map.insert(key.clone(), example(child));
                    }
                }
                Value::Object(map)
            }
        }
    }

    fn required(schema: &Value) -> Vec<String> {
        schema
            .get("required")
            .and_then(Value::as_array)
            .map(|r| {
                r.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Every tool accepts the example its own schema advertises, with all properties filled and with
    /// only the required ones: the check never refuses what a client that follows the schema sends.
    #[test]
    fn every_tool_accepts_its_own_advertised_example() {
        for op in catalog::all().iter().copied() {
            let schema = (op.input_schema)();
            let full = example(&schema);
            check(op.tool, &schema, &full)
                .unwrap_or_else(|why| panic!("{}: {why} in {full}", op.tool));
            let minimal: serde_json::Map<String, Value> = required(&schema)
                .into_iter()
                .map(|name| {
                    let child = &schema["properties"][&name];
                    (name, example(child))
                })
                .collect();
            check(op.tool, &schema, &Value::Object(minimal.clone()))
                .unwrap_or_else(|why| panic!("{} (required only): {why}", op.tool));
            // And it refuses what a client that does not follow it sends: each required argument
            // missing, and each argument of the wrong JSON type. (A retired tool answers every call
            // itself.)
            if op.tool == "doc_blocks_edit" {
                continue;
            }
            for name in required(&schema) {
                let mut without = minimal.clone();
                without.remove(&name);
                let error = check(op.tool, &schema, &Value::Object(without))
                    .expect_err(&format!("{} without {name}", op.tool));
                assert!(error.contains(&name), "{}: {error}", op.tool);
            }
            if let Some(props) = schema.get("properties").and_then(Value::as_object) {
                for (name, child) in props {
                    if is_markdown_input(child)
                        || child.get("anyOf").is_some()
                        || guided_key(op.tool) == Some(name.as_str())
                    {
                        continue;
                    }
                    let wrong = match child.get("type") {
                        Some(Value::String(t)) if t == "string" => json!(7),
                        Some(Value::String(t)) if t == "integer" || t == "boolean" => json!("7"),
                        Some(Value::String(t)) if t == "array" => json!("not a list"),
                        _ => continue,
                    };
                    let mut map = minimal.clone();
                    map.insert(name.clone(), wrong);
                    let error = check(op.tool, &schema, &Value::Object(map))
                        .expect_err(&format!("{} with a mistyped {name}", op.tool));
                    assert!(error.contains(name.as_str()), "{}: {error}", op.tool);
                }
            }
        }
    }

    /// The check enforces enums, so a list that lags behind core would refuse what core accepts.
    #[test]
    fn the_restorable_fields_of_a_revision_are_the_ones_core_restores() {
        let op = catalog::by_tool("ticket_restore_revision").unwrap();
        let schema = (op.input_schema)();
        let listed: Vec<&str> = schema["properties"]["fields"]["items"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(listed, penfii_core::work::work_history::RESTORABLE_FIELDS);
    }

    #[test]
    fn the_refusal_names_the_field_path() {
        let schema = json!({"type": "object", "additionalProperties": false,
            "required": ["participants"],
            "properties": {"participants": {"type": "array", "items": {"type": "object",
                "required": ["userId", "role"],
                "properties": {"userId": {"type": "string", "format": "uuid"},
                               "role": {"enum": ["MANAGER", "VIEWER"], "type": "string"}}}}}});
        assert_eq!(
            check("t", &schema, &json!({})),
            Err("participants is required".into())
        );
        assert_eq!(
            check(
                "t",
                &schema,
                &json!({"participants": [{"userId": "nope", "role": "VIEWER"}]})
            ),
            Err("`participants[0].userId` must be a UUID".into())
        );
        assert_eq!(
            check(
                "t",
                &schema,
                &json!({"participants": [{"userId": "00000000-0000-4000-8000-000000000001", "role": "X"}]})
            ),
            Err("`participants[0].role` must be one of MANAGER, VIEWER".into())
        );
        assert_eq!(
            check("t", &schema, &json!({"participants": [], "extra": 1})),
            Err("extra is not an argument of this tool".into())
        );
    }

    /// A retired key does not switch the check off: the rest of the call is checked as before.
    #[test]
    fn a_guided_key_does_not_skip_the_check_of_the_other_arguments() {
        let schema = catalog::by_tool("doc_set_participants")
            .map(|op| (op.input_schema)())
            .unwrap();
        let id = "00000000-0000-4000-8000-000000000001";
        // `doc_set_participants` does not guide `markdown`: the key itself is refused by the schema, and the missing list too.
        assert!(
            check(
                "doc_set_participants",
                &schema,
                &json!({"docId": id, "markdown": "x"})
            )
            .is_err()
        );
        assert!(
            check(
                "doc_set_participants",
                &schema,
                &json!({"docId": id, "representation": "metadata"})
            )
            .is_err()
        );
        // A tool that guides `markdown` leaves that key to its handler and still checks the rest.
        let schema = catalog::by_tool("ticket_comment")
            .map(|op| (op.input_schema)())
            .unwrap();
        assert!(
            check(
                "ticket_comment",
                &schema,
                &json!({"ticketId": "nope", "markdown": "x"})
            )
            .is_err()
        );
        assert!(
            check(
                "ticket_comment",
                &schema,
                &json!({"ticketId": id, "markdown": "x"})
            )
            .is_err(),
            "body is still required"
        );
        assert!(
            check(
                "ticket_comment",
                &schema,
                &json!({"ticketId": id, "body": {"format": "plain", "value": "x"}, "markdown": "x"})
            )
            .is_ok()
        );
        // The retired representation of `doc_get` is its own answer; a bad Doc id is still refused.
        let schema = catalog::by_tool("doc_get")
            .map(|op| (op.input_schema)())
            .unwrap();
        assert!(
            check(
                "doc_get",
                &schema,
                &json!({"docId": id, "representation": "richtext"})
            )
            .is_ok()
        );
        assert!(
            check(
                "doc_get",
                &schema,
                &json!({"docId": "nope", "representation": "richtext"})
            )
            .is_err()
        );
    }

    #[test]
    fn null_for_an_optional_property_is_absent_and_for_a_required_one_is_refused() {
        let schema = json!({"type": "object", "required": ["a"], "additionalProperties": false,
            "properties": {"a": {"type": "string"}, "b": {"type": "string", "format": "uuid"}, "c": {"type": "integer"}}});
        assert!(check("t", &schema, &json!({"a": "x", "b": null, "c": null})).is_ok());
        assert!(check("t", &schema, &json!({"a": null})).is_err());
        assert!(check("t", &schema, &json!({"a": "x", "b": "nope"})).is_err());
    }

    #[test]
    fn in_a_tool_that_clears_on_null_another_optional_null_is_refused() {
        let clears = json!({"type": "object", "required": ["a"], "additionalProperties": false,
            "properties": {"a": {"type": "string"}, "title": {"type": "string"},
                           "assigneeId": {"type": ["string", "null"], "format": "uuid"},
                           "nested": {"type": "object", "properties": {"x": {"type": "string"}}}}});
        // Null for the nullable argument alone: accepted (it clears).
        assert!(check("t", &clears, &json!({"a": "x", "assigneeId": null})).is_ok());
        // Mixed: a null for a non-nullable optional is refused, and the answer says what to do.
        let why = check(
            "t",
            &clears,
            &json!({"a": "x", "title": null, "assigneeId": null}),
        )
        .expect_err("a null title next to a null assignee");
        assert!(
            why.contains("`title`") && why.contains("leave out"),
            "{why}"
        );
        assert!(check("t", &clears, &json!({"a": "x", "title": null})).is_err());
        // Nested objects follow the same rule.
        assert!(check("t", &clears, &json!({"a": "x", "nested": {"x": null}})).is_err());
        // A required null stays refused, a value stays checked.
        assert!(check("t", &clears, &json!({"a": null})).is_err());
        assert!(check("t", &clears, &json!({"a": "x", "assigneeId": "nope"})).is_err());
        // A tool with nothing that clears reads every optional null as absent.
        let plain = json!({"type": "object", "required": ["a"], "additionalProperties": false,
            "properties": {"a": {"type": "string"}, "title": {"type": "string"}}});
        assert!(check("t", &plain, &json!({"a": "x", "title": null})).is_ok());
    }

    #[test]
    fn a_tool_that_clears_names_the_arguments_in_its_description() {
        let clears = json!({"type": "object", "properties": {"title": {"type": "string"},
            "assigneeId": {"type": ["string", "null"]}, "dueOn": {"type": ["string", "null"]}}});
        let note = null_note(&clears).expect("a note");
        assert!(
            note.contains("assigneeId, dueOn") && note.contains("leave an unused argument out"),
            "{note}"
        );
        assert!(
            null_note(&json!({"type": "object", "properties": {"title": {"type": "string"}}}))
                .is_none()
        );
    }

    /// The reading of `null` and the sentence in the description come from the same property list, and the tools that
    /// clear are the update tools (a create tool or a set-whole-state tool has nothing to clear).
    #[test]
    fn the_tools_that_refuse_an_unused_null_are_the_tools_with_a_clearing_argument() {
        let mut strict = Vec::new();
        for op in catalog::all().iter().copied() {
            let schema = (op.input_schema)();
            assert_eq!(
                Nulls::of(&schema) == Nulls::Refused,
                null_note(&schema).is_some(),
                "{}: the reading of null and the description note must agree",
                op.tool
            );
            if Nulls::of(&schema) == Nulls::Refused {
                strict.push(op.tool);
            }
        }
        for tool in [
            "ticket_update",
            "doc_move",
            "me_update_profile",
            "workflow_state_update",
        ] {
            assert!(strict.contains(&tool), "{tool} clears on null");
        }
        for tool in [
            "ticket_create",
            "notification_preferences_set",
            "workflow_apply",
            "message_send",
        ] {
            assert!(
                !strict.contains(&tool),
                "{tool} has nothing to clear: null is absent"
            );
        }
    }

    #[test]
    fn unknown_properties_pass_when_the_schema_does_not_forbid_them() {
        let schema = json!({"type": "object", "properties": {"a": {"type": "string"}}});
        assert!(check("t", &schema, &json!({"a": "x", "b": 1})).is_ok());
    }
}
