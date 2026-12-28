//! The sentences a rule's validation and preview send, each with a stable code, so that the web app can say them in the
//! person's language. The codes are listed in `api/openapi.json` (`x-known-values`); add the web app's text with a code.

/// `(textCode, English)` of a validation problem; `{name}` is filled from its values.
pub const PROBLEMS: &[(&str, &str)] = &[
    ("unreadable", "{detail}"),
    ("schema_version", "unsupported schema version"),
    ("max_depth", "maxDepth must be 1..={max}"),
    ("no_branch", "add at least one branch with an action"),
    ("too_many_branches", "at most {max} branches"),
    ("else_with_condition", "an else branch has no condition"),
    (
        "else_unused",
        "else is only used when the first matching branch runs",
    ),
    ("no_action", "add at least one action"),
    ("unknown_action", "unknown action kind {name}"),
    (
        "bad_target",
        "target is ticket or parent, and parent only for actions on a ticket",
    ),
    ("params_not_object", "params must be an object"),
    ("no_format", "{kind} writes no text, so it has no format"),
    ("format_value", "format is plain or markdown"),
    (
        "mention",
        "a rule never mentions a person; use the notify action",
    ),
    ("search_limit", "limit must be 1..={max}"),
    (
        "search_context",
        "a search judges each ticket alone: only the Current context",
    ),
    (
        "search_missing",
        "the Matching tickets context needs a search",
    ),
    ("too_many_actions", "at most {max} actions in a rule"),
    (
        "transition_event",
        "a transition applies to ticket.status_changed only",
    ),
    ("unknown_event", "unknown event {name}"),
    ("every_hours", "every 1..24 hours"),
    ("weekdays", "choose weekdays 1 (Monday) to 7 (Sunday)"),
    ("month_day", "day of month 1..28"),
    ("due_days", "days must be 1..365"),
    ("button_label", "button label 1..60 characters"),
    ("max_targets", "maxTargets 1..{max}"),
    ("one_target", "a project run has one target"),
    ("variable_name", "a unique name of letters, digits and _"),
    ("time_format", "time must be HH:MM"),
    ("time_zone_missing", "a scheduled rule needs a time zone"),
    ("time_zone_invalid", "invalid time zone"),
    ("condition_depth", "conditions nest at most {max} levels"),
    ("empty_group", "a group needs at least one condition"),
    ("too_many_comparisons", "at most {max} comparisons"),
    ("unknown_field", "unknown field {field}"),
    ("operator_field", "{operator} does not apply to {field}"),
    (
        "changed_needs_event",
        "changed-operators need an event trigger",
    ),
    (
        "changes_of_event_only",
        "changes are only known for the ticket of the event",
    ),
    ("before_needs_event", "before-values need an event trigger"),
    ("operator_no_value", "{operator} takes no value"),
    ("value_missing", "give one of value, variable or otherField"),
    ("unknown_variable", "unknown variable {name}"),
    (
        "types_differ",
        "fields of different types cannot be compared",
    ),
    (
        "value_unfit",
        "the value does not fit the field and operator",
    ),
    ("text_too_long", "text is longer than {max} characters"),
    (
        "approver_inactive",
        "the approver is no longer an active member",
    ),
    ("no_project", "choose at least one project"),
    ("unknown_project", "unknown project"),
    (
        "admin_other_projects",
        "only a workspace admin approves other projects",
    ),
    ("project_admin", "project admin required"),
    ("unknown_channel", "unknown channel"),
    ("channel_archived", "the channel is archived"),
    (
        "admin_outside_channels",
        "only a workspace admin approves channels outside the project",
    ),
    (
        "disclosure_not_approved",
        "a disclosure channel must also be an approved channel",
    ),
    (
        "admin_disclosure",
        "only a workspace admin may accept disclosure to this channel",
    ),
    ("unknown_time_zone", "unknown time zone"),
    ("not_approved", "the rule has no approval"),
    (
        "assignee_not_member",
        "this person is not an active member of the workspace, so the step cannot give them tickets",
    ),
    (
        "assignee_outside_project",
        "this person does not take part in the rule's project, so the step cannot give them its tickets",
    ),
];

/// `(noteCode, English)` of a preview.
pub const NOTES: &[(&str, &str)] = &[
    ("choose_ticket", "choose a ticket to preview against"),
    (
        "ticket_out_of_scope",
        "the ticket is not readable by you or is outside the rule's scope",
    ),
    (
        "trigger_filter",
        "the trigger's own filter does not hold for this change, so the rule would not start",
    ),
    (
        "not_a_target",
        "this ticket is not among the tickets this schedule looks at, so the rule would not act on it",
    ),
    (
        "current_values",
        "before and after values are the ticket's current ones in a preview",
    ),
];

/// The English sentence of a code of `table` with its values filled in.
pub fn english(table: &[(&str, &str)], code: &str, values: &[(&str, String)]) -> String {
    let template = table.iter().find(|(known, _)| *known == code).map_or_else(
        || panic!("no sentence for {code}"),
        |(_, sentence)| (*sentence).to_string(),
    );
    values.iter().fold(template, |said, (name, value)| {
        said.replace(&format!("{{{name}}}"), value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_contract_lists_every_code_the_server_can_send() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../../../../api/openapi.json")).unwrap();
        for (schema, property, table) in [
            ("AutomationProblem", "textCode", PROBLEMS),
            ("AutomationPreview", "noteCode", NOTES),
        ] {
            let listed = &contract["components"]["schemas"][schema]["properties"][property]["x-known-values"];
            let sent: Vec<&str> = table.iter().map(|(code, _)| *code).collect();
            assert_eq!(listed, &serde_json::json!(sent), "{schema}.{property}");
        }
    }
}
