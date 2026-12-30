//! `workspace_overview` is the first thing a client calls, and it grows with the Workspace (PFI-224). An answer whose
//! response body fits in [`BUDGET_BYTES`] is handed over as it is. A larger one is cut, section by section, and says
//! so: `truncated` (cut section -> how many the person can see), `nextCursor` (cut section -> where to go on) and a
//! `notice`. The arguments `section` and `cursor` read the rest, one section at a time. What is not a section (the
//! `accessVersion`) is in every answer.
//!
//! Sections are in a stable order: Teams, Projects and Channels by name, direct messages oldest first (the order of
//! the whole answer, most recent message first, would move under a cursor).

use chrono::DateTime;
use serde_json::{Map, Value, json};

use crate::tools::Failure;

/// The size of a whole JSON-RPC response body this tool aims to stay within.
const BUDGET_BYTES: usize = 16 * 1024;

pub(crate) const SECTIONS: [&str; 4] = ["teams", "projects", "channels", "dms"];

struct Section {
    name: &'static str,
    items: Vec<Value>,
    /// Items before this one were given by earlier calls.
    start: usize,
    taken: usize,
    /// Bytes of the items taken, to hand the next room to the section that has the least.
    used: usize,
    open: bool,
}

/// `space` is the full overview; `response_bytes` says how large the response carrying a structured value would be.
pub(crate) fn fit(
    space: Value,
    args: &Value,
    response_bytes: impl Fn(&Value) -> usize,
) -> Result<Value, Failure> {
    let asked = args.get("section").and_then(Value::as_str);
    let cursor = args.get("cursor").and_then(Value::as_str);
    let start = match (asked, cursor) {
        (_, None | Some("")) => 0,
        (Some(_), Some(raw)) => raw
            .parse::<usize>()
            .map_err(|_| Failure::invalid("cursor is not valid"))?,
        (None, Some(_)) => return Err(Failure::invalid("cursor needs the section it is for")),
    };
    if asked.is_none() && response_bytes(&space) <= BUDGET_BYTES {
        return Ok(space);
    }

    let mut space = space;
    let mut sections: Vec<Section> = SECTIONS
        .into_iter()
        .filter(|name| asked.is_none_or(|asked| asked == *name))
        .map(|name| {
            let mut items = match space.get_mut(name).map(Value::take) {
                Some(Value::Array(items)) => items,
                _ => Vec::new(),
            };
            if name == "dms" {
                items.sort_by_cached_key(|dm| {
                    let text = |key: &str| dm[key].as_str().unwrap_or_default().to_string();
                    (
                        DateTime::parse_from_rfc3339(&text("createdAt")).ok(),
                        text("id"),
                    )
                });
            }
            let start = start.min(items.len());
            Section {
                name,
                open: start < items.len(),
                items,
                start,
                taken: 0,
                used: 0,
            }
        })
        .collect();
    let mut always = space.as_object().cloned().unwrap_or_default();
    always.retain(|key, _| !SECTIONS.contains(&key.as_str()));

    // One item at a time to the section that has used the least, so a long list cannot push the others out and the
    // room a short one leaves goes to the rest.
    while let Some(next) = sections
        .iter()
        .enumerate()
        .filter(|(_, section)| section.open)
        .min_by_key(|(_, section)| section.used)
        .map(|(index, _)| index)
    {
        let size = sections[next].items[sections[next].start + sections[next].taken]
            .to_string()
            .len();
        sections[next].taken += 1;
        // A page of one section always moves on, however large its first item is.
        let first_of_page = asked.is_some() && sections[next].taken == 1;
        if !first_of_page && response_bytes(&render(&always, &sections)) > BUDGET_BYTES {
            sections[next].taken -= 1;
            sections[next].open = false;
            continue;
        }
        let section = &mut sections[next];
        section.used += size;
        section.open = section.start + section.taken < section.items.len();
    }
    Ok(render(&always, &sections))
}

fn render(always: &Map<String, Value>, sections: &[Section]) -> Value {
    let mut answer = always.clone();
    let mut truncated = Map::new();
    let mut next = Map::new();
    let mut shown = Vec::new();
    for section in sections {
        let end = section.start + section.taken;
        answer.insert(
            section.name.into(),
            Value::Array(section.items[section.start..end].to_vec()),
        );
        let total = section.items.len();
        if end < total {
            truncated.insert(section.name.into(), json!(total));
            next.insert(section.name.into(), json!(end.to_string()));
            shown.push(format!("{} of {total} {}", section.taken, section.name));
        }
    }
    if !truncated.is_empty() {
        let notice = format!(
            "Partial list: {}. For the rest call workspace_overview with section=<name> and cursor=nextCursor.<name>.",
            shown.join(", ")
        );
        answer.insert("truncated".into(), Value::Object(truncated));
        answer.insert("nextCursor".into(), Value::Object(next));
        answer.insert("notice".into(), Value::String(notice));
    }
    Value::Object(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size(value: &Value) -> usize {
        value.to_string().len()
    }

    /// Follows one section's cursor to the end.
    fn read(space: &Value, section: &str) -> Vec<String> {
        let (mut ids, mut cursor) = (Vec::new(), Some("0".to_string()));
        while let Some(at) = cursor {
            let page = fit(
                space.clone(),
                &json!({"section": section, "cursor": at}),
                size,
            )
            .unwrap();
            let items = page[section].as_array().unwrap();
            assert!(!items.is_empty(), "a page that does not move on");
            ids.extend(
                items
                    .iter()
                    .map(|item| item["id"].as_str().unwrap().to_string()),
            );
            cursor = page["nextCursor"][section].as_str().map(str::to_string);
        }
        ids
    }

    #[test]
    fn direct_messages_are_paged_oldest_first_whatever_the_order_of_the_whole_answer() {
        // Most recent message first, as the screens list them; the times differ in their fractions too.
        let dms: Vec<Value> = (0..200)
            .rev()
            .map(|n| {
                let fraction = if n % 2 == 0 { "" } else { ".5" };
                json!({"id": format!("dm{n:03}"), "createdAt": format!("2026-01-01T00:{:02}:{:02}{fraction}Z", n / 60, n % 60),
                       "lastMessagePreview": "x".repeat(200)})
            })
            .collect();
        let space = json!({"teams": [], "projects": [], "channels": [], "dms": dms});
        let expected: Vec<String> = (0..200).map(|n| format!("dm{n:03}")).collect();
        assert_eq!(read(&space, "dms"), expected);
    }

    #[test]
    fn an_item_larger_than_the_budget_is_still_reached() {
        let space = json!({"teams": [{"id": "big", "name": "x".repeat(BUDGET_BYTES)}, {"id": "small"}],
                           "projects": [{"id": "p"}], "channels": [], "dms": []});
        let first = fit(space.clone(), &json!({}), size).unwrap();
        assert_eq!(first["teams"], json!([]));
        assert_eq!(first["projects"], json!([{"id": "p"}]));
        assert_eq!(first["nextCursor"]["teams"], "0");
        assert_eq!(read(&space, "teams"), ["big", "small"]);
    }
}
